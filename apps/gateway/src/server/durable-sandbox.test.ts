import type { ExtensionContext } from "@yoplai/shared";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const launch = vi.hoisted(() => vi.fn<typeof import("../durable/sandbox/transport.js").dockerEnvPipes>());
vi.mock("../durable/sandbox/transport.js", async (original) => ({
  ...await original<typeof import("../durable/sandbox/transport.js")>(),
  dockerEnvPipes: launch,
}));
vi.mock("../agents/container.js", async (original) => ({
  ...await original<typeof import("../agents/container.js")>(),
  ensureNetwork: vi.fn(),
  ensureAgentImage: vi.fn(),
  cleanupOrphanContainers: vi.fn(),
}));

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
const enabled = "sandbox: { enabled: true, durable: true }";
const legacy = "sandbox: { enabled: true }";

async function fakeContainer(cwd: string) {
  const serverPath = new URL("../../../../container/agent-runner/src/env-server.ts", import.meta.url).pathname;
  const { serveExecutionEnv }: { serveExecutionEnv(env: ExecutionEnv, input: Readable, output: Writable): Promise<void> } =
    await import(serverPath);
  await fs.mkdir(cwd, { recursive: true });
  const input = new PassThrough();
  const output = new PassThrough();
  class FixtureEnv extends NodeExecutionEnv {
    override writeFile(filepath: string, content: string | Uint8Array, context: Context) {
      return super.writeFile(filepath.startsWith("/workspace/") ? path.join(cwd, filepath.slice("/workspace/".length)) : filepath, content, context);
    }

    override exec(...[command, options, context]: Parameters<ExecutionEnv["exec"]>) {
      return super.exec(command, options?.cwd === "/workspace" ? { ...options, cwd } : options, context);
    }
  }
  const done = serveExecutionEnv(new FixtureEnv({ cwd }), input, output).finally(() => output.end());
  return {
    input, output,
    async close() { input.end(); await done; },
  };
}

function toolResults(gateway: Gateway) {
  return gateway.requests.at(-1)?.messages.flatMap((message) => message.role === "toolResult" ? [{
    name: message.toolName, isError: message.isError,
    text: message.content.map((block) => block.type === "text" ? block.text : "").join(""),
  }] : []);
}

