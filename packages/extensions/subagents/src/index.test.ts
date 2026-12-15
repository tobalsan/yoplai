import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Hono, type Context } from "hono";
import { describe, expect, it, vi } from "vitest";
import { AgentSandboxConfigSchema, type AgentConfig, type ExtensionContext, type GatewayConfig, type SubagentReportInput, SubagentsExtensionConfigSchema } from "@yoplai/shared";
import { subagentsExtension } from "./index.js";

import { interruptSubagentRun, setSubagentArchived, startSubagentRun, waitForSubagentBackgroundWork } from "./runtime.js";

it("scopes chat runs, logs, and interrupt by agent, owner, and conversation", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-chat-subagents-"));
  const app = new Hono();
  app.use("*", async (c: Context, next) => {
    c.set("multiUserAuthContext", { session: { userId: c.req.header("X-Test-User") ?? "alice" } });
    await next();
  });
  const config: GatewayConfig = { agents: [], sessions: { idleMinutes: 360 } };
  const runtime = { dataDir, emit: () => undefined };
  const ids: string[] = [];
  const start = async (agentId: string, owner: string, sessionId: string, label: string) => {
    const run = await startSubagentRun(runtime, {
      cli: "codex", cwd: dataDir, agentId, owner, sessionId, label, prompt: "Check sample.",
    });
    ids.push(run.id);
    return run;
  };
  await subagentsExtension.start(context(config, dataDir));
  subagentsExtension.registerRoutes?.(app);
  try {
    await fs.writeFile(path.join(dataDir, "codex"), `#!/bin/sh
printf '%s' '{"type":"item.completed",'
while [ ! -f "logs-release" ]; do sleep 0.05; done
printf '%s\\n' '"item":{"type":"agent_message","text":"Three sample trees."}}'
exec sleep 30
`, { mode: 0o755 });
    vi.stubEnv("PATH", dataDir + path.delimiter + (process.env.PATH ?? ""));
    const main = await start("scout", "alice", "durable-main", "Garden");
    await setSubagentArchived(runtime, main.id, true);
    const thread = await start("scout", "alice", "thread:tools", "Tools");
    const otherOwner = await start("scout", "bob", "durable-main", "Plants");
    const otherAgent = await start("helper", "alice", "durable-main", "Paths");
    const route = "/agents/scout/subagents";
    expect(await (await app.request(route + "?conversation=main")).json()).toMatchObject({
      items: [{ id: main.id, archived: true }],
    });
    expect(await (await app.request(route + "?conversation=thread:tools")).json()).toMatchObject({
      items: [{ id: thread.id }],
    });
    for (const id of [otherOwner.id, otherAgent.id]) {
      expect((await app.request(`${route}/${id}/logs?since=0`)).status).toBe(404);
      expect((await app.request(`${route}/${id}/interrupt`, { method: "POST" })).status).toBe(404);
    }
    const logRoute = `${route}/${main.id}/logs`;
    const headers = { "X-Test-User": "alice" };
    await vi.waitFor(async () => {
      const rawPreview = await app.request(`/subagents/${main.id}/logs`, { headers });
      expect(await rawPreview.json()).toMatchObject({ events: [
        { type: "user" }, { type: "stdout", text: '{"type":"item.completed",' },
      ] });
    });
    const logs = await app.request(logRoute + "?since=0");
    expect(logs.status).toBe(200);
    const first = await logs.json() as { cursor: number; events: unknown[] };
    expect(first.events).toEqual([{ type: "user", text: "Check sample." }]);
    expect((await app.request(logRoute + "?since=0.5")).status).toBe(400);
    await fs.writeFile(path.join(dataDir, "logs-release"), "");
    await vi.waitFor(async () => {
      const next = await app.request(logRoute + "?since=" + first.cursor);
      expect(await next.json()).toMatchObject({ events: [{ type: "item.completed", text: "Three sample trees." }] });
    });
    const stopped = await app.request(`${route}/${main.id}/interrupt`, { method: "POST" });
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toMatchObject({ id: main.id, status: "interrupted" });
  } finally {
    for (const id of ids) await interruptSubagentRun(runtime, id);
    await waitForSubagentBackgroundWork();
    await subagentsExtension.stop();
    vi.unstubAllEnvs();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

function context(
  config: GatewayConfig,
  dataDir = "/tmp/yoplai-subagents-test"
): ExtensionContext {
  return {
    getConfig: () => config,
    getDataDir: () => dataDir,
    reloadConfig: () => undefined,
    getAgent: () => undefined,
    getAgents: () => [],
    isAgentActive: () => false,
    isAgentStreaming: () => false,
    resolveWorkspaceDir: () => "",
    runAgent: async () => ({
      payloads: [],
      meta: { durationMs: 0, sessionId: "test" },
    }),
    getSubagentTemplates: () => config.subagents ?? [],
    resolveSessionId: async () => undefined,
    getSessionEntry: async () => undefined,
    hasSession: async () => false,
    resetSession: async () => {},
    ensureSession: async () => ({ sessionId: "session", updatedAt: 0 }),
    clearSessionEntry: async () => undefined,
    restoreSessionUpdatedAt: () => undefined,
    deleteSession: () => undefined,
    invalidateHistoryCache: async () => undefined,
    getSessionHistory: async () => [],
    registerDeliverySink: () => () => undefined,
    getDeliverySink: () => undefined,
    registerUserNotifier: () => () => undefined,
    getUserNotifiers: () => new Map(),
    subscribe: () => () => undefined,
    emit: () => undefined,
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };
}

async function writeRun(
  dataDir: string,
  runId: string,
  cwd: string,
  archived = false
) {
  const runDir = path.join(dataDir, "sessions", "subagents", "runs", runId);
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(
    path.join(runDir, "config.json"),
    JSON.stringify({
      id: runId,
      label: runId,
      cli: "codex",
      cwd,
      prompt: "test",
      createdAt: "2026-04-27T00:00:00.000Z",
      archived,
    }),
    "utf8"
  );
  await fs.writeFile(
    path.join(runDir, "state.json"),
    JSON.stringify({
      startedAt: "2026-04-27T00:00:00.000Z",
      status: "done",
      exitCode: 0,
    }),
    "utf8"
  );
  await fs.writeFile(path.join(runDir, "logs.jsonl"), "", "utf8");
}

async function writeProjectSubagentRun(
  projectsRoot: string,
  params: {
    projectId: string;
    sliceId: string;
    slug: string;
    source: "manual" | "orchestrator";
  }
) {
  const runDir = path.join(
    projectsRoot,
    `${params.projectId}_test`,
    "sessions",
    params.slug
  );
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(
    path.join(runDir, "config.json"),
    JSON.stringify({
      type: "subagent",
      cli: "codex",
      name: "Worker",
      projectId: params.projectId,
      sliceId: params.sliceId,
      source: params.source,
    }),
    "utf8"
  );
  await fs.writeFile(
    path.join(runDir, "state.json"),
    JSON.stringify({
      supervisor_pid: process.pid,
      project_id: params.projectId,
      slice_id: params.sliceId,
      started_at: new Date().toISOString(),
    }),
    "utf8"
  );
  await fs.writeFile(path.join(runDir, "history.jsonl"), "", "utf8");
  await fs.writeFile(
    path.join(runDir, "logs.jsonl"),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "done" },
    }),
    "utf8"
  );
}

