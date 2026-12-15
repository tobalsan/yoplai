import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { DEVICE_PROTOCOL_VERSION, type FullHistoryMessage, type GatewayConfig } from "@yoplai/shared";

describe("createExtensionContext media helpers", () => {
  let tmpDir: string;
  let prevHomeDir: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-context-"));
    prevHomeDir = process.env.YOPLAI_HOME;
    process.env.YOPLAI_HOME = tmpDir;
    vi.resetModules();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (prevHomeDir === undefined) delete process.env.YOPLAI_HOME;
    else process.env.YOPLAI_HOME = prevHomeDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("mints an agent-scoped owner tool token and revokes it idempotently", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, { agents: [{ id: "alpha" }] });
    const { createExtensionContext, bindExtensionContext } = await import("./context.js");
    const { loadConfig } = await import("../config/index.js");
    const { validateContainerToken, getContainerTokenUserId, getContainerTokenContext } = await import("../sdk/container/tokens.js");
    const ctx = bindExtensionContext(createExtensionContext(loadConfig()), { id: "scheduler" });
    const minted = ctx.mintToolToken!({ agentId: "alpha", userId: "alice", sessionId: "scheduler:job:run", runId: "run" });
    try {
      expect(validateContainerToken(minted.token, "alpha")).toBe(true);
      expect(validateContainerToken(minted.token, "other")).toBe(false);
      expect(getContainerTokenUserId(minted.token, "alpha")).toBe("alice");
      const entry = getContainerTokenContext(minted.token)!;
      expect(entry).toMatchObject({ agentId: "alpha", userId: "alice", actorKind: "service", source: "system", background: true, sessionId: "scheduler:job:run", runId: "run" });
      expect(entry.actorUserId).toBeUndefined();
      expect(entry.roots).toEqual({ workspace: path.join(tmpDir, "agents/alpha"), data: path.join(tmpDir, "agents/alpha"), uploads: path.join(tmpDir, "agents/alpha") });
      expect(entry.registerFileOutput).toBeUndefined();
      expect(entry.emitProgress).toBeUndefined();
      expect(entry.oauthProviders).toBeUndefined();
      minted.revoke();
      expect(entry.abortController.signal.aborted).toBe(true);
      expect(validateContainerToken(minted.token, "alpha")).toBe(false);
      expect(getContainerTokenUserId(minted.token, "alpha")).toBeUndefined();
      expect(() => minted.revoke()).not.toThrow();
    } finally { minted.revoke(); }
  });

  it.each([
    [{ bind: "lan", port: 4080 }, "4091", "http://127.0.0.1:4091"],
    [{ host: "100.64.0.8", port: 4080 }, undefined, "http://100.64.0.8:4080"],
    [{ host: "::1", port: 4080 }, undefined, "http://[::1]:4080"],
    [{}, undefined, "http://127.0.0.1:4000"],
  ])("mints team-only tokens with a host-reachable gateway URL (%j)", async (gateway, runningPort, expectedUrl) => {
    vi.stubEnv("YOPLAI_GATEWAY_PORT", runningPort);
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, { agents: [{ id: "alpha" }], extraConfig: { gateway } });
    const { createExtensionContext } = await import("./context.js");
    const { loadConfig } = await import("../config/index.js");
    const { getContainerTokenUserId, validateContainerToken } = await import("../sdk/container/tokens.js");
    const ctx = createExtensionContext(loadConfig());
    const first = ctx.mintToolToken!({ agentId: "alpha", sessionId: "scheduler:job:run", runId: "run" });
    const second = ctx.mintToolToken!({ agentId: "alpha", sessionId: "scheduler:job:run2", runId: "run2" });
    try {
      expect(first.gatewayUrl).toBe(expectedUrl);
      expect(getContainerTokenUserId(first.token, "alpha")).toBeUndefined();
      expect(validateContainerToken(first.token, "alpha")).toBe(true);
      expect(second.token).not.toBe(first.token);
      first.revoke();
      expect(validateContainerToken(first.token, "alpha")).toBe(false);
      expect(validateContainerToken(second.token, "alpha")).toBe(true);
    } finally { first.revoke(); second.revoke(); }
  });

  it("gives the webhook admin method to the webhooks extension only, acting as a tool", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, { agents: [{ id: "alpha" }] });
    const { createExtensionContext, bindExtensionContext } = await import("./context.js");
    const { loadConfig, getAgent, resolveWorkspaceDir } = await import("../config/index.js");
    const context = createExtensionContext(loadConfig());
    expect(bindExtensionContext(context, { id: "scheduler" }).manageAgentWebhooks).toBeUndefined();
    const created = await bindExtensionContext(context, { id: "webhooks" }).manageAgentWebhooks!("alpha", { userId: undefined }, { action: "create", input: { name: "github-push", prompt: "Triage it" } });
    expect(created).toMatchObject({ name: "github-push", enabled: false, pendingApproval: true });
    const agent = getAgent("alpha")!;
    const yaml = await fs.readFile(path.join(resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace), "agent.yaml"), "utf8");
    expect(yaml).toContain("pendingApproval: true");
    expect(getAgent("alpha")!.webhooks?.["github-push"]).toMatchObject({ enabled: false, pendingApproval: true });
  });

  it("denies a queued webhook tool rotation when an ordinary admin loses approval", async () => {
    const { default: Database } = await import("better-sqlite3");
    const { default: lockfile } = await import("proper-lockfile");
    const { setMultiUserRuntime } = await import("@yoplai/extension-multi-user/runtime-state");
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, {
      agents: [{ id: "alpha", extraYaml: "webhooks:\n  incoming: { prompt: Sample, credentialMode: owner, ownerUserId: alice }" }],
      extensions: { multiUser: { enabled: true, sessionSecret: "synthetic-session-secret-for-context-test", emailAndPassword: { enabled: true } } },
    });
    const { createExtensionContext, bindExtensionContext } = await import("./context.js");
    const { loadConfig } = await import("../config/index.js");
    const { getExtensionRuntime } = await import("./registry.js");
    const extensionRuntime = getExtensionRuntime();
    const isEnabled = extensionRuntime.isEnabled.bind(extensionRuntime);
    vi.spyOn(extensionRuntime, "isEnabled").mockImplementation((id, config) => id === "multiUser" || isEnabled(id, config));
    const ctx = bindExtensionContext(createExtensionContext(loadConfig()), { id: "webhooks" });
    const workspace = path.join(tmpDir, "agents", "alpha");
    const yamlPath = path.join(workspace, "agent.yaml");
    const storePath = path.join(tmpDir, "webhook-secrets.json");
    const yaml = await fs.readFile(yamlPath, "utf8");
    const secrets = JSON.stringify({ "alpha:incoming": "sample-url-key" });
    await fs.writeFile(storePath, secrets);

    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE user (id TEXT, name TEXT, email TEXT, approved INTEGER, role TEXT, banned INTEGER)");
      db.prepare("INSERT INTO user VALUES ('alice', 'Alice', 'alice@example.test', 1, 'admin', 0)").run();
      type Runtime = NonNullable<Parameters<typeof setMultiUserRuntime>[0]>;
      const runtime: Pick<Runtime, "db"> & { forks: Pick<Runtime["forks"], "getForkByAgentId"> } = {
        db, forks: { getForkByAgentId: () => null },
      };
      setMultiUserRuntime(runtime as Runtime);
      const actor = { userId: "alice" };
      expect(await ctx.manageAgentWebhooks!("alpha", actor, { action: "list" })).toMatchObject([{ url: expect.stringContaining("sample-url-key") }]);
      const release = await lockfile.lock(workspace, { realpath: false });
      const lock = vi.spyOn(lockfile, "lock");
      const result = expect(ctx.manageAgentWebhooks!("alpha", actor, { action: "rotate", name: "incoming" }))
        .rejects.toMatchObject({ status: 403 });
      try {
        await vi.waitFor(() => expect(lock).toHaveBeenCalledWith(workspace, expect.anything()));
        db.prepare("UPDATE user SET approved = 0 WHERE id = 'alice'").run();
      } finally {
        await release();
        lock.mockRestore();
        await result;
      }
      expect(await fs.readFile(yamlPath, "utf8")).toBe(yaml);
      expect(await fs.readFile(storePath, "utf8")).toBe(secrets);
    } finally {
      setMultiUserRuntime(null);
      db.close();
    }
  });

  it("denies the local webhook tool bypass when only the registry indicates multi-user mode", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, { agents: [{ id: "alpha" }] });
    const { createExtensionContext, bindExtensionContext } = await import("./context.js");
    const { loadConfig } = await import("../config/index.js");
    const { getExtensionRuntime } = await import("./registry.js");
    const extensionRuntime = getExtensionRuntime();
    const isEnabled = extensionRuntime.isEnabled.bind(extensionRuntime);
    vi.spyOn(extensionRuntime, "isEnabled").mockImplementation((id, config) => id === "multiUser" || isEnabled(id, config));
    const ctx = bindExtensionContext(createExtensionContext(loadConfig()), { id: "webhooks" });
    await expect(ctx.manageAgentWebhooks!("alpha", {}, { action: "list" })).rejects.toMatchObject({ status: 403 });
  });

  it("tells an extension whether the device relay of a user is online", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, { agents: [{ id: "alpha" }] });
    const { createExtensionContext } = await import("./context.js");
    const { loadConfig } = await import("../config/index.js");
    const { getDeviceRegistry } = await import("../relay/device-registry.js");
    const { EventEmitter } = await import("node:events");
    const ctx = createExtensionContext(loadConfig());
    expect(ctx.isDeviceOnline?.()).toBe(false);
    const socket = Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn(), terminate: vi.fn(), readyState: 1, OPEN: 1 });
    getDeviceRegistry().accept(socket as never, "local");
    socket.emit("message", Buffer.from(JSON.stringify({ type: "hello", protocolVersion: DEVICE_PROTOCOL_VERSION, deviceName: "laptop" })));
    expect(ctx.isDeviceOnline?.()).toBe(true);
    expect(ctx.isDeviceOnline?.("local")).toBe(true);
    expect(ctx.isDeviceOnline?.("someone-else")).toBe(false);
    socket.emit("close");
    expect(ctx.isDeviceOnline?.()).toBe(false);
  });

  it("emits extension fields at the top level on one physical JSON line", async () => {
    const { createExtensionContext } = await import("./context.js");
    const logger = createExtensionContext({} as GatewayConfig).logger;
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    logger.info("started", { jobId: "job-1", message: "first\nsecond" });
    logger.warn("refused", { agentId: "alpha", status: 404 });
    logger.error("failed", "short failure", { runId: "run-1", channel: "slack" });

    for (const [spy, expected] of [
      [info, { level: "info", ts: expect.any(String), msg: "started", jobId: "job-1", message: "first\nsecond" }],
      [warn, { level: "warn", ts: expect.any(String), msg: "refused", agentId: "alpha", status: 404 }],
      [error, { level: "error", ts: expect.any(String), msg: "failed", message: "short failure", runId: "run-1", channel: "slack" }],
    ] as const) {
      expect(spy.mock.calls).toHaveLength(1);
      const args = spy.mock.calls[0]!;
      expect(args).toHaveLength(1);
      expect(args[0]).toMatch(/^\{"level"/);
      expect(args[0].split("\n")).toHaveLength(1);
      expect(JSON.parse(args[0])).toEqual(expected);
    }
  });

  it("preserves legacy details and error call shapes", async () => {
    const { createExtensionContext } = await import("./context.js");
    const logger = createExtensionContext({} as GatewayConfig).logger;
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("legacy failure");
    class Detail { value = 1; }

    logger.info("empty");
    logger.info("multiple", { jobId: "job-1" }, "extra");
    logger.info("array", [1, 2]);
    logger.warn("error detail", failure);
    logger.warn("class detail", new Detail());
    logger.error("alone");
    logger.error("failed", failure, "ignored", { ignored: true });

    expect(info.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { level: "info", ts: expect.any(String), msg: "empty", details: [] },
      { level: "info", ts: expect.any(String), msg: "multiple", details: [{ jobId: "job-1" }, "extra"] },
      { level: "info", ts: expect.any(String), msg: "array", details: [[1, 2]] },
    ]);
    expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { level: "warn", ts: expect.any(String), msg: "error detail", details: [{ message: "legacy failure", stack: failure.stack }] },
      { level: "warn", ts: expect.any(String), msg: "class detail", details: [{ value: 1 }] },
    ]);
    expect(error.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { level: "error", ts: expect.any(String), msg: "alone", message: "alone" },
      { level: "error", ts: expect.any(String), msg: "failed", message: "legacy failure", stack: failure.stack },
    ]);
  });

  it("keeps explicit error diagnostic fields when the error is a short string", async () => {
    const { createExtensionContext } = await import("./context.js");
    const logger = createExtensionContext({} as GatewayConfig).logger;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    logger.error("failed", "Short failure", {
      status: 503, endpoint: "https://api.example.test/items", requestId: "req-1",
      details: { retry: true },
    });
    expect(JSON.parse(error.mock.calls[0]![0])).toEqual({
      level: "error", ts: expect.any(String), msg: "failed", message: "Short failure",
      status: 503, endpoint: "https://api.example.test/items", requestId: "req-1",
      details: { retry: true },
    });
  });

  it("preserves explicit null diagnostics extracted from legacy Error objects", async () => {
    const { createExtensionContext } = await import("./context.js");
    const logger = createExtensionContext({} as GatewayConfig).logger;
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = Object.assign(new Error("Legacy failure"), { status: null, endpoint: null, requestId: null });
    logger.error("failed", failure);
    expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({
      status: null, endpoint: null, requestId: null,
    });
  });

  it("exposes encrypted personal and team credential resolution", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, {
      agents: [],
      extraConfig: { oauth: { encryptionKey: "context-test-encryption-key" } },
    });
    const { createExtensionContext } = await import("./context.js");
    const ctx = createExtensionContext({} as GatewayConfig);
    const credentials = ctx.credentials!;
    const team = { agentId: "probe", integration: "mcp:claap", scope: { type: "team" } as const };
    const personal = { ...team, scope: { type: "personal", userId: "alice" } as const };
    credentials.save(team, { account: "shared" });
    credentials.save(personal, { account: "alice" });
    const lookup = { agentId: "probe", integration: "mcp:claap", connectUrl: "/connect" };
    expect(credentials.resolve({ ...lookup, requesterUserId: "alice" })).toMatchObject({ payload: { account: "alice" } });
    expect(credentials.resolve({ ...lookup, requesterUserId: "bob" })).toMatchObject({ payload: { account: "shared" } });
    const files = await fs.readdir(path.join(tmpDir, "credentials"));
    for (const file of files) expect(await fs.readFile(path.join(tmpDir, "credentials", file), "utf8")).not.toContain("shared");
    credentials.delete(team);
    expect(credentials.resolve({ ...lookup, requesterUserId: "bob" })).toEqual({ connected: false, reason: "not_connected", connectUrl: "/connect" });
    expect(credentials.get(personal)).toEqual({ account: "alice" });
  });

  it("reports active run details only for the session owner and excludes paused tasks", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir);
    const { SessionRunLifecycle } = await import("../agents/run-lifecycle.js");
    const { adoptTask, updateTask } = await import("../tasks/store.js");
    const { createExtensionContext } = await import("./context.js");
    const ctx = createExtensionContext({} as GatewayConfig);
    expect(await ctx.getActiveRun!("alpha", "live", "alice")).toBeUndefined();
    const clock = vi.spyOn(Date, "now").mockReturnValue(60_000);
    const lifecycle = new SessionRunLifecycle({ agentId: "alpha", sessionId: "live", userId: "alice" });
    lifecycle.beginRun();
    clock.mockRestore();
    try {
      expect(await ctx.getActiveRun!("alpha", "live", "alice")).toEqual({ startedAt: 60_000 });
      await adoptTask("alpha", "live", "Review sales pipeline", "alice");
      await adoptTask("alpha", "live", "Another owner's task", "bob");
      expect(await ctx.getActiveRun!("alpha", "live", "alice")).toEqual({ startedAt: 60_000, taskTitle: "Review sales pipeline" });
      expect(await ctx.getActiveRun!("alpha", "live", "bob")).toBeUndefined();
      expect(await ctx.getActiveRun!("alpha", "live")).toBeUndefined();
      await updateTask("alpha", "live", "alice", { status: "paused" });
      expect(await ctx.getActiveRun!("alpha", "live", "alice")).toEqual({ startedAt: 60_000 });
    } finally {
      lifecycle.finishRun();
    }
    expect(await ctx.getActiveRun!("alpha", "live", "alice")).toBeUndefined();
  });

  it("reports shared run details with an omitted or explicit shared owner", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir);
    const { SessionRunLifecycle } = await import("../agents/run-lifecycle.js");
    const { adoptTask } = await import("../tasks/store.js");
    const { createExtensionContext } = await import("./context.js");
    const ctx = createExtensionContext({} as GatewayConfig);
    const clock = vi.spyOn(Date, "now").mockReturnValue(90_000);
    const lifecycle = new SessionRunLifecycle({ agentId: "alpha", sessionId: "shared" });
    lifecycle.beginRun();
    clock.mockRestore();
    try {
      await adoptTask("alpha", "shared", "Shared investigation");
      expect(await ctx.getActiveRun!("alpha", "shared")).toEqual({ startedAt: 90_000, taskTitle: "Shared investigation" });
      expect(await ctx.getActiveRun!("alpha", "shared", null)).toEqual({ startedAt: 90_000, taskTitle: "Shared investigation" });
      expect(await ctx.getActiveRun!("alpha", "shared", "alice")).toBeUndefined();
    } finally {
      lifecycle.finishRun();
    }
  });

  it("does not create a session when aborting an unknown key or an idle session", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, { agents: [{ id: "alpha" }] });
    const { createExtensionContext } = await import("./context.js");
    const ctx = createExtensionContext({} as GatewayConfig);

    expect(await ctx.abortRun!("alpha", "webhook:alpha:events:unknown")).toBe(false);
    expect(await ctx.getSessionEntry("alpha", "webhook:alpha:events:unknown")).toBeUndefined();
    const idle = await ctx.ensureSession!("alpha", "webhook:alpha:events:idle");
    expect(await ctx.abortRun!("alpha", "webhook:alpha:events:idle")).toBe(false);
    expect((await ctx.getSessionEntry("alpha", "webhook:alpha:events:idle"))?.sessionId).toBe(idle.sessionId);
    expect(await ctx.getActiveRun!("alpha", idle.sessionId)).toBeUndefined();
  });

  it("silently interrupts only the mapped run and waits for streaming to end without pausing its task", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, { agents: [{ id: "alpha" }] });
    const { createExtensionContext } = await import("./context.js");
    const { SessionRunLifecycle } = await import("../agents/run-lifecycle.js");
    const { setSessionHandle } = await import("../agents/sessions.js");
    const { adoptTask, getTask } = await import("../tasks/store.js");
    const ctx = createExtensionContext({} as GatewayConfig);
    const target = await ctx.ensureSession!("alpha", "webhook:alpha:events:conversation");
    const other = await ctx.ensureSession!("alpha", "webhook:alpha:events:other");
    const lifecycle = new SessionRunLifecycle({ agentId: "alpha", sessionId: target.sessionId });
    const unrelated = new SessionRunLifecycle({ agentId: "alpha", sessionId: other.sessionId });
    const controller = lifecycle.beginRun();
    const otherController = unrelated.beginRun();
    const interrupt = vi.fn();
    setSessionHandle("alpha", target.sessionId, { abort: interrupt });
    await adoptTask("alpha", target.sessionId, "Finish external conversation");
    const events: unknown[] = [];
    const unsubscribe = ctx.subscribe("agent.stream", (event) => events.push(event));
    let resolved = false;
    const controllerAborted = new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));

    try {
      const stopping = ctx.abortRun!("alpha", "webhook:alpha:events:conversation").then((result) => {
        resolved = true;
        return result;
      });
      await controllerAborted;
      expect(interrupt).toHaveBeenCalledOnce();
      expect(resolved).toBe(false);
      expect(await ctx.getActiveRun!("alpha", target.sessionId)).toMatchObject({ taskTitle: "Finish external conversation" });
      expect(otherController.signal.aborted).toBe(false);
      lifecycle.finishRun();
      expect(await stopping).toBe(true);
      expect(await ctx.getActiveRun!("alpha", target.sessionId)).toBeUndefined();
      expect(await ctx.getActiveRun!("alpha", other.sessionId)).toBeDefined();
      expect(await getTask("alpha", target.sessionId)).toMatchObject({ status: "active", title: "Finish external conversation" });
      expect(events).toEqual([]);
      expect(await ctx.abortRun!("alpha", "webhook:alpha:events:conversation")).toBe(false);
    } finally {
      unsubscribe();
      lifecycle.finishRun();
      unrelated.finishRun();
    }
  });

  it("stops an owner-scoped run through its controller when the SDK cannot interrupt", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, { agents: [{ id: "alpha" }] });
    const registry = await import("../sdk/registry.js");
    const { piAdapter } = await import("../sdk/pi/adapter.js");
    vi.spyOn(registry, "getSdkAdapter").mockReturnValue({
      ...piAdapter,
      capabilities: { ...piAdapter.capabilities, interrupt: false },
    });
    const { createExtensionContext } = await import("./context.js");
    const { SessionRunLifecycle } = await import("../agents/run-lifecycle.js");
    const { setSessionHandle } = await import("../agents/sessions.js");
    const ctx = createExtensionContext({} as GatewayConfig);
    const alice = await ctx.ensureSession!("alpha", "conversation", "alice");
    const bob = await ctx.ensureSession!("alpha", "conversation", "bob");
    const lifecycle = new SessionRunLifecycle({ agentId: "alpha", sessionId: alice.sessionId, userId: "alice" });
    const unrelated = new SessionRunLifecycle({ agentId: "alpha", sessionId: bob.sessionId, userId: "bob" });
    const controller = lifecycle.beginRun();
    const otherController = unrelated.beginRun();
    const interrupt = vi.fn();
    setSessionHandle("alpha", alice.sessionId, { abort: interrupt });
    controller.signal.addEventListener("abort", () => lifecycle.finishRun(), { once: true });

    try {
      expect(await ctx.abortRun!("alpha", "conversation")).toBe(false);
      expect(await ctx.abortRun!("alpha", "conversation", null)).toBe(false);
      expect(controller.signal.aborted).toBe(false);
      expect(await ctx.abortRun!("alpha", "conversation", "alice")).toBe(true);
      expect(controller.signal.aborted).toBe(true);
      expect(interrupt).not.toHaveBeenCalled();
      expect(otherController.signal.aborted).toBe(false);
      expect(await ctx.getActiveRun!("alpha", bob.sessionId, "bob")).toBeDefined();
      expect(await ctx.getSessionEntry("alpha", "conversation")).toBeUndefined();
    } finally {
      lifecycle.finishRun();
      unrelated.finishRun();
    }
  });

  it("releases streaming after the bounded abort wait when the run does not finish", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, { agents: [{ id: "alpha" }] });
    const { createExtensionContext } = await import("./context.js");
    const { SessionRunLifecycle } = await import("../agents/run-lifecycle.js");
    const ctx = createExtensionContext({} as GatewayConfig);
    const target = await ctx.ensureSession!("alpha", "webhook:alpha:events:stuck");
    const lifecycle = new SessionRunLifecycle({ agentId: "alpha", sessionId: target.sessionId });
    const controller = lifecycle.beginRun();
    let resolved = false;
    vi.useFakeTimers();
    try {
      const stopping = ctx.abortRun!("alpha", "webhook:alpha:events:stuck").then((result) => {
        resolved = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(1999);
      expect(controller.signal.aborted).toBe(true);
      expect(resolved).toBe(false);
      expect(await ctx.getActiveRun!("alpha", target.sessionId)).toBeDefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(await stopping).toBe(true);
      expect(await ctx.getActiveRun!("alpha", target.sessionId)).toBeUndefined();
      expect(await ctx.abortRun!("alpha", "webhook:alpha:events:stuck")).toBe(false);
    } finally {
      vi.useRealTimers();
      lifecycle.finishRun();
    }
  });

  it("reads canonical full history from the explicit owner or shared store", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir);
    const messages: FullHistoryMessage[] = [
      { role: "user", content: [{ type: "text", text: "Prompt" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "thinking", thinking: "Reason" }, { type: "toolCall", id: "call", name: "read", arguments: { path: "notes" } }], timestamp: 2, meta: { stopReason: "toolUse" } },
      { role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "Result" }], timestamp: 3, isError: true },
    ];
    for (const [dir, history] of [
      [path.join(tmpDir, "sessions/users/alice/history"), messages],
      [path.join(tmpDir, "history"), [messages[0]!]],
    ] as const) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "alpha-session.jsonl"), history.map((message) =>
        JSON.stringify({ type: "history", agentId: "alpha", sessionId: "session", ...message })).join("\n"));
    }
    const { createExtensionContext } = await import("./context.js");
    const ctx = createExtensionContext({} as GatewayConfig);
    expect((await ctx.getFullSessionHistory!("alpha", "session", "alice")).messages).toEqual(messages);
    expect((await ctx.getFullSessionHistory!("alpha", "session", null)).messages).toEqual([messages[0]]);
    expect((await ctx.getFullSessionHistory!("alpha", "session", "bob")).messages).toEqual([]);
  });

  it("snapshots pending tool turns and current output only for the recorded storage owner", async () => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir);
    const { SessionRunLifecycle } = await import("../agents/run-lifecycle.js");
    const { createExtensionContext } = await import("./context.js");
    const lifecycle = new SessionRunLifecycle({ agentId: "alpha", sessionId: "live", userId: "alice" });
    lifecycle.beginRun();
    await lifecycle.beginUserTurn("Prompt", 100);
    lifecycle.acceptHistoryEvent({ type: "assistant_thinking", text: "Reason", timestamp: 101 });
    lifecycle.acceptHistoryEvent({ type: "tool_call", id: "call", name: "read", args: { path: "notes" }, timestamp: 102 });
    lifecycle.acceptHistoryEvent({ type: "tool_result", id: "call", name: "read", content: "Buffered result", isError: true, details: { diff: "diff" }, timestamp: 103 });
    const ctx = createExtensionContext({} as GatewayConfig);
    const first = await ctx.getFullSessionHistory!("alpha", "live", "alice");
    expect(first.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Prompt" }], timestamp: 100 }]);
    expect(first.liveTurn).toMatchObject({ prompt: "Prompt", messages: [
      { role: "user" },
      { role: "assistant", content: [{ type: "thinking", thinking: "Reason" }, { type: "toolCall", id: "call", arguments: { path: "notes" } }] },
      { role: "toolResult", toolCallId: "call", isError: true, details: { diff: "diff" }, content: [{ type: "text", text: "Buffered result" }] },
    ] });
    lifecycle.acceptHistoryEvent({ type: "turn_end", timestamp: 104 });
    lifecycle.acceptHistoryEvent({ type: "assistant_text", text: "Output", timestamp: 105 });
    const second = await ctx.getFullSessionHistory!("alpha", "live", "alice");
    expect(second.liveTurn?.prompt).toBe("Prompt");
    expect(second.liveTurn?.messages).toHaveLength(4);
    expect(first.liveTurn?.messages).toHaveLength(3);
    expect((await ctx.getFullSessionHistory!("alpha", "live", "bob")).liveTurn).toBeUndefined();
    expect((await ctx.getFullSessionHistory!("alpha", "live", null)).liveTurn).toBeUndefined();
    await lifecycle.flushTurns();
    lifecycle.finishRun();
    const finished = await ctx.getFullSessionHistory!("alpha", "live", "alice");
    expect(finished.liveTurn).toBeUndefined();
    expect(finished.messages).toEqual(second.liveTurn?.messages);
  });

  it("rejects tampered media metadata paths outside the media directory", async () => {
    const outsidePath = path.join(tmpDir, "outside.txt");
    await fs.writeFile(outsidePath, "secret", "utf8");

    const { registerMediaFile } = await import("../media/metadata.js");
    const metadata = await registerMediaFile({
      direction: "inbound",
      filename: "outside.txt",
      storedFilename: "../outside.txt",
      path: outsidePath,
      mimeType: "text/plain",
      size: 6,
    });

    const { createExtensionContext } = await import("./context.js");
    const ctx = createExtensionContext({
      version: 2,
      agents: [],
    } as unknown as GatewayConfig);

    await expect(ctx.readMediaFile?.(metadata.fileId)).rejects.toThrow(
      "Media file not found"
    );
  });

  it("rejects media metadata path traversal even with a valid stored filename", async () => {
    const { getMediaInboundDir, registerMediaFile } = await import(
      "../media/metadata.js"
    );
    const inboundDir = getMediaInboundDir();
    await fs.mkdir(inboundDir, { recursive: true });

    const storedFilename = `${randomUUID()}.txt`;
    const storedPath = path.join(inboundDir, storedFilename);
    const outsidePath = path.join(tmpDir, "outside.txt");
    await fs.writeFile(storedPath, "safe", "utf8");
    await fs.writeFile(outsidePath, "secret", "utf8");

    const metadata = await registerMediaFile({
      direction: "inbound",
      filename: "safe.txt",
      storedFilename,
      path: outsidePath,
      mimeType: "text/plain",
      size: 4,
    });

    const { createExtensionContext } = await import("./context.js");
    const ctx = createExtensionContext({
      version: 2,
      agents: [],
    } as unknown as GatewayConfig);

    await expect(ctx.readMediaFile?.(metadata.fileId)).rejects.toThrow(
      "Media file not found"
    );
  });

  it("rejects media files whose stored filename symlink escapes the media directory", async () => {
    const { getMediaInboundDir, registerMediaFile } = await import(
      "../media/metadata.js"
    );
    const inboundDir = getMediaInboundDir();
    await fs.mkdir(inboundDir, { recursive: true });

    const outsidePath = path.join(tmpDir, "outside.txt");
    const storedFilename = `${randomUUID()}.txt`;
    const symlinkPath = path.join(inboundDir, storedFilename);
    await fs.writeFile(outsidePath, "secret", "utf8");
    await fs.symlink(outsidePath, symlinkPath);

    const metadata = await registerMediaFile({
      direction: "inbound",
      filename: "safe.txt",
      storedFilename,
      path: symlinkPath,
      mimeType: "text/plain",
      size: 6,
    });

    const { createExtensionContext } = await import("./context.js");
    const ctx = createExtensionContext({
      version: 2,
      agents: [],
    } as unknown as GatewayConfig);

    await expect(ctx.readMediaFile?.(metadata.fileId)).rejects.toThrow(
      "Media file not found"
    );
  });

  it("rejects stored media filenames containing a null byte", async () => {
    const { registerMediaFile } = await import("../media/metadata.js");
    const metadata = await registerMediaFile({
      direction: "inbound",
      filename: "passwd",
      storedFilename: "foo\0../etc/passwd",
      path: path.join(tmpDir, "media", "inbound", "foo\0../etc/passwd"),
      mimeType: "text/plain",
      size: 0,
    });

    const { createExtensionContext } = await import("./context.js");
    const ctx = createExtensionContext({
      version: 2,
      agents: [],
    } as unknown as GatewayConfig);

    await expect(ctx.readMediaFile?.(metadata.fileId)).rejects.toThrow(
      "Media file not found"
    );
  });
});

