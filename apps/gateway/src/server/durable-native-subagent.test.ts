import { once } from "node:events";
import { createServer } from "node:http";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { type Context } from "@earendil-works/chord/context";
import { ok, type FileError } from "@earendil-works/pi-durable/env";
import type { AddressInfo } from "node:net";
import type { Extension, ExtensionContext } from "@mage/shared";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const launchSandbox = vi.hoisted(() => vi.fn<typeof import("../durable/sandbox/transport.js").dockerEnvPipes>());
const launchLegacyExec = vi.hoisted(() => vi.fn<typeof import("../durable/sandbox/transport.js").dockerExecEnvPipes>());
vi.mock("../durable/sandbox/transport.js", async (original) => ({
  ...await original<typeof import("../durable/sandbox/transport.js")>(),
  dockerEnvPipes: launchSandbox,
  dockerExecEnvPipes: launchLegacyExec,
}));
vi.mock("../agents/container.js", async (original) => ({
  ...await original<typeof import("../agents/container.js")>(),
  ensureNetwork: vi.fn(),
  ensureAgentImage: vi.fn(),
  cleanupOrphanContainers: vi.fn(),
}));

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => { resolve = ready; });
  return { promise, resolve };
}

type GatewayOptions = NonNullable<Parameters<typeof startDurableTestGateway>[0]>;

async function startGateway({ multiUser = false, maxActiveRuns, noProfiles = false, extraYaml = "", fixtureExtensions = [], ...options }: {
  maxActiveRuns?: number;
  noProfiles?: boolean;
} & Pick<GatewayOptions, "multiUser" | "extraYaml" | "enableDurableMode" | "customModel" | "startChannels" | "fixtureExtensions" | "additionalAgents"> = {}) {
  return startDurableTestGateway({
    ...options,
    multiUser,
    extraYaml: "toolDeferral: { enabled: false }\n" + extraYaml,
    extraConfig: { extensions: {
      ...(multiUser && { multiUser: {
        enabled: true, autoApprove: true, emailAndPassword: { enabled: true },
        sessionSecret: "fixture-session-secret-for-durable-tests",
      } }),
      subagents: { maxActiveRuns, profiles: noProfiles ? [] : [
      { name: "Counter", cli: "codex" },
      { name: "Researcher", runtime: "pi-sdk", provider: "orchard", model: "small" },
    ] } } },
    fixtureExtensions: async () => [
      (await import("@mage/extension-subagents")).subagentsExtension,
      ...(typeof fixtureExtensions === "function" ? await fixtureExtensions() : fixtureExtensions),
    ],
    async startChannels(context, home) {
      const { subagentsExtension } = await import("@mage/extension-subagents");
      const { buildInnerApi } = await import("./api.core.js");
      const { setExtensionActivator } = await import("../extensions/registry.js");
      const { bindExtensionContext } = await import("../extensions/context.js");
      setExtensionActivator(async () => {}, buildInnerApi, buildInnerApi([subagentsExtension]));
      await subagentsExtension.start(bindExtensionContext(context, subagentsExtension));
      const stop = await options.startChannels?.(context, home);
      return async () => {
        await stop?.();
        await subagentsExtension.stop();
      };
    },
  });
}

async function installCodex(gateway: Awaited<ReturnType<typeof startGateway>>, script: string) {
  const bin = path.join(gateway.home, "native-bin");
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, "codex"), script, { mode: 0o755 });
  vi.stubEnv("PATH", bin + path.delimiter + (process.env.PATH ?? ""));
}

it("returns the Codex answer in a Durable tool result and exposes the same run over HTTP", async () => {
  const gateway = await startGateway();
  try {
    const bin = path.join(gateway.home, "bin");
    await fs.mkdir(bin);
    const answer = "Seven seedlings.\n\n" + "a".repeat(2200);
    await fs.writeFile(path.join(bin, "codex"), `#!/bin/sh
printf '%s\\n' '${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } })}'
echo '{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"command noise"}}'
echo 'diagnostic noise' >&2
`, { mode: 0o755 });
    vi.stubEnv("PATH", bin + path.delimiter + (process.env.PATH ?? ""));
    gateway.script({
      tool: "subagent", args: { action: "start", profile: "Counter", label: "Inventory", prompt: "Count seedlings." },
    }, "Count received.");
    expect((await gateway.send("local", "Delegate the count.", { clientSendId: "count" })).status).toBe(202);
    await gateway.waitForIdle("local");
    const prompt = gateway.prompt(0);
    for (const action of ["start", "status", "logs", "resume", "stop", "list"]) expect(prompt).toContain(action);
    expect(prompt).toContain("Durable Main, private thread, room, or room thread");
    expect(prompt).toContain("Counter (codex · CLI default)");
    expect(prompt).toContain("Researcher (pi-sdk · orchard/small)");
    expect(prompt).not.toContain("mage subagents");
    expect((await gateway.history("local", "?view=full")).messages).toContainEqual(expect.objectContaining({
      role: "toolResult", toolName: "subagent", isError: false,
      content: [{ type: "text", text: expect.stringContaining('"output":"Seven seedlings.') }],
    }));
    const response = await gateway.request("local", "/api/agents/pilot/subagents?conversation=main");
    const listing = await response.json() as { items: { id: string }[] };
    expect(listing).toMatchObject({
      items: [{ label: "Inventory", status: "done", agentId: "pilot", owner: "local", mode: "sync", profile: "Counter", output: "Seven seedlings.\n\n" + "a".repeat(1982) }],
    });
    const runId = listing.items[0].id;
    gateway.script({ tool: "subagent", args: { action: "logs", runId } }, "Log received.");
    expect((await gateway.send("local", "Show the count log.", { clientSendId: "count-log" })).status).toBe(202);
    await gateway.waitForIdle("local");
    expect((await gateway.history("local", "?view=full")).messages).toContainEqual(expect.objectContaining({
      role: "toolResult", toolName: "subagent", isError: false,
      content: [{ type: "text", text: expect.stringContaining('"text":"Seven seedlings.') }],
    }));
  } finally {
    await gateway.close();
  }
});

it("delegates to a gateway model in a Pi SDK session with workspace tools", async () => {
  const calls: { messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] }[] = [];
  const release = latch();
  const secondRequest = latch();
  const provider = createServer(async (request, response) => {
    if (request.headers.authorization !== "Bearer sample-value") {
      request.resume();
      response.writeHead(401).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    calls.push(JSON.parse(body));
    if (calls.length === 1) {
      const command = 'printf "%s|%s" "$ORCHARD_SAMPLE" "$MAGE_CONVERSATION_REF"';
      response.writeHead(200, { "Content-Type": "text/event-stream" }).end([
        "data: " + JSON.stringify({ id: "fixture", choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "call_env", type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } }] },
          finish_reason: null,
        }] }),
        'data: {"id":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
        "data: [DONE]\n\n",
      ].join("\n\n"));
      return;
    }
    if (calls.length === 2) {
      secondRequest.resolve();
      await release.promise;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" }).end([
      'data: {"id":"fixture","choices":[{"index":0,"delta":{"content":"The orchard has three trees."},"finish_reason":null}]}',
      'data: {"id":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]\n\n",
    ].join("\n\n"));
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const gateway = await startGateway();
    try {
      const { port } = provider.address() as AddressInfo;
      vi.stubEnv("MAGE_CONVERSATION_REF", "fixture-conversation");
      await fs.writeFile(path.join(gateway.home, "agents", "pilot", ".env"), "ORCHARD_SAMPLE=sample-value\n");
      await fs.writeFile(path.join(gateway.home, "models.json"), JSON.stringify({ providers: {
        orchard: { api: "openai-completions", baseUrl: "http://127.0.0.1:" + port + "/v1", apiKey: "$ORCHARD_SAMPLE", models: [{ id: "small" }] },
      } }));
      const socket = await gateway.subscribe("local");
      gateway.script({
        tool: "subagent", args: { action: "start", provider: "orchard", model: "small", label: "Survey", prompt: "Count the trees." },
      }, "Survey received.");
      expect((await gateway.postMessage("local", "Delegate the orchard survey.", { clientSendId: "survey" })).status).toBe(202);
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      await secondRequest.promise;
      expect(calls[0]?.messages.find(({ role }) => role === "system")?.content)
        .toContain("Between major steps, write one short sentence on what you found or are checking next.");
      await vi.waitFor(async () => {
        expect(socket.events.filter((event) => event.type === "subagent_changed" && event.agentId === "pilot" && event.status === "running").length).toBeGreaterThan(1);
        const running = await gateway.request("local", "/api/agents/pilot/subagents?conversation=main");
        expect(await running.json()).toMatchObject({
          items: [{ status: "running", updates: [{ text: "Running printf", kind: "tool" }] }],
        });
      }, { timeout: 2500 });
      release.resolve();
      await gateway.waitForIdle("local");
      expect((await gateway.history("local", "?view=full")).messages).toContainEqual(expect.objectContaining({
        role: "toolResult", toolName: "subagent", isError: false,
        content: [{ type: "text", text: expect.stringContaining('"output":"The orchard has three trees."') }],
      }));
      expect(calls[0]?.tools.map(({ function: tool }) => tool.name).sort()).toEqual(["bash", "edit", "read", "write"]);
      expect(calls[1]?.messages).toContainEqual(expect.objectContaining({ role: "tool", content: "sample-value|" }));
      const response = await gateway.request("local", "/api/agents/pilot/subagents?conversation=main");
      const { items: [run] } = await response.json() as { items: { id: string }[] };
      expect(run).toMatchObject({ runtime: "pi-sdk", provider: "orchard", model: "small", status: "done", output: "The orchard has three trees." });
      expect(run).not.toHaveProperty("profile");
      expect(run).not.toHaveProperty("cli");
      const httpResume = await gateway.request("local", "/api/subagents/" + run.id + "/resume", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "Check trees." }),
      });
      expect(httpResume.status).toBe(400);
      expect(await httpResume.json()).toEqual({ error: "Pi-SDK profiles run through the agent subagent tool" });
      gateway.script({
        tool: "subagent", args: { action: "resume", runId: run.id, prompt: "Check the count again." },
      }, "Second survey received.");
      expect((await gateway.send("local", "Ask for a second survey.", { clientSendId: "survey-again" })).status).toBe(202);
      await gateway.waitForIdle("local");
      expect(calls.at(-1)?.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "user", content: [{ type: "text", text: "Count the trees." }] }),
        expect.objectContaining({ role: "assistant", content: "The orchard has three trees." }),
        expect.objectContaining({ role: "user", content: [{ type: "text", text: "Check the count again." }] }),
      ]));
    } finally {
      release.resolve();
      await gateway.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve()));
  }
});

