import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import type { ConversationId } from "@earendil-works/pi-durable";
import { AgentConfigSchema, GatewayConfigSchema } from "@yoplai/shared";
import { describe, expect, it, vi } from "vitest";
import { setLoadedConfig } from "../src/config/index.js";
import { DurableSandboxPool } from "../src/durable/sandbox/pool.js";
import { ContainerExecutionEnv } from "../src/durable/sandbox/container-env.js";
import { buildDurableSandboxArgs, buildDurableSandboxMounts, prepareDurableSandboxMounts } from "../src/durable/sandbox/launch.js";
import { dockerEnvPipes } from "../src/durable/sandbox/transport.js";
import { updateAgentExtensionConfig } from "../src/extensions/agent-config-writer.js";

const context = BACKGROUND_CONTEXT;
const sandbox = { enabled: true, durable: true, image: "yoplai-agent:durable-env-test", network: "none" };

function agent(workspace: string, workspaceWritable = false) {
  return AgentConfigSchema.parse({
    id: "pilot", name: "Pilot", workspace,
    model: { provider: "openai", model: "fixture" },
    sandbox: { ...sandbox, workspaceWritable },
  });
}

function environment(args: string[]) {
  const name = args[args.indexOf("--name") + 1];
  return new ContainerExecutionEnv(name, () => dockerEnvPipes(args, name));
}

registerEnvConformance({ describe, it, expect }, "Durable sandbox execution environment", async (use) => {
  const home = await mkdtemp(join(tmpdir(), "durable-conformance-"));
  const env = environment(buildDurableSandboxArgs(agent(home, true), {}, home, [
    { source: home, target: "/workspace", readonly: false },
  ]));
  try { await use(env); }
  finally {
    await env.cleanup(context);
    await rm(home, { recursive: true, force: true });
  }
});