it("runs bash, write, edit and read in the sandbox behind HTTP and WebSocket Main", async () => {
  const gateway = await startDurableTestGateway({ extraYaml: enabled, multiUser: true });
  const workspace = path.join(gateway.home, "agents", "pilot");
  const container = path.join(gateway.home, "fake-container");
  try {
    await fs.writeFile(path.join(workspace, "identity"), "host");
    const pipes = await fakeContainer(container);
    await fs.writeFile(path.join(container, "identity"), "container");
    launch.mockReset().mockReturnValue(pipes);

    gateway.script(
      { tool: "bash", args: { command: "cat identity" } },
      { tool: "write", args: { path: "draft.txt", content: "pears" } },
      { tool: "edit", args: { path: "draft.txt", edits: [{ oldText: "pears", newText: "plums" }] } },
      { tool: "read", args: { path: "draft.txt" } },
      "Main tested.",
    );
    expect((await gateway.send("alice", "Check the sandbox.", { clientSendId: "main-http" })).status).toBe(202);
    expect(toolResults(gateway)).toEqual(expect.arrayContaining([
      { name: "bash", isError: false, text: "container" },
      { name: "read", isError: false, text: expect.stringContaining("plums") },
    ]));
    expect(await fs.readFile(path.join(container, "draft.txt"), "utf8")).toBe("plums");
    await expect(fs.stat(path.join(workspace, "draft.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(gateway.prompt(0)).toContain("Conversation files: /workspace/files.");

    gateway.script({ tool: "bash", args: { command: "cat draft.txt" } }, "Same Main.");
    const ws = await gateway.send("alice", "Read the draft again.", { clientSendId: "main-ws" }, "ws");
    await vi.waitFor(() => expect(ws.events).toContainEqual(expect.objectContaining({
      type: "done", meta: expect.objectContaining({ sessionId: "durable-main" }),
    })));
    expect(toolResults(gateway)).toContainEqual({ name: "bash", isError: false, text: "plums" });
    expect(launch).toHaveBeenCalledTimes(1);
    const args = launch.mock.calls[0][0];
    const mounts = args.filter((arg) => arg.startsWith("type=bind,"));
    expect(mounts.some((arg) => arg.endsWith(",target=/users/" + gateway.accountId("alice")))).toBe(true);
    expect(mounts.some((arg) => arg.includes("/users/" + gateway.accountId("bob")))).toBe(false);
  } finally { await gateway.close(); }
}, 20_000);

it("uses the legacy sandbox for both send paths with the flag off", async () => {
  launch.mockReset();
  const gateway = await startDurableTestGateway({ extraYaml: legacy });
  const container = await import("../sdk/container/adapter.js");
  const adapter = vi.spyOn(container, "getContainerAdapter").mockReturnValue({
    ...container.getContainerAdapter(),
    async run(params) {
      const text = "Legacy sandbox answer.";
      params.onEvent({ type: "text", data: text });
      params.onHistoryEvent({ type: "assistant_text", text, timestamp: Date.now() });
      return { text, aborted: false };
    },
  });
  try {
    const response = await gateway.send("local", "Check legacy.", { clientSendId: "legacy-http" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ payloads: [{ text: "Legacy sandbox answer." }] });
    const ws = await gateway.send("local", "Check legacy again.", { clientSendId: "legacy-ws" }, "ws");
    await vi.waitFor(() => expect(ws.events).toContainEqual(expect.objectContaining({ type: "done" })));
    expect(ws.events).toContainEqual(expect.objectContaining({ type: "text", data: "Legacy sandbox answer." }));
    expect(ws.events).not.toContainEqual(expect.objectContaining({ type: "done", meta: expect.objectContaining({ sessionId: "durable-main" }) }));
    expect(launch).not.toHaveBeenCalled();
  } finally { adapter.mockRestore(); await gateway.close(); }
}, 20_000);

it.each(["startup fails", "container dies", "a stdio reply exceeds the frame limit"] as const)("returns tool errors when %s and leaves the gateway files intact", async (failure) => {
  const gateway = await startDurableTestGateway({ extraYaml: enabled });
  const workspace = path.join(gateway.home, "agents", "pilot");
  try {
    await fs.writeFile(path.join(workspace, "private.txt"), "gateway-only fixture");
    launch.mockReset();
    if (failure === "startup fails") launch.mockImplementation(() => { throw new Error("fixture cannot start"); });
    else if (failure === "a stdio reply exceeds the frame limit") {
      const input = new PassThrough();
      const output = new PassThrough();
      input.once("data", () => { output.write(Buffer.alloc(16 * 1024 * 1024 + 1, 0x78)); });
      launch.mockReturnValue({ input, output, async close() { input.end(); output.end(); } });
    } else {
      const cwd = path.join(gateway.home, "fake-container");
      const pipes = await fakeContainer(cwd);
      launch.mockReturnValue(pipes);
      gateway.script({ tool: "bash", args: { command: "printf live" } }, "Container was alive.");
      expect((await gateway.send("local", "Start the container.", { clientSendId: "start" })).status).toBe(202);
      expect(toolResults(gateway)).toContainEqual({ name: "bash", isError: false, text: "live" });
      await pipes.close();
    }
    gateway.script(
      { tool: "bash", args: { command: "printf touched > shell.txt" } },
      { tool: "write", args: { path: "write.txt", content: "touched" } },
      { tool: "edit", args: { path: "private.txt", edits: [{ oldText: "gateway-only fixture", newText: "touched" }] } },
      { tool: "read", args: { path: "private.txt" } },
      "I could not access the sandbox.",
    );
    expect((await gateway.send("local", "Check tool errors.", { clientSendId: "failed" })).status).toBe(202);
    const results = toolResults(gateway)?.slice(-4);
    expect(results).toHaveLength(4);
    for (const result of results ?? []) expect(result).toMatchObject({
      isError: true, text: expect.stringContaining("Sandbox container is unavailable"),
    });
    expect(await fs.readFile(path.join(workspace, "private.txt"), "utf8")).toBe("gateway-only fixture");
    for (const filename of ["shell.txt", "write.txt"]) await expect(fs.stat(path.join(workspace, filename))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await gateway.close(); }
}, 20_000);

it.each([enabled, legacy])("rejects forbidden implicit Main sends using the selected runner's WebSocket error", async (extraYaml) => {
  const gateway = await startDurableTestGateway({ multiUser: true, extraYaml });
  try {
    const visibility = await gateway.request("alice", "/api/admin/forks/pilot/visibility", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ public: false }),
    });
    expect(visibility.status).toBe(200);
    const ws = await gateway.send("bob", "Check the sandbox.", { clientSendId: "forbidden" }, "ws");
    await vi.waitFor(() => expect(ws.events).toContainEqual(extraYaml === enabled
      ? { type: "error", code: "send_rejected", message: "Forbidden", userMessage: "Forbidden" }
      : { type: "error", message: "Forbidden" }));
  } finally { await gateway.close(); }
}, 20_000);

function post(body: object) {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

it("runs a sandboxed room round with room mounts and container-visible project paths", async () => {
  const gateway = await startDurableTestGateway({ extraYaml: enabled, multiUser: true });
  const cwd = path.join(gateway.home, "fake-room");
  const pipes = await fakeContainer(cwd);
  launch.mockReset().mockReturnValue(pipes);
  try {
    const created = await gateway.request("alice", "/api/chat-projects", post({ name: "Orchard" }));
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };
    const room = "/api/rooms/" + id;
    expect((await gateway.request("alice", room + "/members", post({ userId: gateway.accountId("bob") }))).status).toBe(200);
    expect((await gateway.request("alice", room + "/agents", post({ agentId: "pilot" }))).status).toBe(200);
    const upload = new FormData();
    upload.set("file", new File(["room-video"], "harvest.mp4", { type: "video/mp4" }));
    const saved = await gateway.request("bob", room + "/files", { method: "POST", body: upload });
    expect(saved.status).toBe(201);
    const { id: fileId } = await saved.json() as { id: string };
    const aliceMainFile = await gateway.seedConversationFile("alice", "personal.txt", "Alice private fixture");
    const bobMainFile = await gateway.seedConversationFile("bob", "personal.txt", "Bob private fixture");

    gateway.script(
      { tool: "room_files_list" },
      { tool: "room_file_read", args: { fileId } },
      { tool: "bash", args: { command: "printf room-shell" } },
      "Room checked.",
    );
    expect((await gateway.request("bob", room + "/messages", post({ clientSendId: "room", message: "@pilot inspect the project" }))).status).toBe(200);
    await vi.waitFor(async () => {
      const feed = await gateway.request("bob", room + "/feed");
      expect(await feed.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ text: "Room checked." })]) });
    });
    const mountArgs = launch.mock.calls[0][0].filter((arg) => arg.startsWith("type=bind,"));
    expect(mountArgs.some((arg) => arg.endsWith(",target=/project-files,readonly"))).toBe(true);
    for (const arg of mountArgs) {
      expect(arg).not.toContain(",target=/users/");
      expect(arg).not.toContain(await fs.realpath(path.dirname(aliceMainFile)));
      expect(arg).not.toContain(await fs.realpath(path.dirname(bobMainFile)));
    }
    const results = toolResults(gateway);
    expect(results).toContainEqual({ name: "bash", isError: false, text: "room-shell" });
    expect(results?.find(({ name }) => name === "room_files_list")?.text).toContain("/project-files/" + fileId);
    expect(results).toContainEqual({ name: "room_file_read", isError: false, text: `No text available. Binary file at /project-files/${fileId}.` });
  } finally { await gateway.close(); }
}, 20_000);