describe("createExtensionContext delivery sink registry", () => {
  async function context() {
    const { createExtensionContext } = await import("./context.js");
    return createExtensionContext({
      version: 2,
      agents: [],
    } as unknown as GatewayConfig);
  }

  it("registers, looks up, and unregisters a sink", async () => {
    const ctx = await context();
    const sink = vi.fn(async () => undefined);

    const unregister = ctx.registerDeliverySink("slack", sink);
    expect(ctx.getDeliverySink("slack")).toBe(sink);

    unregister();
    expect(ctx.getDeliverySink("slack")).toBeUndefined();
  });

  it("replaces a duplicate id with a warning and keeps the replacement after the old unregister", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ctx = await context();
    const first = vi.fn(async () => undefined);
    const second = vi.fn(async () => undefined);

    const unregisterFirst = ctx.registerDeliverySink("slack", first);
    ctx.registerDeliverySink("slack", second);
    expect(warn).toHaveBeenCalledWith(
      'Delivery sink "slack" already registered; replacing it'
    );
    expect(ctx.getDeliverySink("slack")).toBe(second);

    unregisterFirst();
    expect(ctx.getDeliverySink("slack")).toBe(second);
    warn.mockRestore();
  });

  it("keeps a replacement owner notifier when the prior registration stops", async () => {
    const ctx = await context();
    const first = async () => "unavailable" as const;
    const second = async () => "sent" as const;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unregisterFirst = ctx.registerUserNotifier("slack", first);
    const unregisterSecond = ctx.registerUserNotifier("slack", second);
    unregisterFirst();
    expect(ctx.getUserNotifiers().get("slack")).toBe(second);
    expect(warn).toHaveBeenCalledWith('User notifier "slack" already registered; replacing it');
    unregisterSecond();
    expect(ctx.getUserNotifiers().size).toBe(0);
  });
});