describe("production workspace", () => {
  async function fixture(use: (paths: { home: string; workspace: string; aliceFiles: string; roomFiles: string; projectFiles: string }) => Promise<void>) {
    const home = await mkdtemp(join(tmpdir(), "durable-production-"));
    const workspace = join(home, "agents", "pilot");
    const aliceFiles = join(home, "conversation-files", "alice-main");
    const roomFiles = join(home, "conversation-files", "room");
    const projectFiles = join(home, "sessions", "users", "bob", "chat-projects", "room", "files");
    const files = [
      [join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "model-auth-sentinel-fixture" } })],
      [join(home, "models.json"), "model-config-sentinel-fixture"],
      [join(home, "models-store.json"), "model-catalog-sentinel-fixture"],
      [join(workspace, "durable", "agent.sqlite"), "durable-private-fixture"],
      [join(workspace, "cron", "jobs.json"), "bob-owner-job-prompt-fixture"],
      [join(workspace, "uploads", "bob-session", "secret.txt"), "legacy-private-fixture"],
      [join(workspace, "dreams", "sessions", "bob.md"), "dream-private-fixture"],
      [join(workspace, "data", "shared-agent.txt"), "agent-data"],
      [join(workspace, "data", "human-chat", "long-mode.jsonl"), "bob-private-review-fixture"],
      [join(workspace, ".env"), "masked-fixture"],
      [join(home, "sessions", "users", "alice", "personal.txt"), "alice-private"],
      [join(home, "sessions", "users", "bob", "personal.txt"), "bob-private"],
      [join(aliceFiles, "main.txt"), "alice-main-files"],
      [join(roomFiles, "room.txt"), "room-conversation-files"],
      [join(projectFiles, "file-id"), "room-project-file"],
    ];
    try {
      for (const [file, text] of files) {
        await mkdir(join(file, ".."), { recursive: true });
        await writeFile(file, text);
      }
      await use({ home, workspace, aliceFiles, roomFiles, projectFiles });
    } finally { await rm(home, { recursive: true, force: true }); }
  }

  it.each([false, true])("isolates room data from another user's owner-job prompt and the gateway environment (writable=%s)", async (writable) => {
    await fixture(async ({ home, workspace, aliceFiles, roomFiles, projectFiles }) => {
      vi.stubEnv("OPENAI_API_KEY", "gateway-env-sentinel-fixture");
      vi.stubEnv("YOPLAI_AGENT_TOKEN", "gateway-token-sentinel-fixture");
      const config = { env: { ANTHROPIC_API_KEY: "config-env-sentinel-fixture" } };
      const pilot = agent(workspace, writable);
      const mainPlan = buildDurableSandboxMounts(pilot, config, home, { conversationFiles: aliceFiles, userId: "alice" });
      const roomPlan = buildDurableSandboxMounts(pilot, config, home, { conversationFiles: roomFiles, roomFiles: projectFiles });
      prepareDurableSandboxMounts(mainPlan.directories);
      prepareDurableSandboxMounts(roomPlan.directories);
      const main = environment(buildDurableSandboxArgs(pilot, config, home, mainPlan.mounts));
      const room = environment(buildDurableSandboxArgs(pilot, config, home, roomPlan.mounts));
      try {
        expect(getOrThrow(await main.readTextFile("/users/alice/personal.txt", context))).toBe("alice-private");
        expect(getOrThrow(await main.readTextFile("/workspace/files/main.txt", context))).toBe("alice-main-files");
        expect(getOrThrow(await main.exists("/users/bob/personal.txt", context))).toBe(false);
        expect(getOrThrow(await main.exists("/project-files/file-id", context))).toBe(false);
        expect(getOrThrow(await room.readTextFile("/project-files/file-id", context))).toBe("room-project-file");
        expect(getOrThrow(await room.readTextFile("/workspace/files/room.txt", context))).toBe("room-conversation-files");
        expect(getOrThrow(await room.readTextFile("/workspace/data/shared-agent.txt", context))).toBe("agent-data");

        let output = "";
        const result = await room.exec([
          "sh", "-ec",
          [
            "test \"$(pwd)\" = /workspace",
            "test \"$(uname -s)\" = Linux",
            "test -e /.dockerenv",
            "test ! -e /users",
            "test ! -s /workspace/.env",
            "test ! -e /workspace/files/main.txt",
            "test ! -e /workspace/durable/agent.sqlite",
            "test ! -e /workspace/cron/jobs.json",
            "test ! -e /workspace/uploads/bob-session/secret.txt",
            "test ! -e /workspace/dreams/sessions/bob.md",
            "test ! -e /workspace/data/human-chat/long-mode.jsonl",
            "test ! -e /run/yoplai/gateway.sock",
            "test ! -e /sessions/models.json",
            "test ! -e /sessions/models-store.json",
            "! env | cut -d= -f1 | rg -q '^(GATEWAY_URL|ONECLI_URL|OPENAI_API_KEY|ANTHROPIC_API_KEY|YOPLAI_AGENT_TOKEN)$' || exit 1",
            "! env | rg -q 'gateway-env-sentinel-fixture|gateway-token-sentinel-fixture|config-env-sentinel-fixture' || exit 1",
            "! rg -a --hidden --no-ignore -ql 'model-auth-sentinel-fixture|bob-owner-job-prompt-fixture' /workspace /project-files || exit 1",
            "printf isolated",
          ].join("\n"),
        ], { onOutput: (text) => { output += text; } }, context);
        expect(getOrThrow(result).exitCode).toBe(0);
        expect(output).toBe("isolated");
      } finally {
        vi.unstubAllEnvs();
        await Promise.all([main.cleanup(context), room.cleanup(context)]);
      }
    });
  });
});