it("rejects a Pi SDK profile at the HTTP start route", async () => {
  const gateway = await startGateway();
  try {
    const response = await gateway.request("local", "/api/subagents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: "Researcher", cli: "codex", label: "Survey", cwd: gateway.home, prompt: "Count trees." }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Pi-SDK profiles run through the agent subagent tool" });
    expect(await (await gateway.request("local", "/api/subagents")).json()).toEqual({ items: [] });
  } finally {
    await gateway.close();
  }
});

it.each(["Main", "private thread"])("reports a native async run into %s and keeps a sync resume silent", async (destination) => {
  const gateway = await startGateway();
  const release = path.join(gateway.home, "release");
  try {
    let sessionId: string | undefined;
    if (destination === "private thread") {
      const thread = await gateway.request("local", "/api/agents/pilot/threads", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      expect(thread.status).toBe(201);
      sessionId = "thread:" + (await thread.json() as { id: string }).id;
    }
    const bin = path.join(gateway.home, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "codex"), `#!/bin/sh
case " $* " in
  *" resume orchard-session "*)
    echo '{"type":"item.completed","item":{"type":"agent_message","text":"Recount finished."}}'
    exit 0 ;;
esac
echo '{"type":"thread.started","thread_id":"orchard-session"}'
for i in $(seq 1 200); do
  if [ -f "${release}" ]; then
    echo '{"type":"item.completed","item":{"type":"agent_message","text":"Seven seedlings."}}'
    echo 'diagnostic noise' >&2
    exit 0
  fi
  sleep 0.05
done
exit 1
`, { mode: 0o755 });
    vi.stubEnv("PATH", bin + path.delimiter + (process.env.PATH ?? ""));
    gateway.script({
      tool: "subagent", args: { action: "start", profile: "Counter", label: "Inventory", prompt: "Count seedlings.", mode: "async" },
    }, "Count delegated.", "Count recorded.");
    expect((await gateway.send("local", "Delegate the count.", { clientSendId: "async-count", sessionId })).status).toBe(202);
    const listing = await gateway.request("local", "/api/subagents");
    const active = await listing.json() as { items: { id: string }[] };
    expect(active).toMatchObject({ items: [{ label: "Inventory", status: "running" }] });
    const runId = active.items[0].id;
    await fs.writeFile(release, "");
    await vi.waitFor(async () => {
      expect((await gateway.waitForIdle("local", sessionId)).items).toContainEqual(expect.objectContaining({
        role: "event", kind: "subagent", label: "Inventory", status: "done", text: "Seven seedlings.", run: runId,
      }));
    }, { timeout: 5000 });
    if (sessionId) expect((await gateway.waitForIdle("local")).items).toEqual([]);
    gateway.script({ tool: "subagent", args: { action: "resume", runId, prompt: "Count again." } }, "Recount received.");
    expect((await gateway.send("local", "Resume and wait for the count.", { clientSendId: "sync-recount", sessionId })).status).toBe(202);
    const query = sessionId ? "?sessionId=" + encodeURIComponent(sessionId) + "&view=full" : "?view=full";
    expect((await gateway.history("local", query)).messages).toContainEqual(expect.objectContaining({
      role: "toolResult", toolName: "subagent", isError: false,
      content: [{ type: "text", text: expect.stringContaining('"output":"Recount finished."') }],
    }));
    expect((await gateway.waitForIdle("local", sessionId)).items.filter((item) => item.role === "event" && item.kind === "subagent"))
      .toHaveLength(1);
  } finally {
    await fs.writeFile(release, "");
    await gateway.close();
  }
});

it("moves a resumed async attempt from Main into its private thread and clears prior progress and output", async () => {
  const gateway = await startGateway();
  const headers = { "Content-Type": "application/json" };
  const main = "/api/agents/pilot/subagents?conversation=main";
  try {
    await installCodex(gateway, `#!/bin/sh
case "$*" in *"Check twice."*) exec sleep 15;; esac
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Three seedlings."}}'
`);
    gateway.script({
      tool: "subagent", id: "first-count",
      args: { action: "start", profile: "Counter", label: "Inventory", prompt: "Count seedlings.", mode: "async" },
    }, "Count delegated.", "I recorded the count.");
    expect((await gateway.send("local", "Delegate the count.", { clientSendId: "initial-count" })).status).toBe(202);
    type Listing = { items: { id: string; startedAt: string }[] };
    const getRuns = async (route: string) => await (await gateway.request("local", route)).json() as Listing;
    const run = await vi.waitFor(async () => {
      const listing = await getRuns(main);
      expect(listing).toMatchObject({
        items: [{ status: "done", toolCallId: "first-count", output: "Three seedlings.", updates: [{ text: "Three seedlings." }] }],
      });
      return listing.items[0];
    });
    await vi.waitFor(async () => expect((await gateway.waitForIdle("local")).items).toContainEqual(
      expect.objectContaining({ role: "event", kind: "subagent", attempt: run.startedAt }),
    ));
    const create = await gateway.request("local", "/api/agents/pilot/threads", { method: "POST", headers, body: "{}" });
    expect(create.status).toBe(201);
    const sessionId = "thread:" + (await create.json() as { id: string }).id;
    gateway.script({
      tool: "subagent", id: "second-count",
      args: { action: "resume", runId: run.id, prompt: "Check twice.", mode: "async" },
    }, "Recount delegated.", "I recorded the recount.");
    expect((await gateway.send("local", "Resume in this thread.", { clientSendId: "thread-count", sessionId })).status).toBe(202);
    const listing = await getRuns("/api/agents/pilot/subagents?conversation=" + sessionId);
    expect(listing).toMatchObject({
      items: [{ id: run.id, status: "running", sessionId, toolCallId: "second-count", updates: [], prompt: "Count seedlings." }],
    });
    expect(listing.items[0]).not.toHaveProperty("output");
    expect(listing.items[0].startedAt).not.toBe(run.startedAt);
    expect(await getRuns(main)).toEqual({ items: [] });
    expect((await gateway.request("local", `/api/agents/pilot/subagents/${run.id}/interrupt`, { method: "POST" })).status).toBe(200);
    await vi.waitFor(async () => expect((await gateway.waitForIdle("local", sessionId)).items).toContainEqual(
      expect.objectContaining({ role: "event", kind: "subagent", attempt: listing.items[0].startedAt, status: "interrupted" }),
    ));
  } finally {
    await gateway.close();
  }
});