describe("createExtensionContext delivery offers", () => {
  let tmpDir: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-offers-"));
    previousHome = process.env.YOPLAI_HOME;
    process.env.YOPLAI_HOME = tmpDir;
    vi.resetModules();
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, { agents: [{ id: "delivery-agent" }] });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (previousHome === undefined) delete process.env.YOPLAI_HOME;
    else process.env.YOPLAI_HOME = previousHome;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function context() {
    const { createExtensionContext } = await import("./context.js");
    const { loadConfig } = await import("../config/index.js");
    const config = loadConfig();
    return { ctx: createExtensionContext(config), agent: config.agents[0]! };
  }

  it("returns requester-specific offers and omits sinks without an offer", async () => {
    const { ctx, agent } = await context();
    ctx.registerDeliverySink("unadvertised", async () => {});
    ctx.registerDeliverySink("slack", async () => {}, async ({ agent, userId }) => ({
      label: agent.id === "delivery-agent" ? "Slack" : "Other",
      dm: userId === "user-fixture" ? { user: "U_FIXTURE" } : undefined,
      channel: true,
    }));

    expect(await ctx.getDeliveryOffers!(agent, { userId: "user-fixture" })).toEqual([
      { target: "slack", label: "Slack", dm: { user: "U_FIXTURE" }, channel: true },
    ]);
  });

  it("keeps usable offers when another provider throws or returns nothing", async () => {
    const { ctx, agent } = await context();
    ctx.registerDeliverySink("broken", async () => {}, async () => { throw new Error("Unavailable"); });
    ctx.registerDeliverySink("unreachable", async () => {}, async () => undefined);
    ctx.registerDeliverySink("telegram", async () => {}, async () => ({ label: "Telegram", channel: true }));

    expect(await ctx.getDeliveryOffers!(agent, {})).toEqual([
      { target: "telegram", label: "Telegram", channel: true },
    ]);
  });

  it("returns usable offers even when another provider never settles", async () => {
    const { ctx, agent } = await context();
    ctx.registerDeliverySink("hung", async () => {}, () => new Promise(() => {}));
    ctx.registerDeliverySink("telegram", async () => {}, async () => ({ label: "Telegram", channel: true }));

    expect(await ctx.getDeliveryOffers!(agent, {})).toEqual([
      { target: "telegram", label: "Telegram", channel: true },
    ]);
  }, 1000);

  it.each(["agent", "gateway"])("omits extensions explicitly disabled for the %s", async (scope) => {
    const { writeTestV3Config } = await import("../test-utils/v3-config.js");
    await writeTestV3Config(tmpDir, {
      agents: [{ id: "delivery-agent", extraYaml: scope === "agent" ? "extensions:\n  slack:\n    enabled: false" : undefined }],
      extensions: scope === "gateway" ? { slack: { enabled: false, token: "fixture-token", appToken: "fixture-app" } } : undefined,
    });
    const { ctx, agent } = await context();
    ctx.registerDeliverySink("slack", async () => {}, async () => ({ label: "Slack", channel: true }));

    expect(await ctx.getDeliveryOffers!(agent, {})).toEqual([]);
  });

  it("keeps a replacement offer after old unregister and removes it with its own unregister", async () => {
    const { ctx, agent } = await context();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sink = async () => {};
    const unregisterOld = ctx.registerDeliverySink("slack", sink, async () => ({ label: "Old", channel: true }));
    const unregisterCurrent = ctx.registerDeliverySink("slack", sink, async () => ({ label: "Slack", dm: { user: "U_NEW" } }));
    unregisterOld();
    expect(await ctx.getDeliveryOffers!(agent, {})).toEqual([
      { target: "slack", label: "Slack", dm: { user: "U_NEW" } },
    ]);
    expect(ctx.getDeliverySink("slack")).toBe(sink);
    unregisterCurrent();
    expect(await ctx.getDeliveryOffers!(agent, {})).toEqual([]);
    expect(ctx.getDeliverySink("slack")).toBeUndefined();
  });
});