it("round-trips a multi-chunk binary and streams command output in order", async () => {
  const home = await mkdtemp(join(tmpdir(), "durable-transfer-"));
  const env = environment(buildDurableSandboxArgs(agent(home, true), {}, home, [
    { source: home, target: "/workspace", readonly: false },
  ]));
  try {
    const bytes = randomBytes(200 * 1024 + 17); // Four full 48 KiB chunks and a tail.
    getOrThrow(await env.writeFile("upload.bin", bytes, context));
    expect((await readFile(join(home, "upload.bin"))).equals(bytes), "bytes on the bind mount").toBe(true);
    const downloaded = getOrThrow(await env.readBinaryFile("upload.bin", context));
    expect(Buffer.from(downloaded).equals(bytes), "bytes read through the container").toBe(true);

    const output: string[] = [];
    const running = env.exec([
      "sh", "-ec",
      "echo first; while [ ! -f first-seen ]; do sleep 0.02; done\n" +
      "echo second; while [ ! -f second-seen ]; do sleep 0.02; done\n" +
      "echo third",
    ], { onOutput: (text) => { output.push(text); } }, context);
    await vi.waitFor(() => expect(output.join("")).toBe("first\n"), { timeout: 5000 });
    await writeFile(join(home, "first-seen"), "");
    await vi.waitFor(() => expect(output.join("")).toBe("first\nsecond\n"), { timeout: 5000 });
    await writeFile(join(home, "second-seen"), "");
    expect(getOrThrow(await running).exitCode).toBe(0);
    expect(output.length).toBeGreaterThanOrEqual(3);
    expect(output.join("")).toBe("first\nsecond\nthird\n");
  } finally { await env.cleanup(context); await rm(home, { recursive: true, force: true }); }
}, 15_000);