it("shares attributed HTTP runs with their native agent and keeps runs and events private", async () => {
  const gateway = await startGateway({ multiUser: true });
  const headers = { "Content-Type": "application/json" };
  try {
    const bin = path.join(gateway.home, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "codex"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    vi.stubEnv("PATH", bin + path.delimiter + (process.env.PATH ?? ""));
    const alice = await gateway.subscribe("alice");
    const bob = await gateway.subscribe("bob");
    const start = (label: string, agentId?: string) => gateway.request("alice", "/api/subagents", {
      method: "POST", headers,
      body: JSON.stringify({ cli: "codex", label, agentId, cwd: gateway.home, prompt: "Check trees." }),
    });
    const tagged = await start("Tagged", "pilot");
    const standalone = await start("Standalone");
    const otherAgent = await start("Other", "sprout");
    const created = await Promise.all([tagged, standalone, otherAgent].map(async (response) => {
      expect(response.status).toBe(201);
      return (await response.json() as { id: string }).id;
    }));
    const [runId] = created;
    await vi.waitFor(() => expect(alice.events).toContainEqual(expect.objectContaining({
      type: "subagent_changed", runId, owner: gateway.accountId("alice"), status: "running",
    })));
    expect(bob.events.filter((event) => event.type === "subagent_changed")).toEqual([]);
    expect(await (await gateway.request("bob", "/api/subagents")).json()).toEqual({ items: [] });
    for (const [method, suffix] of [
      ["GET", ""], ["GET", "/logs"], ["POST", "/interrupt"], ["POST", "/archive"],
      ["POST", "/unarchive"], ["POST", "/resume"], ["DELETE", ""],
    ]) {
      const response = await gateway.request("bob", "/api/subagents/" + runId + suffix, {
        method, headers, ...(suffix === "/resume" && { body: JSON.stringify({ prompt: "Follow up." }) }),
      });
      expect(response.status).toBe(404);
    }
    const listTool = { tool: "subagent", args: { action: "list" } };
    gateway.script(listTool, "Owned runs listed.");
    expect((await gateway.send("alice", "List my runs.", { clientSendId: "alice-runs" })).status).toBe(202);
    await gateway.waitForIdle("alice");
    const result = await gateway.history("alice", "?view=full");
    expect(result.messages).toContainEqual(expect.objectContaining({
      role: "toolResult", isError: false, toolName: "subagent",
      content: [{ type: "text", text: expect.stringMatching(new RegExp('^\\{"items":\\[\\{"id":"' + runId + '".*\\}\\]\\}$')) }],
    }));
    for (const id of created.slice(1)) expect(JSON.stringify(result.messages)).not.toContain(id);

    gateway.script({ tool: "subagent", args: { action: "status", runId } }, "Checked access.");
    expect((await gateway.send("bob", "Check the run.", { clientSendId: "bob-runs" })).status).toBe(202);
    await gateway.waitForIdle("bob");
    expect((await gateway.history("bob", "?view=full")).messages).toContainEqual(expect.objectContaining({
      role: "toolResult", isError: true, toolName: "subagent",
      content: [{ type: "text", text: '{"isError":true,"error":"Subagent not found"}' }],
    }));
    for (const id of created) {
      expect((await gateway.request("alice", "/api/subagents/" + id + "/interrupt", { method: "POST" })).status).toBe(200);
    }
  } finally {
    await gateway.close();
  }
});

it("runs sync starts concurrently and rejects a parallel start over the cap", async () => {
  const gateway = await startGateway({ maxActiveRuns: 2 });
  const bin = path.join(gateway.home, "bin");
  const release = path.join(gateway.home, "release");
  try {
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "codex"), `#!/bin/sh
for i in $(seq 1 200); do
  if [ -f "${release}" ]; then
    echo '{"type":"item.completed","item":{"type":"agent_message","text":"Trees counted."}}'
    exit 0
  fi
  sleep 0.05
done
exit 1
`, { mode: 0o755 });
    vi.stubEnv("PATH", bin + path.delimiter + (process.env.PATH ?? ""));
    gateway.script(["North", "South", "West"].map((label) => ({
      tool: "subagent", args: { action: "start", profile: "Counter", label, prompt: "Count trees." },
    })), "Surveys complete.");
    expect((await gateway.postMessage("local", "Delegate three surveys.", { clientSendId: "overlap" })).status).toBe(202);
    await vi.waitFor(async () => {
      const result = await (await gateway.request("local", "/api/subagents")).json() as { items: { status: string }[] };
      expect(result.items.map(({ status }) => status)).toEqual(["running", "running"]);
    });
    await fs.writeFile(release, "");
    await gateway.waitForIdle("local");
    const result = await gateway.history("local", "?view=full");
    expect(result.messages).toContainEqual(expect.objectContaining({
      role: "toolResult", isError: true, toolName: "subagent",
      content: [{ type: "text", text: expect.stringContaining("maxActiveRuns: 2") }],
    }));
  } finally {
    await fs.writeFile(release, "");
    await gateway.close();
  }
});

it.each(["turn", "tool"])("stops a running Pi SDK request through the %s and keeps its run record", async (stop) => {
  const started = latch();
  const disconnected = latch();
  const provider = createServer((request, response) => {
    request.resume();
    response.once("close", disconnected.resolve);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.flushHeaders();
    started.resolve();
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const gateway = await startGateway();
    try {
      const { port } = provider.address() as AddressInfo;
      await fs.writeFile(path.join(gateway.home, "models.json"), JSON.stringify({ providers: {
        orchard: { api: "openai-completions", baseUrl: "http://127.0.0.1:" + port + "/v1", apiKey: "fixture-key", models: [{ id: "small" }] },
      } }));
      gateway.script({
        tool: "subagent", args: { action: "start", profile: "Researcher", label: "Hold", prompt: "Count trees.",
          mode: stop === "tool" ? "async" : "sync" },
      }, "Survey dispatched.");
      expect((await gateway.postMessage("local", "Start the survey.", { clientSendId: "stop-survey" })).status).toBe(202);
      await started.promise;
      if (stop === "turn") {
        expect((await gateway.request("local", "/api/agents/pilot/stop", { method: "POST" })).status).toBe(200);
      } else {
        await gateway.waitForIdle("local");
        const { items: [run] } = await (await gateway.request("local", "/api/subagents")).json() as { items: { id: string }[] };
        gateway.script({ tool: "subagent", args: { action: "stop", runId: run.id } }, "Survey stopped.", "Stop recorded.");
        expect((await gateway.send("local", "Stop the survey.", { clientSendId: "native-stop" })).status).toBe(202);
      }
      await disconnected.promise;
      await vi.waitFor(async () => {
        expect(await (await gateway.request("local", "/api/subagents")).json()).toMatchObject({
          items: [{ label: "Hold", status: "interrupted" }],
        });
      });
      gateway.script("Ready for another survey.");
      expect((await gateway.send("local", "Are you ready?", { clientSendId: "after-stop" })).status).toBe(202);
      expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ role: "assistant", text: "Ready for another survey." });
    } finally {
      provider.closeAllConnections();
      await gateway.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve()));
  }
});

it("delegates through the host Pi adapter in a legacy session", async () => {
  const turn = { offered: [] as string[], sawAnswer: false };
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body) as {
      messages: { role: string; content: unknown }[];
      tools?: { function: { name: string } }[];
    };
    const offered = input.tools?.map(({ function: tool }) => tool.name) ?? [];
    if (offered.length) turn.offered = offered;
    const result = input.messages.find((message) => message.role === "tool");
    if (result) turn.sawAnswer = JSON.stringify(result.content).includes("Three pear trees.");
    const delegate = offered.includes("subagent") && !result;
    const delta = delegate ? {
      tool_calls: [{ index: 0, id: "call_legacy", type: "function", function: { name: "subagent", arguments: JSON.stringify({
        action: "start", profile: "Counter", label: "Pear survey", prompt: "Count pear trees.",
      }) } }],
    } : { content: result ? (turn.sawAnswer ? "The survey counted three pear trees." : "Survey failed.") : "Survey" };
    response.writeHead(200, { "Content-Type": "text/event-stream" }).end([
      "data: " + JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: null }] }),
      "data: " + JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: delegate ? "tool_calls" : "stop" }] }),
      "data: [DONE]\n\n",
    ].join("\n\n"));
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const { port } = provider.address() as AddressInfo;
    const gateway = await startGateway({
      enableDurableMode: false,
      customModel: { provider: "orchard", model: "small", apiKey: "fixture-key", baseUrl: "http://127.0.0.1:" + port + "/v1" },
    });
    try {
      await installCodex(gateway, '#!/bin/sh\necho \'{"type":"item.completed","item":{"type":"agent_message","text":"Three pear trees."}}\'\n');
      const response = await gateway.send("local", "Delegate the count.", { sessionId: "orchard-legacy" });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ payloads: [{ text: "The survey counted three pear trees." }] });
      expect(turn.offered).toContain("subagent");
      expect(turn.sawAnswer).toBe(true);
    } finally {
      await gateway.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve()));
  }
});