describe("updateAgentExtensionConfig host API", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("./agent-config-writer.js");
    vi.doUnmock("./reload.js");
    vi.doUnmock("../config/index.js");
  });

  async function load() {
    const writer = vi.fn(async () => ({}));
    const reload = vi.fn(async () => ({}));
    vi.resetModules();
    vi.doMock("./agent-config-writer.js", () => ({ updateAgentExtensionConfig: writer }));
    vi.doMock("./reload.js", () => ({ reloadAfterExtensionWrite: reload }));
    vi.doMock("../config/index.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../config/index.js")>()),
      getAgent: (id: string) =>
        id === "bot" ? { id: "bot", workspace: "/ws/bot" } : undefined,
      resolveWorkspaceDir: (dir: string) => `/resolved${dir}`,
    }));
    const mod = await import("./context.js");
    return { mod, writer, reload };
  }

  it("writes the agent config, then reloads", async () => {
    const { mod, writer, reload } = await load();
    const ctx = mod.createExtensionContext({} as GatewayConfig);
    const patch = { secrets: { token: "t" } };
    await ctx.updateAgentExtensionConfig!("bot", "mattermost", patch);
    expect(writer).toHaveBeenCalledWith("/resolved/ws/bot", "mattermost", patch);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(writer.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0]);
  });

  it("rejects an unknown agent without writing", async () => {
    const { mod, writer, reload } = await load();
    const ctx = mod.createExtensionContext({} as GatewayConfig);
    await expect(ctx.updateAgentExtensionConfig!("ghost", "mattermost", {})).rejects.toThrow(/Unknown agent/);
    expect(writer).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("lets a bound extension write only its own config", async () => {
    const { mod, writer } = await load();
    const ctx = mod.bindExtensionContext(mod.createExtensionContext({} as GatewayConfig), { id: "mattermost" });
    await expect(ctx.updateAgentExtensionConfig!("bot", "slack", {})).rejects.toThrow(/only write its own/);
    expect(writer).not.toHaveBeenCalled();
    await ctx.updateAgentExtensionConfig!("bot", "mattermost", { enabled: true });
    expect(writer).toHaveBeenCalledTimes(1);
  });
});