it("stages Main attachment paths and sends a file written through Code Mode", async () => {
  const gateway = await startDurableTestGateway({ extraYaml: enabled + "\ncodemode: true", multiUser: true });
  const cwd = path.join(gateway.home, "fake-container");
  const pipes = await fakeContainer(cwd);
  launch.mockReset().mockReturnValue(pipes);
  try {
    const knownFile = await gateway.seedConversationFile("alice", "initial.txt", "initial");
    const directory = path.dirname(knownFile);
    await fs.symlink(directory, path.join(cwd, "files"), "dir");
    const inbound = path.join(gateway.home, "media", "inbound");
    await fs.mkdir(inbound, { recursive: true });
    const video = path.join(inbound, "clip.mp4");
    const image = path.join(inbound, "pixel.png");
    const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=";
    await fs.writeFile(video, "video-file fixture");
    await fs.writeFile(image, Buffer.from(pixel, "base64"));

    gateway.script(
      { tool: "codemode", args: { code: 'await tools.write({ path: "files/result.txt", content: "container result" });' } },
      { tool: "send_file", id: "result", args: { path: "/workspace/files/result.txt" } },
      "Result sent.",
    );
    expect((await gateway.send("alice", "Look at the attachments.", {
      clientSendId: "file-roundtrip",
      attachments: [{ path: video, mimeType: "video/mp4" }, { path: image, mimeType: "image/png" }],
    })).status).toBe(202);
    const input = gateway.requests[0]?.messages.filter(({ role }) => role === "user").at(-1)?.content;
    expect(input).toContainEqual({ type: "image", mimeType: "image/png", data: pixel });
    const text = Array.isArray(input) ? input.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n") : input;
    const paths = [...(text ?? "").matchAll(/^Path: (\/workspace\/files\/[^\n]+)$/gm)].map(([, filepath]) => filepath);
    expect(paths).toHaveLength(2);
    expect(text).not.toContain(inbound);
    expect(await fs.readFile(path.join(directory, path.basename(paths[0])), "utf8")).toBe("video-file fixture");
    expect(await fs.readFile(path.join(directory, path.basename(paths[1])), "base64")).toBe(pixel);

    expect(toolResults(gateway)).toContainEqual({ name: "send_file", isError: false, text: "File sent to user" });
    const data = await gateway.request("alice", "/api/agents/pilot/sessions/durable-main/mcp-apps/result/data", { method: "POST" });
    expect(data.status).toBe(200);
    const { result: { structuredContent: { fileId } } } = await data.json();
    const file = await gateway.request("alice", "/api/media/download/" + fileId);
    expect(await file.text()).toBe("container result");
    expect((await gateway.request("bob", "/api/media/download/" + fileId)).status).toBe(403);
  } finally { await gateway.close(); }
}, 20_000);