it("delivers an async report to the personal thread of a paired Slack DM", async () => {
  let channels!: ExtensionContext;
  const gateway = await startGateway({
    startChannels(context) {
      channels = context;
      context.registerChannelOwnerResolver?.("slack", () => "local");
      context.registerDeliverySink("slack", async () => ({ receipt: "101.000002" }));
    },
  });
  try {
    await installCodex(gateway, '#!/bin/sh\necho \'{"type":"item.completed","item":{"type":"agent_message","text":"Three pear trees."}}\'\n');
    gateway.script({
      tool: "subagent", args: { action: "start", profile: "Counter", label: "Pear survey", prompt: "Count pear trees.", mode: "async" },
    }, "Count delegated.", "Count recorded.");
    expect(await channels.submitChannelInput!({
      owner: "local", agentId: "pilot", surface: "slack", requestId: "orchard-count",
      actor: { surface: "slack", team: "T-orchard", id: "U-gardener", name: "Gardener" },
      route: { sink: "slack", destination: { channel: "D-orchard" }, ingress: {
        surface: "slack", team: "T-orchard", botKey: "orchard-bot", channel: "D-orchard", thread: "101.000001",
      } },
      text: "Start the count in this thread.",
    })).toMatchObject({ status: "admitted", duplicate: false });
    await vi.waitFor(async () => {
      const listing = await (await gateway.request("local", "/api/subagents")).json() as { items: { id: string; sessionId: string }[] };
      expect(listing).toMatchObject({ items: [{ label: "Pear survey", sessionId: expect.stringMatching(/^thread:/) }] });
      expect((await gateway.waitForIdle("local", listing.items[0].sessionId)).items).toContainEqual(expect.objectContaining({
        role: "event", kind: "subagent", run: listing.items[0].id, text: "Three pear trees.",
      }));
    }, { timeout: 5000 });
    expect((await gateway.waitForIdle("local")).items).toEqual([]);
  } finally {
    await gateway.close();
  }
});

it("rejects unknown targets without creating runs and hides the tool when the agent disables it", async () => {
  const gateway = await startGateway();
  try {
    gateway.script([
      { tool: "subagent", args: { action: "start", profile: "Missing", label: "First", prompt: "Count trees." } },
      { tool: "subagent", args: { action: "start", provider: "orchard", model: "missing", label: "Second", prompt: "Count trees." } },
      { tool: "subagent", args: { action: "start", provider: "codex", model: "fixture-cli", label: "Third", prompt: "Count trees." } },
      { tool: "subagent", args: { action: "start", provider: "opencode", model: "missing", label: "Fourth", prompt: "Count trees." } },
    ], "Checked targets.");
    expect((await gateway.send("local", "Check the targets.", { clientSendId: "unknown-targets" })).status).toBe(202);
    const { messages } = await gateway.history("local", "?view=full");
    for (const error of [
      /Unknown subagent profile: Missing\. Available profiles: .*Researcher/,
      /Model not found: orchard\/missing\\nValid targets:.*Profile Researcher/,
      /Model not found: codex\/fixture-cli\. codex is a CLI runtime, not a gateway provider\.\\nValid targets:.*Profile Researcher/,
      /Model not found: opencode\/missing\\nValid targets:.*Profile Researcher/,
    ]) {
      expect(messages).toContainEqual(expect.objectContaining({
        role: "toolResult", toolName: "subagent", isError: true, content: [{ type: "text", text: expect.stringMatching(error) }],
      }));
    }
    expect(await (await gateway.request("local", "/api/subagents")).json()).toEqual({ items: [] });
    await gateway.configure("fixture", "extensions: { subagents: { enabled: false } }");
    gateway.script("Still here.");
    expect((await gateway.send("local", "Check the orchard.", { clientSendId: "disabled" })).status).toBe(202);
    expect(gateway.offeredTools(-1)).not.toContain("subagent");
    expect(gateway.prompt(-1)).not.toContain("Subagent tool");
  } finally {
    await gateway.close();
  }
});

it("shares service-owned runs across a room's threads and keeps them out of other rooms", async () => {
  const gateway = await startGateway({ multiUser: true });
  const post = (route: string, body: object) => gateway.request("alice", route, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const room = async (name: string) => {
    const created = await post("/api/chat-projects", { name });
    expect(created.ok).toBe(true);
    const route = "/api/rooms/" + (await created.json() as { id: string }).id;
    expect((await post(route + "/agents", { agentId: "pilot" })).ok).toBe(true);
    return route;
  };
  const lastResult = () => gateway.requests.at(-1)?.messages.filter(({ role }) => role === "toolResult").at(-1)?.content;
  const say = async (route: string, id: string, reply: string) => {
    expect((await post(route + "/messages", { message: "@pilot Check the survey.", clientSendId: id })).ok).toBe(true);
    await vi.waitFor(async () => {
      const feed = await (await gateway.request("alice", route + "/feed")).json();
      expect(feed.items).toContainEqual(expect.objectContaining({ role: "assistant", text: reply }));
    }, { timeout: 5000 });
  };
  try {
    await installCodex(gateway, '#!/bin/sh\necho \'{"type":"item.completed","item":{"type":"agent_message","text":"Three pear trees."}}\'\n');
    const orchard = await room("Orchard");
    const meadow = await room("Meadow");
    const args = { action: "start", label: "Pear survey", prompt: "Count pears.", profile: "Counter" };
    gateway.script({ tool: "subagent", args }, "Survey counted.");
    await say(orchard, "room-start", "Survey counted.");
    expect(lastResult()).toEqual([{ type: "text", text: expect.stringContaining('"output":"Three pear trees."') }]);
    // Use the room's first user message as a thread root.
    const feed = await (await gateway.request("alice", orchard + "/feed")).json() as { items: { id: string; role: string }[] };
    const thread = await post(orchard + "/threads", { messageId: feed.items.find(({ role }) => role === "user")?.id });
    expect(thread.ok).toBe(true);
    const threadRoute = orchard + "/threads/" + (await thread.json() as { id: string }).id;
    const list = { tool: "subagent", args: { action: "list" } };
    gateway.script(list, "Same room listed.");
    await say(threadRoute, "same-room-list", "Same room listed.");
    expect(lastResult()).toEqual([{ type: "text", text: expect.stringContaining('"label":"Pear survey"') }]);

    gateway.script(list, "Other room listed.");
    await say(meadow, "other-room-list", "Other room listed.");
    expect(lastResult()).toEqual([{ type: "text", text: '{"items":[]}' }]);
    expect(await (await gateway.request("alice", "/api/subagents")).json()).toEqual({ items: [] });
  } finally {
    await gateway.close();
  }
});

it("refuses a host CLI profile before creating a sandboxed run", async () => {
  const gateway = await startGateway({ extraYaml: "sandbox: { enabled: true, durable: true }\n" });
  try {
    gateway.script({
      tool: "subagent", args: { action: "start", profile: "Counter", label: "Inventory", prompt: "Count seedlings." },
    }, "Choose a Pi profile.");
    expect((await gateway.send("local", "Delegate the count.", { clientSendId: "sandbox-cli" })).status).toBe(202);
    await gateway.waitForIdle("local");
    expect((await gateway.history("local", "?view=full")).messages).toContainEqual(expect.objectContaining({
      role: "toolResult", toolName: "subagent", isError: true,
      content: [{ type: "text", text: expect.stringContaining(
        "Profile Counter runs a host CLI and is not available to sandboxed agents. Use a Pi-SDK profile or a provider/model.",
      ) }],
    }));
    expect(await (await gateway.request("local", "/api/subagents")).json()).toEqual({ items: [] });
  } finally {
    await gateway.close();
  }
});

type ModelCall = {
  messages: { role: string; content: unknown }[];
  tools: { function: { name: string } }[];
};
type ModelToolCall = { tool: string; args: object };
type ModelReply = string | ModelToolCall | ModelToolCall[];

async function startScriptedChild(reply: (call: ModelCall, index: number) => ModelReply | Promise<ModelReply>) {
  const calls: ModelCall[] = [];
  const provider = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      const call: ModelCall = JSON.parse(body);
      calls.push(call);
      const result = await reply(call, calls.length - 1);
      const delta = typeof result === "string" ? { content: result } : {
        tool_calls: (Array.isArray(result) ? result : [result]).map(({ tool, args }, index) => ({
          index, id: `fixture_${calls.length}_${index}`, type: "function",
          function: { name: tool, arguments: JSON.stringify(args) },
        })),
      };
      response.writeHead(200, { "Content-Type": "text/event-stream" }).end([
        "data: " + JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: null }] }),
        "data: " + JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: typeof result === "string" ? "stop" : "tool_calls" }] }),
        "data: [DONE]\n\n",
      ].join("\n\n"));
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  const baseUrl = "http://127.0.0.1:" + (provider.address() as AddressInfo).port + "/v1";
  return {
    calls, baseUrl,
    async configure(home: string) {
      await fs.writeFile(path.join(home, "models.json"), JSON.stringify({ providers: {
        orchard: { api: "openai-completions", baseUrl, apiKey: "fixture-model-key", models: [{ id: "small" }] },
      } }));
    },
    close: () => new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve())),
  };
}