describe("updateAgentEnv host API", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("./agent-config-writer.js");
    vi.doUnmock("../config/index.js");
  });

  async function load() {
    const writer = vi.fn(async () => undefined);
    vi.resetModules();
    vi.doMock("./agent-config-writer.js", () => ({ updateAgentEnv: writer }));
    vi.doMock("../config/index.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../config/index.js")>()),
      getAgent: (id: string) =>
        id === "bot" ? { id: "bot", workspace: "/ws/bot" } : undefined,
      resolveWorkspaceDir: (dir: string) => `/resolved${dir}`,
    }));
    const mod = await import("./context.js");
    return { mod, writer };
  }

  it("writes the resolved agent workspace .env", async () => {
    const { mod, writer } = await load();
    const ctx = mod.createExtensionContext({} as GatewayConfig);
    await ctx.updateAgentEnv!("bot", { set: { A: "1" } });
    expect(writer).toHaveBeenCalledWith("/resolved/ws/bot", { set: { A: "1" } });
    await expect(ctx.updateAgentEnv!("ghost", {})).rejects.toThrow(/Unknown agent/);
  });

  it("lets a bound extension touch only names under its own prefix", async () => {
    const { mod, writer } = await load();
    const ctx = mod.bindExtensionContext(mod.createExtensionContext({} as GatewayConfig), { id: "mcp" });
    await expect(ctx.updateAgentEnv!("bot", { set: { OPENAI_API_KEY: "x" } })).rejects.toThrow(/MCP_/);
    await expect(ctx.updateAgentEnv!("bot", { remove: ["PATH"] })).rejects.toThrow(/MCP_/);
    expect(writer).not.toHaveBeenCalled();
    await ctx.updateAgentEnv!("bot", { set: { MCP_SLACK_CLIENT_SECRET: "x" }, remove: ["MCP_OLD_CLIENT_SECRET"] });
    expect(writer).toHaveBeenCalledTimes(1);
  });
});
