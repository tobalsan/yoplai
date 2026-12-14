import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ExtensionContext } from "@yoplai/shared";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => { resolve = ready; });
  return { promise, resolve };
}

type GatewayOptions = NonNullable<Parameters<typeof startDurableTestGateway>[0]>;

async function startGateway({ multiUser = false, maxActiveRuns, extraYaml = "", ...options }: {
  maxActiveRuns?: number;
} & Pick<GatewayOptions, "multiUser" | "extraYaml" | "enableDurableMode" | "customModel" | "startChannels"> = {}) {
  return startDurableTestGateway({
    ...options,
    multiUser,
    extraYaml: "toolDeferral: { enabled: false }\n" + extraYaml,
    extraConfig: { extensions: {
      ...(multiUser && { multiUser: {
        enabled: true, autoApprove: true, emailAndPassword: { enabled: true },
        sessionSecret: "fixture-session-secret-for-durable-tests",
      } }),
      subagents: { maxActiveRuns, profiles: [
      { name: "Counter", cli: "codex" },
      { name: "Researcher", runtime: "pi-sdk", provider: "orchard", model: "small" },
    ] } } },
    fixtureExtensions: async () => [(await import("@yoplai/extension-subagents")).subagentsExtension],
    async startChannels(context, home) {
      const { subagentsExtension } = await import("@yoplai/extension-subagents");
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
    await fs.writeFile(path.join(bin, "codex"), `#!/bin/sh
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Seven seedlings."}}'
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
    expect(prompt).toContain("Durable Main and private threads");
    expect(prompt).toContain("Counter (codex · CLI default)");
    expect(prompt).toContain("Researcher (pi-sdk · orchard/small)");
    expect(prompt).not.toContain("yoplai subagents");
    expect((await gateway.history("local", "?view=full")).messages).toContainEqual(expect.objectContaining({
      role: "toolResult", toolName: "subagent", isError: false,
      content: [{ type: "text", text: expect.stringContaining('"output":"Seven seedlings."') }],
    }));
    const response = await gateway.request("local", "/api/subagents");
    const listing = await response.json() as { items: { id: string }[] };
    expect(listing).toMatchObject({
      items: [{ label: "Inventory", status: "done", agentId: "pilot", owner: "local", mode: "sync" }],
    });
    const runId = listing.items[0].id;
    gateway.script({ tool: "subagent", args: { action: "logs", runId } }, "Log received.");
    expect((await gateway.send("local", "Show the count log.", { clientSendId: "count-log" })).status).toBe(202);
    await gateway.waitForIdle("local");
    expect((await gateway.history("local", "?view=full")).messages).toContainEqual(expect.objectContaining({
      role: "toolResult", toolName: "subagent", isError: false,
      content: [{ type: "text", text: expect.stringContaining('"text":"Seven seedlings."') }],
    }));
  } finally {
    await gateway.close();
  }
});

it("delegates to a gateway model in a Pi SDK session with workspace tools", async () => {
  const calls: { messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] }[] = [];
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
      const command = 'printf "%s|%s" "$ORCHARD_SAMPLE" "$YOPLAI_CONVERSATION_REF"';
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
      vi.stubEnv("YOPLAI_CONVERSATION_REF", "fixture-conversation");
      await fs.writeFile(path.join(gateway.home, "agents", "pilot", ".env"), "ORCHARD_SAMPLE=sample-value\n");
      await fs.writeFile(path.join(gateway.home, "models.json"), JSON.stringify({ providers: {
        orchard: { api: "openai-completions", baseUrl: "http://127.0.0.1:" + port + "/v1", apiKey: "$ORCHARD_SAMPLE", models: [{ id: "small" }] },
      } }));
      gateway.script({
        tool: "subagent", args: { action: "start", provider: "orchard", model: "small", label: "Survey", prompt: "Count the trees." },
      }, "Survey received.");
      expect((await gateway.send("local", "Delegate the orchard survey.", { clientSendId: "survey" })).status).toBe(202);
      await gateway.waitForIdle("local");
      expect((await gateway.history("local", "?view=full")).messages).toContainEqual(expect.objectContaining({
        role: "toolResult", toolName: "subagent", isError: false,
        content: [{ type: "text", text: expect.stringContaining('"output":"The orchard has three trees."') }],
      }));
      expect(calls[0]?.tools.map(({ function: tool }) => tool.name).sort()).toEqual(["bash", "edit", "read", "write"]);
      expect(calls[1]?.messages).toContainEqual(expect.objectContaining({ role: "tool", content: "sample-value|" }));
      const response = await gateway.request("local", "/api/subagents");
      const { items: [run] } = await response.json() as { items: { id: string }[] };
      expect(run).toMatchObject({ runtime: "pi-sdk", provider: "orchard", model: "small", status: "done" });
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
    ], "Checked targets.");
    expect((await gateway.send("local", "Check the two targets.", { clientSendId: "unknown-targets" })).status).toBe(202);
    const { messages } = await gateway.history("local", "?view=full");
    for (const error of ["Unknown subagent profile: Missing", "Model not found: orchard/missing"]) {
      expect(messages).toContainEqual(expect.objectContaining({
        role: "toolResult", toolName: "subagent", isError: true, content: [{ type: "text", text: expect.stringContaining(error) }],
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
    gateway.script({ tool: "subagent", args: { ...args, mode: "async" } }, "Async refused.");
    await say(orchard, "async-refused", "Async refused.");
    expect(lastResult()).toEqual([{ type: "text", text: expect.stringContaining("async mode is only available") }]);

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