async function fixtureContainer(home: string) {
  const workspace = path.join(home, "container");
  const temporary = path.join(home, "container-tmp");
  await Promise.all([fs.mkdir(workspace), fs.mkdir(temporary)]);
  const entry = new URL("../../../../container/agent-runner/src/env-server.ts", import.meta.url).pathname;
  const { serveExecutionEnv }: {
    serveExecutionEnv(env: ExecutionEnv, input: Readable, output: Writable): Promise<void>;
  } = await import(entry);
  const local = (file: string) => {
    const resolved = path.posix.resolve("/workspace", file);
    if (resolved === "/workspace" || resolved.startsWith("/workspace/")) return workspace + resolved.slice("/workspace".length);
    if (resolved === "/tmp" || resolved.startsWith("/tmp/")) return temporary + resolved.slice("/tmp".length);
    throw new Error("Fixture path is outside the sandbox.");
  };
  class FixtureEnv extends NodeExecutionEnv {
    override async absolutePath(file: string) { return ok<string, FileError>(path.posix.resolve("/workspace", file)); }
    override async canonicalPath(file: string, context: Context) {
      const resolved = await super.canonicalPath(local(file), context);
      return resolved.ok ? ok<string, FileError>(path.posix.resolve("/workspace", file)) : resolved;
    }
    override openBinaryReader(...[file, settings, context]: Parameters<ExecutionEnv["openBinaryReader"]>) {
      return super.openBinaryReader(local(file), settings, context);
    }
    override readTextFile(file: string, context: Context) { return super.readTextFile(local(file), context); }
    override writeFile(...[file, content, context]: Parameters<ExecutionEnv["writeFile"]>) {
      return super.writeFile(local(file), content, context);
    }
    override createDir(...[file, settings, context]: Parameters<ExecutionEnv["createDir"]>) {
      return super.createDir(local(file), settings, context);
    }
    override async exec(...[command, options, context]: Parameters<ExecutionEnv["exec"]>) {
      const result = await super.exec(command, { ...options, cwd: local(options?.cwd ?? "/workspace") }, context);
      if (result.ok && result.value.spillPath) result.value.spillPath = "/tmp" + result.value.spillPath.slice(temporary.length);
      return result;
    }
    override async createTempFile(...[options]: Parameters<ExecutionEnv["createTempFile"]>) {
      const dir = await fs.mkdtemp(path.join(temporary, "output-"));
      const file = path.join(dir, (options?.prefix ?? "file") + (options?.suffix ?? ""));
      await fs.writeFile(file, "");
      return ok<string, FileError>(file);
    }
  }
  const closed = vi.fn();
  return {
    workspace, temporary, closed,
    launch() {
      const input = new PassThrough();
      const output = new PassThrough();
      const done = serveExecutionEnv(new FixtureEnv({ cwd: workspace }), input, output).finally(() => output.end());
      return { input, output, async close() { input.end(); await done; closed(); } };
    },
  };
}

it.each(["durable", "legacy"] as const)("runs Pi subagent workspace tools in the %s parent's container", async (runtime) => {
  const child = await startScriptedChild((call, index) => {
    switch (index) {
      case 0: return { tool: "write", args: { path: "marker", content: "cedar fir" } };
      case 1: return [
        { tool: "edit", args: { path: "marker", edits: [{ oldText: "cedar", newText: "larch" }] } },
        { tool: "edit", args: { path: "./marker", edits: [{ oldText: "fir", newText: "pine" }] } },
      ];
      case 2: return [
        { tool: "read", args: { path: "long-line" } },
        { tool: "edit", args: { path: "long-line", edits: [{ oldText: "aaa", newText: "fir" }] } },
      ];
      case 3: return { tool: "bash", args: { command: "cat marker; printf '\n'; yes needles | head -n 2500" } };
      case 4: {
        const output = String(call.messages.at(-1)?.content);
        const spill = output.match(/Full output: (\/tmp\/[^\s]+)/)?.[1];
        return { tool: "read", args: { path: spill ?? "missing-spill", limit: 1 } };
      }
      default: return "The marker says larch.";
    }
  });
  const gateway = await startGateway({
    extraYaml: `sandbox: { enabled: true, durable: ${runtime === "durable"}, workspaceWritable: true }\n`,
  });
  try {
    const fixture = await fixtureContainer(gateway.home);
    await fs.writeFile(path.join(fixture.workspace, "long-line"), Buffer.alloc(17 * 1024 * 1024, 97));
    const gatewayTmp = path.join(gateway.home, "gateway-tmp");
    await fs.mkdir(gatewayTmp);
    vi.stubEnv("TMPDIR", gatewayTmp);
    await child.configure(gateway.home);
    launchSandbox.mockReset().mockImplementation(fixture.launch);
    launchLegacyExec.mockReset().mockImplementation(fixture.launch);
    const args = { action: "start", profile: "Researcher", label: "Marker", prompt: "Write a marker." };
    if (runtime === "durable") {
      gateway.script({ tool: "subagent", args }, "Marker received.");
      expect((await gateway.send("local", "Delegate the marker.", { clientSendId: "sandbox-marker" })).status).toBe(202);
      await gateway.waitForIdle("local");
    } else {
      const { registerContainerToken, removeContainerToken } = await import("../sdk/container/tokens.js");
      const token = "sandbox-marker-token";
      registerContainerToken(token, {
        agentId: "pilot", sessionId: "orchard-session", runId: "legacy-run", containerName: "sandbox-orchard",
        roots: { workspace: fixture.workspace, uploads: fixture.workspace, data: fixture.workspace }, legacyExtensionTools: [],
      });
      const invoke = async (input: object, timeoutSeconds?: number) => gateway.request("local", "/internal/tools", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
          agentToken: token, sessionId: "orchard-session", tool: "subagent", args: input, timeoutSeconds,
        }),
      });
      try {
        expect(await (await invoke({ ...args, mode: "async" })).json()).toEqual({
          isError: true, error: 'async mode is only available in Web Durable Main, private threads, and rooms or room threads; call again with mode "sync"',
        });
        expect(await (await gateway.request("local", "/api/subagents")).json()).toEqual({ items: [] });
        expect(launchLegacyExec).not.toHaveBeenCalled();
        const response = await invoke(args, 480);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ status: "done", output: "The marker says larch." });
        expect(launchLegacyExec).toHaveBeenCalledOnce();
        expect(launchLegacyExec).toHaveBeenCalledWith([
          "exec", "-i", "--workdir", "/workspace", "sandbox-orchard", "node", "/app/container/agent-runner/dist/env-server-main.js",
        ]);
        expect(fixture.closed).toHaveBeenCalledOnce();
      } finally { removeContainerToken(token); }
    }
    expect(child.calls[0]?.tools.map(({ function: tool }) => tool.name).sort()).toEqual(["bash", "edit", "read", "write"]);
    const largeFileResults = child.calls[3]?.messages.slice(-2).map(({ content }) => String(content)) ?? [];
    const boundedRead = largeFileResults.find((result) => result.includes("Line 1 exceeds the read limit"));
    expect(boundedRead).toBeDefined();
    expect(Buffer.byteLength(boundedRead ?? "")).toBeLessThan(53 * 1024);
    expect(largeFileResults).toContain("Sandbox file exceeds the tool's size limit.");
    const shellOutput = String(child.calls[4]?.messages.at(-1)?.content);
    expect(shellOutput).not.toContain("larch");
    const spill = shellOutput.match(/Full output: (\/tmp\/[^\s]+)/)?.[1];
    expect(spill).toBeTruthy();
    expect(await fs.readFile(path.join(fixture.temporary, spill!.slice("/tmp/".length)), "utf8"))
      .toBe("larch pine\n" + "needles\n".repeat(2500));
    expect(child.calls[5]?.messages.at(-1)?.content).toContain("larch pine");
    expect(await fs.readFile(path.join(fixture.workspace, "marker"), "utf8")).toBe("larch pine");
    await expect(fs.stat(path.join(gateway.home, "agents", "pilot", "marker"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.readdir(gatewayTmp)).filter((file) => file.startsWith("pi-output-"))).toEqual([]);
  } finally {
    await gateway.close();
    launchSandbox.mockReset();
    launchLegacyExec.mockReset();
    await child.close();
  }
}, 20_000);