it("removes the container when the gateway process is killed during a command", async () => {
  const home = await mkdtemp(join(tmpdir(), "durable-orphan-"));
  const args = buildDurableSandboxArgs(agent(home, true), {}, home, [
    { source: home, target: "/workspace", readonly: false },
  ]);
  const name = args[args.indexOf("--name") + 1];
  // The child owns the stdio pipes, like the gateway. Killing only it closes Docker's stdin.
  const owner = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const docker = spawn("docker", ${JSON.stringify(args)}, { stdio: ["pipe", "pipe", "ignore"] });
    docker.stdout.on("data", (chunk) => process.stdout.write(chunk));
    docker.stdin.write(JSON.stringify({
      type: "call", id: 1, method: "exec", args: ["printf running; sleep 60", { onOutput: true }],
    }) + "\\n");
  `], { stdio: ["ignore", "pipe", "ignore"] });
  let output = "";
  owner.stdout.on("data", (chunk) => { output += chunk.toString(); });
  try {
    await vi.waitFor(() => expect(output).toContain("running"), { timeout: 5000 });
    owner.kill("SIGKILL");
    await vi.waitFor(() => {
      const match = execFileSync("docker", ["ps", "-aq", "--filter", `name=^${name}$`], { encoding: "utf8" });
      expect(match).toBe("");
    }, { timeout: 5000 });
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    try { execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" }); } catch { /* Already removed. */ }
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);

it("aborts only the selected command in a real conversation container", async () => {
  const home = await mkdtemp(join(tmpdir(), "durable-abort-"));
  const env = environment(buildDurableSandboxArgs(agent(home, true), {}, home, [
    { source: home, target: "/workspace", readonly: false },
  ]));
  const controller = new AbortController();
  try {
    let running = false;
    const canceled = env.exec("printf running; sleep 60", {
      onOutput: (text) => { if (text.includes("running")) running = true; },
    }, withAbortSignal(controller.signal, context));
    await vi.waitFor(() => expect(running).toBe(true), { timeout: 5000 });
    const continuing = env.exec("sleep 0.1; printf completed > kept.txt", undefined, context);
    controller.abort();
    expect(await canceled).toMatchObject({ ok: false, error: { code: "aborted" } });
    expect(getOrThrow(await continuing)).toMatchObject({ exitCode: 0 });
    expect(getOrThrow(await env.readTextFile("kept.txt", context))).toBe("completed");
  } finally { await env.cleanup(context); await rm(home, { recursive: true, force: true }); }
}, 15_000);

it("runs through idle deadlines, then reaps on idle and on mount config change", async () => {
  const home = await mkdtemp(join(tmpdir(), "durable-reap-"));
  const workspace = join(home, "agents", "pilot");
  const pool = new DurableSandboxPool(home, "pilot");
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "agent.yaml"), "name: Pilot\n");
    const pilot = agent(workspace, true);
    pilot.sandbox!.idleTimeout = 0.15;
    const config = GatewayConfigSchema.parse({ version: 3, agents: [pilot] });
    const scope = { conversationFiles: join(home, "conversation-files", "main") };
    const id = 1 as ConversationId;
    const first = pool.environment(id, pilot, config, scope);
    const dockerContains = (name: string) => execFileSync("docker", ["ps", "-aq", "--filter", `name=^${name}$`], { encoding: "utf8" }).trim() !== "";
    expect(dockerContains(first.id)).toBe(false);
    expect(getOrThrow(await first.exec("sleep 0.3; printf retained > /workspace/files/retained", undefined, context))).toMatchObject({ exitCode: 0 });
    await vi.waitFor(() => expect(dockerContains(first.id)).toBe(false), { timeout: 5000 });
    const stablePilot = agent(workspace, true);
    const stableConfig = GatewayConfigSchema.parse({ version: 3, agents: [stablePilot] });
    const second = pool.environment(id, stablePilot, stableConfig, scope);
    expect(second.id).not.toBe(first.id);
    expect(getOrThrow(await second.readTextFile("/workspace/files/retained", context))).toBe("retained");
    expect(dockerContains(second.id)).toBe(true);
    await writeFile(join(workspace, "agent.yaml"), "name: Updated\n");
    expect(getOrThrow(await second.readTextFile("/workspace/agent.yaml", context))).toBe("name: Pilot\n");

    const next = agent(workspace);
    const changed = GatewayConfigSchema.parse({ version: 3, agents: [next] });
    setLoadedConfig(changed);
    await vi.waitFor(() => expect(dockerContains(second.id)).toBe(false), { timeout: 5000 });
    const third = pool.environment(id, next, changed, scope);
    expect(third.id).not.toBe(second.id);
    expect(getOrThrow(await third.readTextFile("/workspace/agent.yaml", context))).toBe("name: Updated\n");
    expect(getOrThrow(await third.readTextFile("/workspace/files/retained", context))).toBe("retained");
  } finally { await pool.close(); await rm(home, { recursive: true, force: true }); }
}, 15_000);

it.each([false, true])("masks a saved secret on the next Docker tool call (existing .env: %s)", async (existing) => {
  const home = await mkdtemp(join(tmpdir(), "durable-secret-save-"));
  const workspace = join(home, "agents", "pilot");
  const pool = new DurableSandboxPool(home, "pilot");
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "agent.yaml"), "id: pilot\nname: Pilot\nmodel: { provider: openai, model: fixture }\n");
    if (existing) await writeFile(join(workspace, ".env"), "EXAMPLE_TOKEN=previous-fixture\n");
    const pilot = agent(workspace);
    const config = GatewayConfigSchema.parse({ version: 3, agents: [pilot] });
    const scope = { conversationFiles: join(home, "conversation-files", "main") };
    const id = 1 as ConversationId;
    const first = pool.environment(id, pilot, config, scope);
    const initialCheck = existing ? "test -c /workspace/.env" : "test ! -e /workspace/.env";
    expect(getOrThrow(await first.exec(initialCheck, undefined, context)).exitCode).toBe(0);

    await updateAgentExtensionConfig(workspace, "example", { secrets: { token: "next-fixture" } });
    const next = pool.environment(id, pilot, config, scope);
    expect(next.id).not.toBe(first.id);
    const result = await next.exec('test -c /workspace/.env && test "$(wc -c </workspace/.env)" -eq 0', undefined, context);
    expect(getOrThrow(result).exitCode).toBe(0);
  } finally { await pool.close(); await rm(home, { recursive: true, force: true }); }
}, 15_000);