async function writeResumableProjectSubagentRun(
  projectsRoot: string,
  params: {
    projectId: string;
    slug: string;
    sessionId: string;
  }
) {
  const projectDir = path.join(projectsRoot, `${params.projectId}_test`);
  const runDir = path.join(projectDir, "sessions", params.slug);
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(
    path.join(runDir, "config.json"),
    JSON.stringify({
      type: "subagent",
      cli: "codex",
      name: "Worker",
      projectId: params.projectId,
      source: "manual",
      runMode: "none",
    }),
    "utf8"
  );
  await fs.writeFile(
    path.join(runDir, "state.json"),
    JSON.stringify({
      session_id: params.sessionId,
      run_mode: "none",
      worktree_path: projectDir,
      status: "interrupted",
    }),
    "utf8"
  );
  await fs.writeFile(path.join(runDir, "history.jsonl"), "", "utf8");
  await fs.writeFile(path.join(runDir, "logs.jsonl"), "", "utf8");
}

describe("subagents extension profile resolution", () => {
  it.each(["opencode", "antigravity", "grok"] as const)("hides and refuses a %s profile in a sandbox", async (cli) => {
    const config: GatewayConfig = {
      agents: [], sessions: { idleMinutes: 360 },
      extensions: { subagents: { profiles: [{ name: "Scout", cli }] } },
    };
    const agent = {
      id: "scout", model: { provider: "orchard", model: "small" },
      sandbox: AgentSandboxConfigSchema.parse({ enabled: true }),
    } as AgentConfig;
    await subagentsExtension.start(context(config));
    try {
      expect(await subagentsExtension.getSystemPromptContributions?.(agent)).not.toContain("Profile Scout");
      const [tool] = (await subagentsExtension.getAgentTools?.(agent)) ?? [];
      expect(await tool!.execute({
        action: "start", label: "Canopy", profile: "Scout", prompt: "Check the canopy.",
      }, { agent, config, subagent: { sandboxed: true } })).toMatchObject({
        isError: true, error: expect.stringContaining("runs a host CLI and is not available to sandboxed agents"),
      });
    } finally {
      await subagentsExtension.stop();
    }
  });

  it("names all supported CLIs when an HTTP start supplies an unknown CLI", async () => {
    const app = new Hono();
    subagentsExtension.registerRoutes(app);
    const response = await app.request("/subagents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cli: "gemini" }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "cli must be one of: claude, codex, pi, opencode, antigravity, grok",
    });
  });

  it("only advertises the calling agent's model on Pi", async () => {
    const pi = { id: "scout", sdk: "pi", model: { provider: "orchard", model: "small" } } as AgentConfig;
    const cli = { ...pi, sdk: "codex", model: { provider: "codex", model: "sample-cli" } };
    expect(await subagentsExtension.getSystemPromptContributions?.(pi)).toContain("Your current model is orchard/small.");
    const prompt = await subagentsExtension.getSystemPromptContributions?.(cli);
    expect(prompt).not.toContain("codex/sample-cli");
    expect(prompt).toContain("gateway models with gateway credentials, not your CLI runtime or login");
  });

  it("lists curated profiles before fast and strong targets for sandboxed agents", async () => {
    const config: GatewayConfig = {
      agents: [], sessions: { idleMinutes: 360 },
      extensions: { subagents: { profiles: [{ name: "Scout", runtime: "pi-sdk", provider: "orchard", model: "small" }] } },
    };
    const agent = {
      id: "scout", model: { provider: "orchard", model: "small" },
      sandbox: AgentSandboxConfigSchema.parse({ enabled: true }),
    } as AgentConfig;
    const metadata = { name: "Fixture", contextWindow: 8192, image: false, reasoning: false, free: false };
    const listPiSubagentModels = vi.fn(async () => [
      { ...metadata, provider: "orchard", model: "small", tier: "fast" as const },
      { ...metadata, provider: "orchard", model: "large", tier: "strong" as const },
      { ...metadata, provider: "grove", model: "lab/seedling", tier: "fast,strong" as const },
      { ...metadata, provider: "grove", model: "sapling" },
    ]);
    await subagentsExtension.start({ ...context(config), listPiSubagentModels });
    try {
      const prompt = await subagentsExtension.getSystemPromptContributions?.(agent);
      expect(String(prompt).split("\n").slice(-5)).toEqual([
        "- Profile Scout (pi-sdk · orchard/small)",
        "- Model provider `orchard`, model `small` (fast)",
        "- Model provider `orchard`, model `large` (strong)",
        "- Model provider `grove`, model `lab/seedling` (fast, strong)",
        "- Use action `models` to see more models.",
      ]);
      expect(listPiSubagentModels).toHaveBeenCalledTimes(1);
      expect(listPiSubagentModels).toHaveBeenCalledWith({ agentId: "scout" });
    } finally {
      await subagentsExtension.stop();
    }
  });

  it("filters and bounds the credentialed catalog returned by the models action", async () => {
    const config: GatewayConfig = { agents: [], sessions: { idleMinutes: 360 } };
    const agent = { id: "scout", model: { provider: "orchard", model: "small" } } as AgentConfig;
    const match = { provider: "orchard", model: "lab/seedling", name: "Spring Seedling", contextWindow: 8192, image: true, reasoning: false, free: true };
    await subagentsExtension.start({
      ...context(config),
      listPiSubagentModels: async () => [
        { ...match, tier: "fast" },
        { ...match, provider: "grove" },
        { ...match, model: "lab/early-spring", name: "Early Bud" },
        ...Array.from({ length: 200 }, (_, index) => ({ ...match, model: `tree-${index}`, name: "Tree" })),
      ],
    });
    try {
      const [tool] = (await subagentsExtension.getAgentTools?.(agent)) ?? [];
      expect(tool?.name).toBe("subagent");
      const execute = (args: object) => tool!.execute(args, { agent, config });
      expect(await execute({ action: "models", provider: "orchard", query: "SEEDLING" })).toEqual({ items: [match] });
      expect(await execute({ action: "models", query: "EARLY" })).toMatchObject({ items: [{ model: "lab/early-spring" }] });
      const result = await execute({ action: "models" });
      expect(result).toMatchObject({
        truncated: true,
        note: expect.stringMatching(/provider.*query/),
      });
      const { items } = result as { items: unknown[] };
      expect(items[0]).toEqual(match);
      expect(items.length).toBeGreaterThan(1);
      expect(items.length).toBeLessThan(203);
      expect(JSON.stringify(items).length).toBeLessThanOrEqual(8000);
    } finally {
      await subagentsExtension.stop();
    }
  });

  it("names usable targets in native start errors", async () => {
    const config: GatewayConfig = { agents: [], sessions: { idleMinutes: 360 } };
    const agent = { id: "scout", model: { provider: "orchard", model: "small" } } as AgentConfig;
    const pick = "- Model provider `orchard`, model `small` (fast)";
    await subagentsExtension.start({
      ...context(config),
      listPiSubagentModels: async () => [
        { provider: "orchard", model: "small", name: "Small", tier: "fast", contextWindow: 8192, image: false, reasoning: false, free: false },
      ],
      preparePiSubagent: async () => { throw new Error("Model not found: orchard/missing"); },
    });
    try {
      const [tool] = (await subagentsExtension.getAgentTools?.(agent)) ?? [];
      expect(tool?.name).toBe("subagent");
      const start = { action: "start", label: "Check trees", prompt: "Count the trees." };
      expect(await tool!.execute({ ...start, profile: "Unknown" }, { agent, config })).toEqual({
        isError: true, error: "Unknown subagent profile: Unknown. No profiles are configured.\n" + pick,
      });
      const curated: GatewayConfig = { ...config, extensions: { subagents: { profiles: [
        { name: "Scout", runtime: "pi-sdk", provider: "orchard", model: "large" },
      ] } } };
      expect(await tool!.execute({ ...start, profile: "Unknown" }, { agent, config: curated })).toEqual({
        isError: true, error: "Unknown subagent profile: Unknown. Available profiles: Scout",
      });
      expect(await tool!.execute({ ...start, provider: "orchard", model: "missing" }, { agent, config: curated })).toEqual({
        isError: true, error: "Model not found: orchard/missing\nValid targets:\n- Profile Scout (pi-sdk · orchard/large)\n" + pick,
      });
    } finally {
      await subagentsExtension.stop();
    }
  });

  it("uses only curated profiles for discovery when builtin models are off", async () => {
    const config: GatewayConfig = {
      agents: [], sessions: { idleMinutes: 360 },
      extensions: { subagents: SubagentsExtensionConfigSchema.parse({
        builtinModels: false,
        profiles: [{ name: "Scout", runtime: "pi-sdk", provider: "orchard", model: "small" }],
      }) },
    };
    const agent = { id: "scout", model: { provider: "orchard", model: "small" } } as AgentConfig;
    const listPiSubagentModels = vi.fn(async () => [
      { provider: "orchard", model: "large", name: "Large", tier: "strong" as const, contextWindow: 8192, image: false, reasoning: false, free: false },
    ]);
    await subagentsExtension.start({
      ...context(config), listPiSubagentModels,
      preparePiSubagent: async () => { throw new Error("Model not found: orchard/missing"); },
    });
    try {
      const prompt = await subagentsExtension.getSystemPromptContributions?.(agent);
      expect(prompt).toContain("Profile Scout");
      expect(prompt).not.toContain("model `large`");
      expect(prompt).not.toContain("action `models`");
      const [tool] = (await subagentsExtension.getAgentTools?.(agent)) ?? [];
      expect(tool?.name).toBe("subagent");
      expect(await tool!.execute({ action: "models" }, { agent, config })).toEqual({
        isError: true, error: "Model listing is turned off on this gateway; use a configured profile.",
      });
      expect(await tool!.execute({
        action: "start", provider: "orchard", model: "missing", label: "Check trees", prompt: "Count the trees.",
      }, { agent, config })).toEqual({
        isError: true, error: "Model not found: orchard/missing\nValid targets:\n- Profile Scout (pi-sdk · orchard/small)",
      });
      expect(listPiSubagentModels).not.toHaveBeenCalled();
    } finally {
      await subagentsExtension.stop();
    }
  });

  it("offers sandboxed agents only Pi profiles and explains timeout and tool inheritance", async () => {
    const config: GatewayConfig = {
      agents: [],
      sessions: { idleMinutes: 360 },
      extensions: { subagents: { profiles: [
        { name: "Orchard", runtime: "pi-sdk", provider: "faux", model: "small" },
        { name: "Surveyor", cli: "codex" },
      ] } },
    };
    const host = { id: "scout", model: { provider: "faux", model: "small" } } as AgentConfig;
    const sandbox = { ...host, sandbox: AgentSandboxConfigSchema.parse({ enabled: true }) };
    await subagentsExtension.start(context(config));
    try {
      expect(await subagentsExtension.getAgentTools?.(sandbox)).toEqual([
        expect.objectContaining({ name: "subagent" }),
      ]);
      const sandboxPrompt = await subagentsExtension.getSystemPromptContributions?.(sandbox);
      expect(sandboxPrompt).toContain("Profile Orchard");
      expect(sandboxPrompt).not.toContain("Surveyor");
      expect(sandboxPrompt).toContain("pass `timeout` in seconds");
      expect(sandboxPrompt).toContain("inheritTools: true");
      const hostPrompt = await subagentsExtension.getSystemPromptContributions?.(host);
      expect(hostPrompt).toContain("Profile Orchard");
      expect(hostPrompt).toContain("Profile Surveyor");
      expect(hostPrompt).toContain("inheritTools: true");
      expect(hostPrompt).not.toContain("pass `timeout` in seconds");
    } finally {
      await subagentsExtension.stop();
    }
  });

  it("validates report destinations and lets only the authenticated report owner retarget a run", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-subagents-"));
    const app = new Hono();
    app.use("*", async (c: Context, next) => {
      const userId = c.req.header("X-Test-User");
      if (userId) c.set("multiUserAuthContext", { session: { userId } });
      await next();
    });
    const report = vi.fn(async (_input: SubagentReportInput) => ({ status: "admitted" as const, duplicate: false }));
    const post = (url: string, user: string, body: Record<string, unknown>) =>
      app.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Test-User": user },
        body: JSON.stringify(body),
      });
    try {
      const binDir = path.join(dataDir, "bin");
      await fs.mkdir(binDir);
      await fs.writeFile(path.join(binDir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
      await subagentsExtension.start({
        ...context({ agents: [], sessions: { idleMinutes: 360 } }, dataDir),
        submitSubagentReport: report,
      });
      subagentsExtension.registerRoutes(app);
      const start = { cli: "codex", cwd: dataDir, prompt: "Inspect the sample.", label: "Survey" };
      for (const reportBack of [
        null, {}, { agentId: "scout", owner: "reader" },
        { agentId: "scout", owner: "reader", target: "room:sample" },
        { agentId: "scout", owner: "reader", target: "thread:" },
        { agentId: "scout", owner: "reader", target: "main", instruction: 42 },
      ]) {
        expect((await post("/subagents", "reader", { ...start, reportBack })).status).toBe(400);
      }
      const reportBack = { agentId: "scout", owner: "reader", target: "thread:draft", instruction: "Summarize." };
      expect((await post("/subagents", "visitor", { ...start, reportBack })).status).toBe(403);
      const created = await post("/subagents", "reader", { ...start, reportBack });
      expect(created.status).toBe(201);
      const { id } = await created.json() as { id: string };
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      expect((await post(`/subagents/${id}/resume`, "visitor", { prompt: "Wrong owner." })).status).toBe(404);
      expect((await post(`/subagents/${id}/resume`, "reader", { prompt: "Follow up." })).status).toBe(200);
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
      for (const [input] of report.mock.calls) {
        expect(input).toMatchObject({
          agentId: "scout", owner: "reader", label: "Survey", target: { threadId: "draft" },
          text: expect.stringContaining("Instruction: Summarize."),
        });
      }
      const resume = `/subagents/${id}/resume`;
      const prompt = "Review the next draft.";
      const next = { agentId: "scout", owner: "reader", target: "thread:revision" };
      const invalid = { ...next, target: "room:revision" };
      const invalidStart = await post("/subagents", "reader", { ...start, reportBack: invalid });
      const invalidResume = await post(resume, "reader", { prompt, reportBack: invalid });
      const error = {
        error: 'reportBack requires a Durable Main or private thread origin with agentId, owner, and target ("main" or "thread:<id>"), and an optional text instruction.',
      };
      expect(invalidStart.status).toBe(400);
      expect(invalidResume.status).toBe(400);
      expect(await invalidStart.json()).toEqual(error);
      expect(await invalidResume.json()).toEqual(error);
      const forged = await post(resume, "reader", { prompt, reportBack: { ...next, owner: "visitor" } });
      expect(forged.status).toBe(403);
      expect(await forged.json()).toEqual({ error: "Report owner must match the authenticated user." });
      const wrongOwner = await post(resume, "visitor", { prompt, reportBack: { ...next, owner: "visitor" } });
      expect(wrongOwner.status).toBe(404);
      expect(await wrongOwner.json()).toEqual({ error: "Subagent not found" });
      expect((await post(resume, "reader", { prompt, reportBack: next })).status).toBe(200);
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(3));
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ target: { threadId: "revision" } }));
    } finally {
      vi.unstubAllEnvs();
      await subagentsExtension.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("uses top-level subagent cli templates as profiles", async () => {
    const app = new Hono();
    await subagentsExtension.start(
      context({
        agents: [],
        sessions: { idleMinutes: 360 },
        subagents: [
          {
            name: "Worker",
            cli: "codex",
            model: "gpt-5.3-codex",
            reasoning: "medium",
            type: "worker",
            runMode: "worktree",
          },
        ],
      })
    );
    subagentsExtension.registerRoutes(app);

    const res = await app.request("/subagents", {
      method: "POST",
      body: JSON.stringify({
        profile: "Worker",
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "cwd, prompt, and label are required",
    });
    await subagentsExtension.stop();
  });

  it("returns a clear error for unknown profiles", async () => {
    const app = new Hono();
    await subagentsExtension.start(
      context({
        agents: [],
        sessions: { idleMinutes: 360 },
        subagents: [
          {
            name: "Worker",
            cli: "codex",
            model: "gpt-5.3-codex",
            reasoning: "medium",
            type: "worker",
            runMode: "worktree",
          },
        ],
      })
    );
    subagentsExtension.registerRoutes(app);

    const res = await app.request("/subagents", {
      method: "POST",
      body: JSON.stringify({
        profile: "worker",
        cwd: ".",
        prompt: "test",
        label: "test",
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Unknown subagent profile: worker. Available profiles: Worker",
    });
    await subagentsExtension.stop();
  });

  it("filters listed runs by canonical cwd query", async () => {
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-subagents-")
    );
    const realDir = await fs.mkdtemp(path.join(dataDir, "real-"));
    const linkDir = path.join(dataDir, "link");
    const otherDir = await fs.mkdtemp(path.join(dataDir, "other-"));
    await fs.symlink(realDir, linkDir);
    await writeRun(dataDir, "run-match", linkDir);
    await writeRun(dataDir, "run-other", otherDir);
    const app = new Hono();
    try {
      await subagentsExtension.start(
        context({ agents: [], sessions: { idleMinutes: 360 } }, dataDir)
      );
      subagentsExtension.registerRoutes(app);

      const res = await app.request(
        `/subagents?cwd=${encodeURIComponent(realDir)}`
      );
      const data = (await res.json()) as { items: Array<{ id: string }> };

      expect(data.items.map((run) => run.id)).toEqual(["run-match"]);
    } finally {
      await subagentsExtension.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("includes running project orchestrator runs in the default list", async () => {
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-subagents-")
    );
    const projectsRoot = path.join(dataDir, "projects");
    const app = new Hono();
    try {
      await writeProjectSubagentRun(projectsRoot, {
        projectId: "PRO-1",
        sliceId: "PRO-1-S01",
        slug: "worker",
        source: "orchestrator",
      });
      await subagentsExtension.start(
        context(
          {
            agents: [],
            sessions: { idleMinutes: 360 },
            extensions: { projects: { root: projectsRoot } },
          },
          dataDir
        )
      );
      subagentsExtension.registerRoutes(app);

      const res = await app.request("/subagents?status=running");
      const data = (await res.json()) as {
        items: Array<{
          id?: string;
          projectId?: string;
          sliceId?: string;
          source?: string;
          status?: string;
        }>;
      };

      expect(data.items).toEqual([
        expect.objectContaining({
          id: "PRO-1:worker",
          projectId: "PRO-1",
          sliceId: "PRO-1-S01",
          source: "orchestrator",
          status: "running",
        }),
      ]);
    } finally {
      await subagentsExtension.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("filters project runs by project and slice and serves logs by synthetic id", async () => {
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-subagents-")
    );
    const projectsRoot = path.join(dataDir, "projects");
    const app = new Hono();
    try {
      await writeProjectSubagentRun(projectsRoot, {
        projectId: "PRO-1",
        sliceId: "PRO-1-S01",
        slug: "worker",
        source: "orchestrator",
      });
      await writeProjectSubagentRun(projectsRoot, {
        projectId: "PRO-1",
        sliceId: "PRO-1-S02",
        slug: "reviewer",
        source: "orchestrator",
      });
      await subagentsExtension.start(
        context(
          {
            agents: [],
            sessions: { idleMinutes: 360 },
            extensions: { projects: { root: projectsRoot } },
          },
          dataDir
        )
      );
      subagentsExtension.registerRoutes(app);

      const listRes = await app.request(
        "/subagents?projectId=PRO-1&sliceId=PRO-1-S01"
      );
      const listData = (await listRes.json()) as {
        items: Array<{ id?: string; sliceId?: string }>;
      };

      expect(listData.items).toEqual([
        expect.objectContaining({
          id: "PRO-1:worker",
          sliceId: "PRO-1-S01",
        }),
      ]);

      const logsRes = await app.request("/subagents/PRO-1:worker/logs?since=0");
      const logsData = (await logsRes.json()) as {
        events: Array<{ text?: string }>;
      };

      expect(logsData.events[0]?.text).toBe("done");
    } finally {
      await subagentsExtension.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("resumes project runs addressed by synthetic id", async () => {
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-subagents-")
    );
    const projectsRoot = path.join(dataDir, "projects");
    const projectDir = path.join(projectsRoot, "PRO-1_test");
    const binDir = path.join(dataDir, "bin");
    const app = new Hono();
    const previousPath = process.env.PATH;
    try {
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(
        path.join(binDir, "codex"),
        [
          "#!/bin/sh",
          'echo "$@"',
          'while [ ! -f "resume-release" ]; do sleep 0.05; done',
        ].join("\n"),
        { mode: 0o755 }
      );
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      await writeResumableProjectSubagentRun(projectsRoot, {
        projectId: "PRO-1",
        slug: "worker",
        sessionId: "codex-session-1",
      });
      await subagentsExtension.start(
        context(
          {
            agents: [],
            sessions: { idleMinutes: 360 },
            extensions: { projects: { root: projectsRoot } },
          },
          dataDir
        )
      );
      subagentsExtension.registerRoutes(app);

      const res = await app.request("/subagents/PRO-1:worker/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "follow up", reportBack: null, enableReportBack: true }),
      });

      expect(res.status).toBe(201);
      const logsPath = path.join(projectDir, "sessions", "worker", "logs.jsonl");
      try {
        await vi.waitFor(async () => {
          const logs = await fs.readFile(logsPath, "utf8");
          expect(logs).toContain("resume codex-session-1 follow up");
        });
      } finally {
        // Let the harness exit after stdout arrives, then wait for final state before teardown.
        await fs.writeFile(path.join(projectDir, "resume-release"), "");
        await vi.waitFor(async () => {
          const runs = await app.request("/subagents?projectId=PRO-1");
          expect(await runs.json()).toMatchObject({
            items: [{ id: "PRO-1:worker", status: "done", finishedAt: expect.any(String) }],
          });
        });
      }
    } finally {
      process.env.PATH = previousPath;
      await subagentsExtension.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("supports cwd home expansion and includeArchived=1", async () => {
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-subagents-")
    );
    const homeRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-subagents-home-root-")
    );
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = homeRoot;
    process.env.USERPROFILE = homeRoot;
    const homeDir = await fs.mkdtemp(
      path.join(os.homedir(), ".yoplai-subagents-home-")
    );
    const app = new Hono();
    try {
      const cwd = path.join(homeDir, "home-run");
      await fs.mkdir(cwd, { recursive: true });
      await writeRun(dataDir, "run-home", cwd, true);
      await writeRun(dataDir, "run-other", dataDir, true);
      await subagentsExtension.start(
        context({ agents: [], sessions: { idleMinutes: 360 } }, dataDir)
      );
      subagentsExtension.registerRoutes(app);

      const res = await app.request(
        `/subagents?includeArchived=1&cwd=${encodeURIComponent(
          `~/${path.relative(os.homedir(), cwd)}`
        )}`
      );
      const data = (await res.json()) as { items: Array<{ id: string }> };

      expect(data.items.map((run) => run.id)).toEqual(["run-home"]);
    } finally {
      await subagentsExtension.stop();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      await fs.rm(dataDir, { recursive: true, force: true });
      await fs.rm(homeRoot, { recursive: true, force: true });
    }
  });
});