it("inherits the Durable caller's connector credentials only when requested", async () => {
  const child = await startScriptedChild((call) => call.tools.some(({ function: tool }) => tool.name === "sample_lookup")
    && call.messages.at(-1)?.role === "user" ? { tool: "sample_lookup", args: {} } : "Lookup complete.");
  const { calls } = child;
  try {
    const credentials = new Map<string, string>();
    const lookup: Pick<Extension, "getAgentTools"> = { getAgentTools: () => [{
      name: "sample_lookup", description: "Look up a fixture account.", parameters: { type: "object", properties: {} },
      execute(_args, { userId }) { return credentials.get(userId ?? "") ?? "missing account"; },
    }] };
    const gateway = await startGateway({
      multiUser: true,
      fixtureExtensions: [{
          id: "sample", displayName: "Sample", description: "Fixture connector", configSchema: z.object({}),
          factory: true, dependencies: [], routePrefixes: [], validateConfig: () => ({ valid: true, errors: [] }),
          registerRoutes() {}, async start() {}, async stop() {}, capabilities: () => [], ...lookup,
      }],
    });
    try {
      credentials.set(gateway.accountId("alice"), "cedar account");
      credentials.set(gateway.accountId("bob"), "maple account");
      await child.configure(gateway.home);
      for (const [user, account] of [["alice", "cedar account"], ["bob", "maple account"]] as const) {
        const previous = calls.length;
        gateway.script({ tool: "subagent", args: {
          action: "start", profile: "Researcher", label: "Lookup", prompt: "Look up my account.", inheritTools: true,
        } }, "Lookup received.");
        expect((await gateway.send(user, "Delegate a lookup.", { clientSendId: "lookup" })).status).toBe(202);
        await gateway.waitForIdle(user);
        expect((await gateway.history(user, "?view=full")).messages).toContainEqual(expect.objectContaining({
          role: "toolResult", toolName: "subagent", isError: false,
          content: [{ type: "text", text: expect.stringContaining("Lookup complete.") }],
        }));
        const names = calls[previous].tools.map(({ function: tool }) => tool.name);
        expect(names).toContain("sample_lookup");
        for (const excluded of ["subagent", "send_file", "skill_save", "agent_update_instructions", "task_adopt"]) {
          expect(names).not.toContain(excluded);
        }
        expect(calls.at(-1)?.messages).toContainEqual(expect.objectContaining({ role: "tool", content: account }));
      }
      const { items: [run] } = await (await gateway.request("alice", "/api/subagents")).json() as { items: { id: string }[] };
      gateway.script({ tool: "subagent", args: {
        action: "resume", runId: run.id, prompt: "Finish without opening an account.",
      } }, "Lookup closed.");
      expect((await gateway.send("alice", "Resume with workspace tools.", { clientSendId: "resume-lookup" })).status).toBe(202);
      await gateway.waitForIdle("alice");
      expect(calls.at(-1)?.tools.map(({ function: tool }) => tool.name).sort()).toEqual(["bash", "edit", "read", "write"]);
    } finally { await gateway.close(); }
  } finally {
    await child.close();
  }
});

it("refuses a sandboxed script token on the legacy route and leaves no run", async () => {
  const gateway = await startGateway({ extraYaml: "sandbox: { enabled: true }\n" });
  try {
    const { loadConfig } = await import("../config/index.js");
    const { createExtensionContext } = await import("../extensions/context.js");
    const script = createExtensionContext(loadConfig()).mintToolToken!({
      agentId: "pilot", sessionId: "scheduler:orchard", runId: "fixture-script",
    });
    try {
      const args = { action: "start", profile: "Researcher", label: "Script", prompt: "Count seedlings." };
      for (const [mode, error] of [
        ["sync", "Sandbox container is unavailable."],
        ["async", 'async mode is only available in Web Durable Main, private threads, and rooms or room threads; call again with mode "sync"'],
      ]) {
        const response = await gateway.request("local", "/internal/tools", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
            agentToken: script.token, sessionId: "scheduler:orchard", tool: "subagent", args: { ...args, mode },
          }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ isError: true, error });
      }
      expect(await (await gateway.request("local", "/api/subagents")).json()).toEqual({ items: [] });
    } finally { script.revoke(); }
  } finally { await gateway.close(); }
});

function fixtureExtension(id: string, getAgentTools: NonNullable<Extension["getAgentTools"]>): Extension {
  return {
    id, displayName: id, description: "Fixture connector", configSchema: z.object({}).passthrough(),
    factory: true, dependencies: [], routePrefixes: [], validateConfig: () => ({ valid: true, errors: [] }),
    registerRoutes() {}, async start() {}, async stop() {}, capabilities: () => [], getAgentTools,
  };
}

it("inherits the local connector principal and excludes device tools in a Durable room", async () => {
  const child = await startScriptedChild((_call, index) => index === 0
    ? { tool: "sample_lookup", args: {} }
    : "Room lookup complete.");
  try {
    const principals: (string | undefined)[] = [];
    const gateway = await startGateway({
      multiUser: true,
      fixtureExtensions: [
        fixtureExtension("sample", () => [{
          name: "sample_lookup", description: "Look up a fixture account.", parameters: { type: "object", properties: {} },
          execute(_args, { userId }) {
            principals.push(userId);
            return userId === undefined ? "shared orchard account" : "personal orchard account";
          },
        }]),
        fixtureExtension("deviceTools", () => [{
          name: "sample_device", description: "A fixture device tool.", parameters: { type: "object", properties: {} },
          execute: () => "device tool called",
        }]),
      ],
    });
    try {
      await child.configure(gateway.home);
      const post = (route: string, body: object) => gateway.request("alice", route, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const created = await post("/api/chat-projects", { name: "Orchard" });
      expect(created.ok).toBe(true);
      const room = "/api/rooms/" + (await created.json() as { id: string }).id;
      expect((await post(room + "/agents", { agentId: "pilot" })).ok).toBe(true);

      gateway.script({ tool: "subagent", args: {
        action: "start", profile: "Researcher", label: "Room lookup", prompt: "Look up the shared account.", inheritTools: true,
      } }, "Room lookup received.");
      expect((await post(room + "/messages", { message: "@pilot Delegate a lookup.", clientSendId: "room-lookup" })).ok).toBe(true);
      await vi.waitFor(async () => {
        const feed = await (await gateway.request("alice", room + "/feed")).json();
        expect(feed.items).toContainEqual(expect.objectContaining({ role: "assistant", text: "Room lookup received." }));
      }, { timeout: 5000 });

      const parentResult = gateway.requests.at(-1)?.messages.find(({ role }) => role === "toolResult");
      expect(parentResult).toMatchObject({
        isError: false, content: [{ type: "text", text: expect.stringContaining('"output":"Room lookup complete."') }],
      });
      const tools = child.calls[0]?.tools.map(({ function: tool }) => tool.name);
      expect(tools).toContain("sample_lookup");
      expect(tools).not.toContain("sample_device");
      expect(principals).toEqual([undefined]);
      expect(child.calls[1]?.messages).toContainEqual(expect.objectContaining({ role: "tool", content: "shared orchard account" }));
    } finally { await gateway.close(); }
  } finally { await child.close(); }
});

it("reopens a reaped Durable sandbox for an async inherited call and applies live revocation", async () => {
  const firstShellDone = latch();
  const allowFirstLookup = latch();
  const firstLookupDone = latch();
  const allowSecondLookup = latch();
  const revocationObserved = latch();
  const allowLateShell = latch();
  const calls: unknown[] = [];
  const child = await startScriptedChild(async (_call, index) => {
    switch (index) {
      case 0: return { tool: "bash", args: { command: "printf hickory > async-marker" } };
      case 1:
        firstShellDone.resolve();
        await allowFirstLookup.promise;
        return { tool: "sample_lookup", args: {} };
      case 2:
        firstLookupDone.resolve();
        await allowSecondLookup.promise;
        return { tool: "sample_lookup", args: {} };
      case 3:
        revocationObserved.resolve();
        await allowLateShell.promise;
        return { tool: "bash", args: { command: "printf should-not-run > late-marker" } };
      default: return "Background survey finished.";
    }
  });
  const sandbox = "sandbox: { enabled: true, durable: true, workspaceWritable: true, idleTimeout: 1 }\n";
  const gateway = await startGateway({
    multiUser: true, extraYaml: sandbox,
    fixtureExtensions: [
      fixtureExtension("sample", () => [{
        name: "sample_lookup", description: "Read a fixture marker.", parameters: { type: "object", properties: {} },
        async execute(_args, { userId, requesterId, run, sandboxFiles }) {
          calls.push({ userId, requesterId, background: run?.background, hasDeviceTurnToken: Object.hasOwn(run ?? {}, "deviceTurnToken") });
          if (!sandboxFiles) return "sandbox files missing";
          return Buffer.from(await sandboxFiles.read("/workspace/async-marker", 32)).toString();
        },
      }]),
      fixtureExtension("deviceTools", () => [{
        name: "sample_device", description: "A fixture device tool.", parameters: { type: "object", properties: {} },
        execute: () => "device tool called",
      }]),
    ],
  });
  try {
    const fixture = await fixtureContainer(gateway.home);
    launchSandbox.mockReset().mockImplementation(fixture.launch);
    await child.configure(gateway.home);
    gateway.script({ tool: "subagent", args: {
      action: "start", mode: "async", inheritTools: true, profile: "Researcher", label: "Hickory", prompt: "Survey the trees.",
    } }, "Survey queued.");
    expect((await gateway.send("alice", "Delegate the survey.", { clientSendId: "async-sandbox" })).status).toBe(202);
    await firstShellDone.promise;
    expect((await gateway.waitForIdle("alice")).items).toContainEqual(expect.objectContaining({ role: "assistant", text: "Survey queued." }));
    expect(gateway.offeredTools(0)).toContain("sample_device");
    expect(child.calls[0].tools.map(({ function: tool }) => tool.name)).not.toContain("sample_device");
    expect(await fs.readFile(path.join(fixture.workspace, "async-marker"), "utf8")).toBe("hickory");
    await vi.waitFor(() => expect(fixture.closed).toHaveBeenCalledOnce(), { timeout: 5000 });
    allowFirstLookup.resolve();
    await firstLookupDone.promise;
    expect(launchSandbox).toHaveBeenCalledTimes(2);
    expect(child.calls[2].messages.at(-1)?.content).toBe("hickory");
    expect(calls).toEqual([{
      userId: gateway.accountId("alice"), requesterId: gateway.accountId("alice"),
      background: true, hasDeviceTurnToken: false,
    }]);

    await gateway.configure("fixture", sandbox + "extensions: { sample: { enabled: false } }\n");
    gateway.script("Survey report recorded.");
    allowSecondLookup.resolve();
    await revocationObserved.promise;
    expect(child.calls[3]?.messages.at(-1)?.content).toContain("Tool is no longer available.");
    expect(calls).toHaveLength(1);
    await gateway.configure("fixture", "extensions: { sample: { enabled: false } }\n");
    allowLateShell.resolve();
    await vi.waitFor(() => expect(child.calls[4]?.messages.at(-1)?.content).toBe("Sandbox container is unavailable."));
    await expect(fs.stat(path.join(gateway.home, "agents", "pilot", "late-marker"))).rejects.toMatchObject({ code: "ENOENT" });
    await vi.waitFor(async () => {
      expect((await gateway.waitForIdle("alice")).items).toContainEqual(expect.objectContaining({
        role: "event", kind: "subagent", text: "Background survey finished.",
      }));
    }, { timeout: 5000 });
  } finally {
    allowFirstLookup.resolve();
    allowSecondLookup.resolve();
    allowLateShell.resolve();
    await gateway.close();
    launchSandbox.mockReset();
    await child.close();
  }
}, 20_000);

it("keeps the sender's principal in a legacy shared channel and interrupts a timed-out child", async () => {
  const credentialByUser = new Map<string, string>();
  const lookup = {
    name: "sample_lookup", description: "Read a fixture account.", parameters: { type: "object", properties: {} },
  };
  const child = await startScriptedChild((request) => {
    const message = request.messages.at(-1);
    if (message?.role === "tool") return "Shared lookup complete.";
    if (JSON.stringify(message?.content).includes("Wait for cancellation")) {
      return { tool: "bash", args: { command: "sleep 30" } };
    }
    return { tool: "sample_lookup", args: {} };
  });
  const gateway = await startGateway({
    multiUser: true, extraYaml: "sandbox: { enabled: true }\n",
    fixtureExtensions: [fixtureExtension("sample", () => [{
      ...lookup, execute(_args, { userId, sessionOwnerId, requesterId, run }) {
        return { account: credentialByUser.get(userId ?? ""), sessionOwnerId, requesterId, deviceTurnToken: run?.deviceTurnToken };
      },
    }])],
  });
  const { registerContainerToken, removeContainerToken } = await import("../sdk/container/tokens.js");
  const token = "shared-channel-fixture-token";
  const sender = gateway.accountId("alice");
  try {
    credentialByUser.set(sender, "willow account");
    credentialByUser.set(gateway.accountId("bob"), "birch account");
    await child.configure(gateway.home);
    const fixture = await fixtureContainer(gateway.home);
    launchLegacyExec.mockReset().mockImplementation(fixture.launch);
    registerContainerToken(token, {
      agentId: "pilot", sessionId: "slack:orchard", runId: "shared-run", containerName: "sandbox-shared",
      source: "slack", userId: sender, requesterId: sender, sessionOwnerId: null, deviceTurnToken: "fixture-turn",
      roots: { workspace: fixture.workspace, uploads: fixture.workspace, data: fixture.workspace },
      legacyExtensionTools: [{ ...lookup, extensionId: "sample", canonicalName: "sample_lookup" }],
    });
    const invoke = async (tool: string, args: object, timeoutSeconds?: number) => gateway.request("alice", "/internal/tools", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        agentToken: token, sessionId: "slack:orchard", tool, args, timeoutSeconds,
      }),
    });
    const expected = {
      account: "willow account", sessionOwnerId: null, requesterId: sender, deviceTurnToken: "fixture-turn",
    };
    expect(await (await invoke("sample_lookup", {})).json()).toEqual(expected);
    const args = { action: "start", profile: "Researcher", label: "Shared lookup", prompt: "Read the shared account.", inheritTools: true };
    expect(await (await invoke("subagent", args)).json()).toMatchObject({ status: "done", output: "Shared lookup complete." });
    expect(child.calls[0].tools.map(({ function: tool }) => tool.name).sort()).toEqual(["bash", "edit", "read", "sample_lookup", "write"]);
    expect(JSON.parse(String(child.calls[1].messages.at(-1)?.content))).toEqual(expected);
    expect(launchLegacyExec).not.toHaveBeenCalled();

    const timeout = await invoke("subagent", { ...args, label: "Deadline", prompt: "Wait for cancellation.", inheritTools: false }, 1);
    expect(timeout.status).toBe(504);
    expect(await timeout.json()).toEqual({ error: "tool subagent timed out after 1s" });
    expect(launchLegacyExec).toHaveBeenCalledOnce();
    expect(fixture.closed).toHaveBeenCalledOnce();
    await vi.waitFor(async () => {
      expect(await (await gateway.request("alice", "/api/subagents")).json()).toMatchObject({
        items: expect.arrayContaining([expect.objectContaining({ label: "Deadline", status: "interrupted" })]),
      });
    });
  } finally {
    removeContainerToken(token);
    await gateway.close();
    launchLegacyExec.mockReset();
    await child.close();
  }
}, 15_000);