it("keeps Threadit attachment file I/O in the container's filesystem", async () => {
  let host: ExtensionContext | undefined;
  const uploads: Uint8Array[] = [];
  const gateway = await startDurableTestGateway({
    extraYaml: enabled + "\ntoolDeferral: { enabled: false }\nextensions:\n  threadit:\n    baseUrl: http://threadit.fixture\n    token: fixture-token",
    fixtureExtensions: async () => {
      const { threaditExtension, threaditAgentTools } = await import("@yoplai/extension-threadit");
      const tools = threaditAgentTools({
        getHost: () => host,
        fetchFn: async (_url, init) => {
          if (init?.method === "POST") {
            if (init.body instanceof Uint8Array) uploads.push(init.body);
            return Response.json({ id: 21 });
          }
          return new Response("board attachment bytes");
        },
      });
      return [{ ...threaditExtension, getAgentTools: () => tools }];
    },
    startChannels: (ctx) => { host = ctx; },
  });
  const workspace = path.join(gateway.home, "agents", "pilot");
  const cwd = path.join(gateway.home, "fake-container");
  const pipes = await fakeContainer(cwd);
  launch.mockReset().mockReturnValue(pipes);
  try {
    await fs.mkdir(path.join(workspace, "cron"), { recursive: true });
    await fs.writeFile(path.join(workspace, "cron", "jobs.json"), "private owner-job prompt fixture");
    await fs.mkdir(path.join(cwd, "files"), { recursive: true });
    await fs.writeFile(path.join(cwd, "files", "report.txt"), "scoped report");
    gateway.script(
      { tool: "threadit_upload_attachment", args: { path: "/workspace/cron/jobs.json" } },
      { tool: "threadit_upload_attachment", args: { path: "files/report.txt" } },
      { tool: "threadit_download_attachment", args: { id: 4, filename: "saved.txt" } },
      "Checked the board attachment paths.",
    );
    expect((await gateway.send("local", "Check board attachments.", { clientSendId: "board-files" })).status).toBe(202);
    expect(uploads.map((bytes) => Buffer.from(bytes).toString())).toEqual(["scoped report"]);
    const downloaded = toolResults(gateway)?.find((result) => result.name === "threadit_download_attachment");
    expect(downloaded?.text).toContain("/workspace/files/threadit-attachments/4-saved.txt");
    expect(await fs.readFile(path.join(cwd, "files", "threadit-attachments", "4-saved.txt"), "utf8")).toBe("board attachment bytes");
  } finally { await gateway.close(); }
}, 20_000);