it("starts a credentialed target advertised to a Codex agent through the CLI bridge", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", undefined);
  vi.stubEnv("OPENAI_API_KEY", undefined);
  const child = await startScriptedChild(() => "Seven seedlings.");
  const gateway = await startGateway({
    noProfiles: true, extraYaml: "sdk: codex",
    customModel: { provider: "orchard", model: "small", apiKey: "fixture-model-key", baseUrl: child.baseUrl },
  });
  try {
    const { getAgent, loadConfig, reloadConfig, resolveWorkspaceDir } = await import("../config/index.js");
    const { durablePromptContributions } = await import("../durable/prompt.js");
    const { mainPrincipal } = await import("../durable/principal.js");
    const { getExtensionRuntime } = await import("../extensions/registry.js");
    const { legacyRuntimeTools } = await import("../runtime-tools/legacy.js");
    const { openRuntimeTools } = await import("../runtime-tools/server.js");
    const { writeTestAgent } = await import("../test-utils/v3-config.js");
    await writeTestAgent(gateway.home, { id: "pilot", model: { provider: "codex", model: "fixture-cli" }, extraYaml: "sdk: codex" });
    reloadConfig();
    const agent = getAgent("pilot")!;
    expect(agent.sdk).toBe("codex");
    const workspaceDir = resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace);
    await fs.writeFile(path.join(workspaceDir, ".env"), "OPENROUTER_API_KEY=fixture-agent-key\n");
    const config = loadConfig();
    const extensionRuntime = getExtensionRuntime();
    const getPrompt = async () => (await durablePromptContributions(
      agent, config, mainPrincipal("pilot", "local", config), extensionRuntime, false,
    )).join("\n");
    const prompt = await getPrompt();
    expect(prompt).not.toContain("Your current model is");
    expect(prompt).toContain("gateway models with gateway credentials");
    expect(prompt).toContain("- Model provider `openrouter`, model `anthropic/claude-haiku-5.5` (fast)");
    expect(prompt).toContain("- Model provider `openrouter`, model `moonshotai/kimi-k3.1-pro` (strong)");
    expect(prompt).not.toContain("Model provider `openai`");
    const target = prompt.match(/^- Model provider `(orchard)`, model `([^`]+)` \(fast\)$/m);
    expect(target?.[2]).toBe("small");
    expect(prompt.match(/^- Model provider `orchard`.*$/gm)).toEqual(["- Model provider `orchard`, model `small` (fast)"]);
    expect(child.calls).toHaveLength(0);

    const abortSignal = new AbortController().signal;
    const bridge = openRuntimeTools(abortSignal, () => legacyRuntimeTools({
      agent, agentId: "pilot", sessionId: "cli-discovery", workspaceDir, message: "Count the seedlings.",
      extensionRuntime, actorKind: "local", abortSignal, onEvent() {}, onHistoryEvent() {},
    }));
    try {
      const mcp = await bridge.mcp();
      const response = await fetch(mcp.url, {
        method: "POST", headers: { authorization: `Bearer ${mcp.token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
          name: "subagent", arguments: { action: "start", provider: target?.[1], model: target?.[2], label: "Orchard count", prompt: "Count the seedlings." },
        } }),
      });
      expect(await response.json()).toMatchObject({
        result: { content: [{ type: "text", text: expect.stringContaining("Seven seedlings.") }] },
      });
    } finally { bridge.close(); }

    await fs.writeFile(path.join(gateway.home, "models.json"), JSON.stringify({ providers: {
      openrouter: { modelOverrides: { "moonshotai/kimi-k3.1-pro": { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } },
    } }));
    const filteredPrompt = await getPrompt();
    expect(filteredPrompt).toContain("- Model provider `openrouter`, model `anthropic/claude-haiku-5.5` (fast)");
    expect(filteredPrompt).not.toContain("moonshotai/kimi-k3.1-pro");
    expect(child.calls).toHaveLength(1);
  } finally {
    await gateway.close();
    await child.close();
  }
}, 15_000);

it.each(["host Pi", "CLI bridge"] as const)("inherits extension tools through the %s", async (runtime) => {
  const child = await startScriptedChild((request) => {
    const names = request.tools.map(({ function: tool }) => tool.name);
    const result = request.messages.at(-1);
    if (names.includes("subagent")) {
      if (result?.role === "tool") return String(result.content).includes("Verified local orchard.") ? "Parent received the lookup." : "Lookup failed.";
      return { tool: "subagent", args: {
        action: "start", profile: "Researcher", label: "Host lookup", prompt: "Look up the account.", inheritTools: true,
      } };
    }
    if (result?.role === "tool") return result.content === "local orchard" ? "Verified local orchard." : "Lookup failed.";
    return { tool: "sample_lookup", args: {} };
  });
  const gateway = await startGateway({
    enableDurableMode: false,
    customModel: { provider: "orchard", model: "small", apiKey: "fixture-model-key", baseUrl: child.baseUrl },
    fixtureExtensions: [fixtureExtension("sample", () => [{
      name: "sample_lookup", description: "Read a fixture account.", parameters: { type: "object", properties: {} },
      execute(_args, { actorKind }) { return actorKind === "local" ? "local orchard" : "missing account"; },
    }])],
  });
  try {
    if (runtime === "host Pi") {
      const response = await gateway.send("local", "Delegate the account lookup.", { sessionId: "host-lookup" });
      expect(await response.json()).toMatchObject({ payloads: [{ text: "Parent received the lookup." }] });
    } else {
      const { getAgent } = await import("../config/index.js");
      const { getExtensionRuntime } = await import("../extensions/registry.js");
      const { legacyRuntimeTools } = await import("../runtime-tools/legacy.js");
      const { openRuntimeTools } = await import("../runtime-tools/server.js");
      const abortSignal = new AbortController().signal;
      const agent = getAgent("pilot")!;
      const bridge = openRuntimeTools(abortSignal, () => legacyRuntimeTools({
        agent, agentId: "pilot", sessionId: "cli-lookup", workspaceDir: agent.workspace, message: "Delegate the account lookup.",
        extensionRuntime: getExtensionRuntime(), actorKind: "local", abortSignal, onEvent() {}, onHistoryEvent() {},
      }));
      try {
        const mcp = await bridge.mcp();
        const response = await fetch(mcp.url, {
          method: "POST", headers: { authorization: `Bearer ${mcp.token}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
            name: "subagent", arguments: { action: "start", profile: "Researcher", label: "CLI lookup", prompt: "Look up the account.", inheritTools: true },
          } }),
        });
        expect(await response.json()).toMatchObject({
          result: { content: [{ type: "text", text: expect.stringContaining("Verified local orchard.") }] },
        });
      } finally { bridge.close(); }
    }
    const turn = child.calls.find(({ tools }) => !tools.some(({ function: tool }) => tool.name === "subagent"));
    expect(turn?.tools.map(({ function: tool }) => tool.name).sort()).toEqual(["bash", "edit", "read", "sample_lookup", "write"]);
  } finally {
    await gateway.close();
    await child.close();
  }
}, 15_000);

it("leaves a stored CLI run and its logs untouched when a sandboxed agent tries to resume it", async () => {
  const gateway = await startGateway();
  const request = async (route: string) => (await gateway.request("local", route)).json();
  try {
    await installCodex(gateway, '#!/bin/sh\necho \'{"type":"item.completed","item":{"type":"agent_message","text":"Three pear trees."}}\'\n');
    gateway.script({ tool: "subagent", args: {
      action: "start", profile: "Counter", label: "Inventory", prompt: "Count seedlings.",
    } }, "Inventory recorded.");
    expect((await gateway.send("local", "Start inventory.", { clientSendId: "cli-before-sandbox" })).status).toBe(202);
    await gateway.waitForIdle("local");
    const { items: [run] } = await request("/api/subagents") as { items: { id: string; status: string }[] };
    expect(run.status).toBe("done");
    const route = "/api/subagents/" + run.id;
    const before = await Promise.all([request(route), request(route + "/logs")]);

    await gateway.configure("fixture", "sandbox: { enabled: true, durable: true }\n");
    gateway.script([
      { tool: "subagent", args: { action: "resume", runId: run.id, prompt: "Count again.", inheritTools: true } },
      { tool: "subagent", args: { action: "start", profile: "Researcher", label: "Elsewhere", prompt: "Count again.", cwd: "/tmp" } },
    ], "Use a sandbox Pi profile.");
    expect((await gateway.send("local", "Try both requests.", { clientSendId: "cli-resume-refused" })).status).toBe(202);
    await gateway.waitForIdle("local");
    const { messages } = await gateway.history("local", "?view=full");
    for (const error of [
      `Run ${run.id} runs a host CLI and cannot be resumed by sandboxed agents. Start a new run with a Pi-SDK profile or a provider/model.`,
      "Sandboxed subagents work in /workspace and do not accept cwd.",
    ]) {
      expect(messages).toContainEqual(expect.objectContaining({
        role: "toolResult", toolName: "subagent", isError: true, content: [{ type: "text", text: expect.stringContaining(error) }],
      }));
    }
    expect(await Promise.all([request(route), request(route + "/logs")])).toEqual(before);
    expect((await request("/api/subagents") as { items: unknown[] }).items).toHaveLength(1);
  } finally { await gateway.close(); }
}, 15_000);

it.each(["room", "room thread"] as const)("wakes the parent in its originating %s after a native async worker completes", async (destination) => {
  const multiUser = destination === "room thread";
  const gateway = await startGateway({
    multiUser, enableDurableMode: !multiUser,
    additionalAgents: [{ id: "watcher", model: { provider: "faux", model: "fixture" } }],
  });
  const post = (body: object): RequestInit => ({
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const request = (path: string, init?: RequestInit) => gateway.request(multiUser ? "alice" : "local", path, init);
  try {
    await installCodex(gateway, '#!/bin/sh\necho \'{"type":"item.completed","item":{"type":"agent_message","text":"Private orchard tally: seven."}}\'\n');
    const created = await request("/api/rooms", post({ name: "Orchard tally", agentIds: ["pilot", "watcher"] }));
    expect(created.status).toBe(201);
    const room = "/api/rooms/" + (await created.json()).id;
    let scope = room;
    if (destination === "room thread") {
      const thread = await request(room + "/threads", post({}));
      expect(thread.status).toBe(201);
      scope += "/threads/" + (await thread.json()).id;
    }
    gateway.script({ tool: "subagent", args: {
      action: "start", mode: "async", profile: "Counter", label: "Orchard tally", prompt: "Count seedlings.",
    } }, "Tally started.", "Seven seedlings confirmed.");
    expect((await request(scope + "/messages", post({ clientSendId: "orchard", message: "@pilot count the seedlings." }))).status).toBe(200);
    await vi.waitFor(async () => {
      const feed = await (await request(scope + "/feed")).json();
      expect(feed.items.slice(-2)).toMatchObject([
        { role: "event", kind: "subagent-completion", label: "Orchard tally", status: "done" },
        { role: "assistant", text: "Seven seedlings confirmed." },
      ]);
      expect(JSON.stringify(feed)).not.toContain("Private orchard tally: seven.");
    }, { timeout: 5000 });
    if (destination === "room thread") expect((await (await request(room + "/feed")).json()).items).toEqual([]);
    expect(JSON.stringify(gateway.requests.at(-1)?.messages)).toContain("Private orchard tally: seven.");
    expect(gateway.callCount()).toBe(3);
  } finally { await gateway.close(); }
}, 15_000);

it("rejects HTTP room report targets outside the authenticated user's local membership", async () => {
  const gateway = await startGateway({ multiUser: true });
  const post = (body: object): RequestInit => ({
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  async function createRoom(agentIds: string[]) {
    const response = await gateway.request("alice", "/api/rooms", post({ name: "Meadow survey", agentIds }));
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  }
  try {
    const empty = await createRoom([]);
    const joined = await createRoom(["pilot"]);
    const thread = await gateway.request("alice", "/api/rooms/" + empty + "/threads", post({}));
    expect(thread.status).toBe(201);
    for (const [user, target, reason] of [
      ["alice", "room:" + empty, "local agent membership"],
      ["alice", "room:" + joined + "/thread:" + (await thread.json()).id, "thread does not belong"],
      ["bob", "room:" + joined, "room owned by the report owner"],
    ] as const) {
      const response = await gateway.request(user, "/api/subagents", post({
        cli: "codex", label: "Survey", cwd: gateway.home, prompt: "Count seedlings.", agentId: "pilot",
        reportBack: { agentId: "pilot", owner: gateway.accountId(user), target },
      }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining(reason) });
      expect(await (await gateway.request(user, "/api/subagents")).json()).toEqual({ items: [] });
    }
  } finally { await gateway.close(); }
}, 15_000);
