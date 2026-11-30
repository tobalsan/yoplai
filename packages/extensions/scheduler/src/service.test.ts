import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentConfig,
  DeliverySink,
  ExtensionContext,
  FullHistoryMessage,
  GatewayConfig,
  SchedulePayload,
  UserNotifier,
} from "@yoplai/shared";
import { AgentSandboxConfigSchema, DEVICE_OFFLINE_CALL_TEXT } from "@yoplai/shared";
import { DELIVERY_TIMEOUT_MS, MAX_DELIVERY_CHARS } from "./deliver.js";
import { PerAgentScheduleStore } from "./store.js";
import * as scriptRunner from "./script.js";
import {
  ScheduleAlreadyRunningError,
  SchedulerService,
  clearSchedulerContext,
  setSchedulerContext,
} from "./service.js";

// Each directly constructed scheduler owns timers that must stop before context teardown.
const schedulers: SchedulerService[] = [];

function createScheduler(): SchedulerService {
  const scheduler = new SchedulerService();
  schedulers.push(scheduler);
  return scheduler;
}

async function stopTestSchedulers() {
  for (const scheduler of schedulers.splice(0)) await scheduler.stop();
}

describe("SchedulerService run ledger", () => {
  let tmpDir: string;
  let scheduler: SchedulerService;

  afterEach(async () => {
    await stopTestSchedulers();
    clearSchedulerContext();
    vi.restoreAllMocks();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function setup(enabled = true, runAgent: ReturnType<typeof vi.fn> = vi.fn(async () => ({
    payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "resolved-session" },
  }))) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-scheduler-ledger-"));
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    const config: GatewayConfig = {
      version: 3, agents: [alpha], enableCronMonitoring: enabled,
      extensions: { scheduler: { enabled: true } },
      sessions: { idleMinutes: 360 },
    };
    setSchedulerContext(context(config, runAgent));
    scheduler = createScheduler();
    return { config, alpha, runAgent };
  }

  async function add(payload = jobPayload({ message: "Digest" }), ownerUserId?: string) {
    return scheduler.add("alpha", {
      name: "Digest", schedule: { cron: "0 8 * * *", tz: "UTC" }, payload,
    }, ownerUserId);
  }

  it("creates no ledger directory while monitoring is disabled", async () => {
    const { alpha } = await setup(false);
    const job = await add();
    const result = await scheduler.runNow("alpha", job.id);
    expect(result.status).toBe("ok");
    expect(result.outputPath).toBeDefined();
    expect(await scheduler.listRuns("alpha", job.id)).toEqual([]);
    await expect(fs.stat(path.join(alpha.workspace, "cron/runs"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses the common local dashboard owner for single-user jobs without selecting personal credentials", async () => {
    const { runAgent } = await setup(false);
    const job = await add();
    expect((await scheduler.runNow("alpha", job.id)).status).toBe("ok");
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({
      actorKind: "local", actorUserId: "local", userId: undefined,
    }));
  });

  it("submits unpinned team ticks in multi-user mode and keeps pinned jobs on the legacy path", async () => {
    const { config, runAgent } = await setup(false);
    config.extensions = {
      ...config.extensions,
      multiUser: { enabled: true, emailAndPassword: { enabled: true }, sessionSecret: "test-session-secret" },
    };
    const ctx = context(config, runAgent);
    const submit = vi.fn<NonNullable<ExtensionContext["runJobTick"]>>().mockResolvedValue({
      status: "done", result: { payloads: [{ text: "Counted" }], meta: { durationMs: 0, sessionId: "durable-tick" } },
    });
    ctx.runJobTick = submit;
    setSchedulerContext(ctx);
    const job = await add();
    const pinned = await add(jobPayload({ message: "Pinned run", sessionId: "existing-session" }));

    expect((await scheduler.runNow("alpha", job.id)).status).toBe("ok");
    expect((await scheduler.runNow("alpha", pinned.id)).status).toBe("ok");
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      team: true, jobId: job.id, jobName: "Digest", agentId: "alpha", prompt: "Digest", tickTime: expect.any(Number),
    }));
    expect(submit.mock.calls[0]?.[0].owner).toBeUndefined();
    expect(runAgent).toHaveBeenCalledOnce();
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "existing-session" }));

    ctx.isAgentActive = () => false;
    expect(await scheduler.runNow("alpha", job.id)).toMatchObject({ status: "skipped", error: "Agent not active" });
    expect(submit).toHaveBeenCalledOnce();
    expect(runAgent).toHaveBeenCalledOnce();
  });

  it("passes requiresDevice from the job to the agent run, and omits it for a job with no flag", async () => {
    const { config, runAgent } = await setup(false);
    const ctx = withDevice(config, runAgent, { online: true });
    const submit = vi.fn<NonNullable<ExtensionContext["runJobTick"]>>().mockResolvedValue({ status: "not_durable" });
    ctx.runJobTick = submit;
    const withFlag = await scheduler.add("alpha", {
      name: "Notes", schedule: { cron: "0 8 * * *", tz: "UTC" }, payload: jobPayload({ message: "Read" }), requiresDevice: true,
    });
    await scheduler.runNow("alpha", withFlag.id);
    expect(runAgent).toHaveBeenLastCalledWith(expect.objectContaining({ source: "scheduler", requiresDevice: true }));
    expect(submit).not.toHaveBeenCalled();
    const plain = await add();
    await scheduler.runNow("alpha", plain.id);
    expect(runAgent.mock.calls.at(-1)?.[0].requiresDevice).toBeUndefined();
  });

  function withDevice(config: GatewayConfig, runAgent: ReturnType<typeof vi.fn>, state: { online: boolean }) {
    const ctx = context(config, runAgent);
    ctx.isDeviceOnline = () => state.online;
    setSchedulerContext(ctx);
    return ctx;
  }

  function jobState(jobs: Awaited<ReturnType<SchedulerService["list"]>>) {
    return (jobs[0] as { state?: { lastStatus?: string; lastErrorCode?: string } }).state;
  }

  async function addDeviceJob(overrides: Partial<Parameters<SchedulerService["add"]>[1]> = {}) {
    return scheduler.add("alpha", {
      name: "Notes", schedule: { cron: "0 8 * * *", tz: "UTC" }, payload: jobPayload({ message: "Read my notes" }), requiresDevice: true, ...overrides,
    });
  }

  it("stops a job that needs the device before the script and the model when the device is offline", async () => {
    const { config, runAgent } = await setup();
    withDevice(config, runAgent, { online: false });
    const runScript = vi.spyOn(scriptRunner, "runScript");
    const job = await addDeviceJob({ payload: jobPayload({ message: "Read my notes", script: "check.sh" }) });
    const result = await scheduler.runNow("alpha", job.id);
    expect(result).toMatchObject({
      status: "error", errorCode: "device_offline",
      error: "This job needs the device of the user, and the device is not connected. The job did not run.",
    });
    expect(runAgent).not.toHaveBeenCalled();
    expect(runScript).not.toHaveBeenCalled();
    expect(await scheduler.listRuns("alpha", job.id)).toEqual([
      expect.objectContaining({ status: "error", errorCode: "device_offline", error: result.error }),
    ]);
    expect(jobState(await scheduler.list("alpha"))).toMatchObject({ lastStatus: "error", lastErrorCode: "device_offline" });
  });

  it("runs a job that needs the device when the device is online, and clears the code after a success", async () => {
    const { config, runAgent } = await setup();
    const state = { online: false };
    withDevice(config, runAgent, state);
    const job = await addDeviceJob();
    expect((await scheduler.runNow("alpha", job.id)).errorCode).toBe("device_offline");
    state.online = true;
    const result = await scheduler.runNow("alpha", job.id);
    expect(result.status).toBe("ok");
    expect(result.errorCode).toBeUndefined();
    expect(runAgent).toHaveBeenCalledOnce();
    expect(jobState(await scheduler.list("alpha"))?.lastErrorCode).toBeUndefined();
    const runs = await scheduler.listRuns("alpha", job.id);
    expect(runs.find((run) => run.status === "ok")?.errorCode).toBeUndefined();
  });

  it("does not look for the device when the job has no requiresDevice flag", async () => {
    const { config, runAgent } = await setup();
    withDevice(config, runAgent, { online: false });
    const job = await add();
    expect((await scheduler.runNow("alpha", job.id)).status).toBe("ok");
  });

  it("stops the run with the code device_offline when the device drops during the run", async () => {
    let runSignal: AbortSignal | undefined;
    const runAgent = vi.fn((params: { signal: AbortSignal; onEvent: (event: unknown) => void }) => new Promise((_resolve, reject) => {
      runSignal = params.signal;
      params.signal.addEventListener("abort", () => reject(new Error("aborted")));
      params.onEvent({
        type: "tool_result", id: "t1", name: "device_bash", isError: true, timestamp: 1,
        content: `${DEVICE_OFFLINE_CALL_TEXT} The link dropped during the call, so the call may have run.`,
      });
    }));
    const { config } = await setup(true, runAgent);
    withDevice(config, runAgent, { online: true });
    const job = await addDeviceJob();
    const result = await scheduler.runNow("alpha", job.id);
    expect(runSignal?.aborted).toBe(true);
    expect(result).toMatchObject({ status: "error", errorCode: "device_offline", error: expect.stringContaining("went offline during the job") });
    expect(await scheduler.listRuns("alpha", job.id)).toEqual([
      expect.objectContaining({ status: "error", errorCode: "device_offline" }),
    ]);
  });

  it("checks the device again after the script, and does not start the model when the device dropped", async () => {
    const { config, runAgent } = await setup();
    const state = { online: true };
    withDevice(config, runAgent, state);
    vi.spyOn(scriptRunner, "runScript").mockImplementation(async () => {
      state.online = false;
      return { stdout: '{"wakeAgent":true}', stderr: "", finalStdoutLine: '{"wakeAgent":true}' };
    });
    const job = await addDeviceJob({ payload: jobPayload({ message: "Read my notes", script: "check.sh" }) });
    const result = await scheduler.runNow("alpha", job.id);
    expect(runAgent).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "error", errorCode: "device_offline" });
  });

  const deviceDropEvent = {
    type: "tool_result", id: "t1", name: "device_bash", isError: true, timestamp: 1, content: DEVICE_OFFLINE_CALL_TEXT,
  };
  const credentialEvent = {
    type: "tool_result", id: "t0", name: "google_calendar", isError: false, timestamp: 0,
    content: '{"error":"oauth_connection_required","provider":"google"}',
  };

  it.each(["resolves", "rejects"])("keeps the credential refusal over the device code when the run %s", async (outcome) => {
    const runAgent = vi.fn((params: { onEvent: (event: unknown) => void }) => {
      params.onEvent(credentialEvent);
      params.onEvent(deviceDropEvent);
      return outcome === "rejects"
        ? Promise.reject(new Error("aborted"))
        : Promise.resolve({ payloads: [{ text: "x" }], meta: { durationMs: 1, sessionId: "s" } });
    });
    const { config } = await setup(true, runAgent);
    withDevice(config, runAgent, { online: true });
    const job = await addDeviceJob();
    const result = await scheduler.runNow("alpha", job.id);
    expect(result.status).toBe("error");
    expect(result.errorCode).toBeUndefined();
    expect(result.error).toContain("Reconnect google");
  });

  it("refuses requiresDevice on a team job of a multi-user gateway, at create and at update", async () => {
    const { config } = await setup();
    config.extensions = { ...config.extensions, multiUser: { enabled: true } } as GatewayConfig["extensions"];
    await expect(addDeviceJob({ credentialMode: "team" })).rejects.toThrow("needs credentialMode owner");
    const owned = await addDeviceJob({ credentialMode: "owner" }).catch(() => undefined);
    expect(owned).toBeUndefined();
    const plain = await scheduler.add("alpha", {
      name: "Team", schedule: { cron: "0 8 * * *", tz: "UTC" }, payload: jobPayload({ message: "Read" }), credentialMode: "team",
    });
    await expect(scheduler.update("alpha", plain.id, { requiresDevice: true })).rejects.toThrow("needs credentialMode owner");
    const mine = await scheduler.add("alpha", {
      name: "Mine", schedule: { cron: "0 8 * * *", tz: "UTC" }, payload: jobPayload({ message: "Read" }), credentialMode: "owner", requiresDevice: true,
    }, "alice");
    expect(mine.requiresDevice).toBe(true);
  });

  it("persists running state before invoking the agent and finishes the same record after monitoring turns off", async () => {
    let finish!: (value: { payloads: { text: string }[]; meta: { durationMs: number; sessionId: string } }) => void;
    const runAgent = vi.fn(() => new Promise<{ payloads: { text: string }[]; meta: { durationMs: number; sessionId: string } }>((resolve) => { finish = resolve; }));
    const { config, alpha } = await setup(true, runAgent);
    const job = await add(undefined, "alice");
    const execution = scheduler.runNow("alpha", job.id);
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalledOnce());
    const [running] = await scheduler.listRuns("alpha", job.id);
    expect(running).toMatchObject({ status: "running", prompt: "Digest", runKind: "woke_agent", storageOwnerId: "alice", sessionId: expect.any(String) });
    config.enableCronMonitoring = false;
    finish({ payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "final-session" } });
    const result = await execution;
    expect(await scheduler.listRuns("alpha", job.id)).toEqual([
      expect.objectContaining({ id: running!.id, status: "ok", sessionId: "final-session", finishedAt: expect.any(String), outputPath: result.outputPath }),
    ]);
    expect(await fs.readdir(path.join(alpha.workspace, "cron/runs", job.id))).toEqual([`${running!.id}.json`]);
  });

  it("retains concurrent jobs and records team runs without an owner", async () => {
    await setup();
    const first = await add();
    const second = await add();
    await Promise.all([scheduler.runNow("alpha", first.id), scheduler.runNow("alpha", second.id)]);
    for (const job of [first, second]) {
      expect(await scheduler.listRuns("alpha", job.id)).toEqual([
        expect.objectContaining({ jobId: job.id, status: "ok", storageOwnerId: null }),
      ]);
    }
  });

  it("slices sequential pinned runs using recorded prompts and session identity after job edits", async () => {
    const { config, alpha } = await setup();
    const job = await add(jobPayload({ message: "Digest", sessionId: "pinned" }));
    await scheduler.runNow("alpha", job.id);
    const [recorded] = await scheduler.listRuns("alpha", job.id);
    expect(recorded).toMatchObject({ pinnedSession: true });
    const startedAt = Date.parse(recorded!.startedAt);
    const user = (text: string, timestamp: number): FullHistoryMessage => ({ role: "user", content: [{ type: "text", text }], timestamp });
    const assistant = (text: string, timestamp: number): FullHistoryMessage => ({ role: "assistant", content: [{ type: "text", text }], timestamp });
    const messages = [user("Earlier", startedAt - 10), assistant("Earlier answer", startedAt - 9),
      user("Digest", startedAt + 1), assistant("First answer", startedAt + 2),
      user("Digest", startedAt + 10), assistant("Second answer", startedAt + 11),
      user("Manual", startedAt + 20), assistant("Manual answer", startedAt + 21)];
    const ctx = context(config);
    ctx.getFullSessionHistory = vi.fn(async () => ({ messages }));
    setSchedulerContext(ctx);
    const store = new PerAgentScheduleStore([alpha], (candidate) => candidate.workspace);
    await store.saveRun({ ...recorded!, id: "second", startedAt: new Date(startedAt + 9).toISOString() });
    await scheduler.update("alpha", job.id, { payload: jobPayload({ message: "Edited", sessionId: "other" }) });
    expect((await scheduler.getRunTrace("alpha", job.id, recorded!.id))?.messages).toEqual(messages.slice(2, 4));
    expect((await scheduler.getRunTrace("alpha", job.id, "second"))?.messages).toEqual(messages.slice(4, 6));
    expect(ctx.getFullSessionHistory).toHaveBeenLastCalledWith("alpha", "resolved-session", null);
    await store.saveRun({ ...recorded!, id: "missing", prompt: "Not present" });
    expect((await scheduler.getRunTrace("alpha", job.id, "missing"))?.messages).toEqual([]);
    await store.saveRun({ ...recorded!, id: "legacy", pinnedSession: undefined });
    expect((await scheduler.getRunTrace("alpha", job.id, "legacy"))?.messages).toEqual(messages.slice(2, 4));
    await store.saveRun({ ...recorded!, id: "legacy-own", pinnedSession: undefined,
      sessionId: `scheduler:${job.id}:0199e6d0-0000-7000-8000-000000000000` });
    expect((await scheduler.getRunTrace("alpha", job.id, "legacy-own"))?.messages).toEqual(messages);
    vi.mocked(ctx.getFullSessionHistory).mockClear();
    await store.saveRun({ ...recorded!, id: "no-session", sessionId: undefined, runKind: "script_only" });
    expect((await scheduler.getRunTrace("alpha", job.id, "no-session"))?.messages).toEqual([]);
    expect(ctx.getFullSessionHistory).not.toHaveBeenCalled();
  });

  it("merges buffered thinking, calls, results and output only for the running pinned prompt", async () => {
    const { config, alpha } = await setup();
    const job = await add(jobPayload({ message: "Digest", sessionId: "pinned" }), "alice");
    await scheduler.runNow("alpha", job.id);
    const [recorded] = await scheduler.listRuns("alpha", job.id);
    const timestamp = Date.parse(recorded!.startedAt) + 1;
    const user: FullHistoryMessage = { role: "user", content: [{ type: "text", text: "Digest" }], timestamp };
    const assistant: FullHistoryMessage = { role: "assistant", content: [
      { type: "thinking", thinking: "Reason" }, { type: "toolCall", id: "tc", name: "read", arguments: { path: "notes" } },
    ], timestamp: timestamp + 1 };
    const result: FullHistoryMessage = { role: "toolResult", toolCallId: "tc", toolName: "read", content: [{ type: "text", text: "Result" }], isError: false, timestamp: timestamp + 2 };
    const output: FullHistoryMessage = { role: "assistant", content: [{ type: "text", text: "Output" }], timestamp: timestamp + 3 };
    const messages: FullHistoryMessage[] = [user];
    const snapshot = { messages, liveTurn: { prompt: "Digest", messages: [user, assistant, result, output] } };
    const ctx = context(config);
    ctx.getFullSessionHistory = vi.fn(async () => snapshot);
    setSchedulerContext(ctx);
    const store = new PerAgentScheduleStore([alpha], (candidate) => candidate.workspace);
    const running = { ...recorded!, status: "running" as const, finishedAt: undefined };
    await store.saveRun(running);
    expect((await scheduler.getRunTrace("alpha", job.id, running.id))?.messages).toEqual([user, assistant, result, output]);
    expect(ctx.getFullSessionHistory).toHaveBeenCalledWith("alpha", "resolved-session", "alice");
    snapshot.messages.push(assistant, result);
    expect((await scheduler.getRunTrace("alpha", job.id, running.id))?.messages).toEqual([user, assistant, result, output]);
    snapshot.messages.push({ role: "user", content: [{ type: "text", text: "Queued follow-up" }], timestamp: timestamp + 10 });
    expect((await scheduler.getRunTrace("alpha", job.id, running.id))?.messages).toEqual([user, assistant, result, output]);
    snapshot.messages.pop();
    snapshot.liveTurn.prompt = "Other tick";
    expect((await scheduler.getRunTrace("alpha", job.id, running.id))?.messages).toEqual([user, assistant, result]);
    snapshot.liveTurn.prompt = "Digest";
    await store.saveRun(recorded!);
    expect((await scheduler.getRunTrace("alpha", job.id, running.id))?.messages).toEqual([user, assistant, result]);
    await store.saveRun({ ...running, pinnedSession: false });
    snapshot.liveTurn.prompt = "Other tick";
    expect((await scheduler.getRunTrace("alpha", job.id, running.id))?.messages).toEqual([user, assistant, result, output]);
    await store.saveRun({ ...running, prompt: "Missing" });
    expect((await scheduler.getRunTrace("alpha", job.id, running.id))?.messages).toEqual([]);
  });

  it("records timeout failure while unrelated work completes", async () => {
    const runAgent = vi.fn(async (input?: { message: string }) => {
      if (input?.message === "Hang") return new Promise<never>(() => {});
      return { payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    await setup(true, runAgent);
    const hanging = await add(jobPayload({ message: "Hang" }));
    await scheduler.update("alpha", hanging.id, { timeoutMs: 25 });
    const healthy = await add();
    await Promise.all([scheduler.runNow("alpha", hanging.id), scheduler.runNow("alpha", healthy.id)]);
    expect(await scheduler.listRuns("alpha", hanging.id)).toEqual([
      expect.objectContaining({ status: "error", error: expect.stringContaining("timed out"), finishedAt: expect.any(String) }),
    ]);
    expect(await scheduler.listRuns("alpha", healthy.id)).toEqual([expect.objectContaining({ status: "ok" })]);
  });

  it.each([
    { script: "echo rotated\n", noAgent: true, quietOutput: false, kind: "script_only", absent: false },
    { script: "exit 0\n", noAgent: true, quietOutput: true, kind: "script_only", absent: true },
    { script: 'echo \'{"wakeAgent":false}\'\n', noAgent: false, quietOutput: false, kind: "silent_tick", absent: false },
    { script: 'echo \'{"wakeAgent":false}\'\n', noAgent: false, quietOutput: true, kind: "silent_tick", absent: true },
    { script: 'echo \'{"wakeAgent":true,"context":{"count":2}}\'\n', noAgent: false, quietOutput: true, kind: "woke_agent", absent: false },
  ])("records $kind and applies quiet suppression: $absent", async ({ script, noAgent, quietOutput, kind, absent }) => {
    const { alpha, runAgent } = await setup();
    await fs.mkdir(alpha.workspace, { recursive: true });
    await fs.writeFile(path.join(alpha.workspace, "gate.sh"), script);
    const job = await add(jobPayload({ script: "gate.sh", message: "Digest", noAgent, quietOutput }));
    const result = await scheduler.runNow("alpha", job.id);
    const runs = await scheduler.listRuns("alpha", job.id);
    if (absent) {
      expect(runs).toEqual([]);
      expect(result.outputPath).toBeUndefined();
    } else {
      expect(runs).toEqual([expect.objectContaining({ status: "ok", runKind: kind, exitCode: 0, gateOutput: expect.any(String) })]);
      expect(runs[0]!.sessionId).toBe(kind === "woke_agent" ? "resolved-session" : undefined);
      if (kind === "woke_agent") {
        expect(runs[0]!.prompt).toBe('Digest\n\nGate context:\n{"count":2}');
        expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ message: runs[0]!.prompt }));
      }
    }
  });

  it("keeps quiet script failures with mechanical exit status and captured output", async () => {
    const { alpha } = await setup();
    await fs.mkdir(alpha.workspace, { recursive: true });
    await fs.writeFile(path.join(alpha.workspace, "gate.sh"), "echo captured\necho problem >&2\nexit 3\n");
    const job = await add(jobPayload({ script: "gate.sh", noAgent: true, quietOutput: true }));
    await scheduler.runNow("alpha", job.id);
    expect(await scheduler.listRuns("alpha", job.id)).toEqual([
      expect.objectContaining({ status: "error", runKind: "script_only", exitCode: 3, gateOutput: "captured\n", error: expect.stringContaining("problem"), outputPath: expect.any(String) }),
    ]);
  });

  it("finishes and disables a quiet one-shot even when its ledger record cannot be deleted", async () => {
    const { alpha } = await setup();
    await fs.mkdir(alpha.workspace, { recursive: true });
    await fs.writeFile(path.join(alpha.workspace, "gate.sh"), "exit 0\n");
    vi.spyOn(PerAgentScheduleStore.prototype, "deleteRun").mockRejectedValue(Object.assign(new Error("Permission denied"), { code: "EACCES" }));
    const job = await scheduler.add("alpha", {
      name: "Quiet once", schedule: { runAt: new Date().toISOString() },
      payload: jobPayload({ script: "gate.sh", noAgent: true, quietOutput: true }),
    });
    expect((await scheduler.runNow("alpha", job.id)).status).toBe("ok");
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]).toMatchObject({ id: job.id, enabled: false });
  });

  it("keeps execution identity and prompt while respecting schedule edits during a gate", async () => {
    const { runAgent } = await setup();
    let releaseGate!: (value: scriptRunner.RunScriptResult) => void;
    const gate = vi.spyOn(scriptRunner, "runScript").mockReturnValue(new Promise((resolve) => { releaseGate = resolve; }));
    const job = await add(jobPayload({ script: "gate.sh", message: "Original" }), "alice");
    const state = (job as typeof job & { state: { nextRunAtMs: number } }).state;
    state.nextRunAtMs = Date.now() - 1;
    const execution = scheduler.runDueJobs();
    await vi.waitFor(() => expect(gate).toHaveBeenCalledOnce());
    const schedule = { cron: "30 17 * * *", tz: "UTC" };
    await scheduler.update("alpha", job.id, { credentialMode: "team", payload: jobPayload({ message: "Changed" }), schedule });
    const nextRunAtMs = state.nextRunAtMs;
    releaseGate({ stdout: '{"wakeAgent":true,"context":{"count":2}}\n', stderr: "", finalStdoutLine: '{"wakeAgent":true,"context":{"count":2}}' });
    await execution;
    const effectivePrompt = 'Original\n\nGate context:\n{"count":2}';
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ userId: "alice", message: effectivePrompt }));
    expect(await scheduler.listRuns("alpha", job.id)).toEqual([
      expect.objectContaining({ storageOwnerId: "alice", prompt: effectivePrompt, status: "ok" }),
    ]);
    expect((await scheduler.list("alpha"))[0]).toMatchObject({ credentialMode: "team", payload: { message: "Changed" }, schedule, state: { nextRunAtMs } });
  });

  it("starts and executes healthy jobs despite startup run reconciliation failing", async () => {
    const { alpha } = await setup(false);
    const store = new PerAgentScheduleStore([alpha], (candidate) => candidate.workspace);
    await store.saveRun({ id: "orphan", jobId: "deleted", agentId: "alpha", firedAt: "2026-10-15T10:00:00.000Z", startedAt: "2026-10-15T10:00:00.000Z", runKind: "woke_agent", status: "running", prompt: "Digest", storageOwnerId: null });
    vi.spyOn(PerAgentScheduleStore.prototype, "saveRun").mockRejectedValue(Object.assign(new Error("Permission denied"), { code: "EACCES" }));
    const job = await add();
    await scheduler.start();
    expect((await scheduler.runNow("alpha", job.id)).status).toBe("ok");
  });

  it("reconciles every orphaned run at startup with monitoring and the scheduler disabled, and sorts running first", async () => {
    const { config, alpha } = await setup(false);
    config.extensions!.scheduler!.enabled = false;
    const store = new PerAgentScheduleStore([alpha], (candidate) => candidate.workspace);
    const base = { jobId: "deleted", agentId: "alpha", firedAt: "2026-10-15T10:00:00.000Z", startedAt: "2026-10-15T10:00:00.000Z", runKind: "woke_agent" as const, prompt: "Digest", storageOwnerId: null };
    await store.saveRun({ ...base, id: "orphan", status: "running" });
    await store.saveRun({ ...base, id: "recent", status: "ok", startedAt: "2026-10-15T11:00:00.000Z" });
    await scheduler.start();
    const runs = await scheduler.listRuns("alpha", "deleted");
    expect(runs.map((run) => run.id)).toEqual(["recent", "orphan"]);
    expect(runs[1]).toMatchObject({ status: "interrupted", finishedAt: expect.any(String) });
    await store.saveRun({ ...base, id: "active", status: "running" });
    expect((await scheduler.listRuns("alpha", "deleted")).map((run) => run.id)).toEqual(["active", "recent", "orphan"]);
  });
});

type SchedulerWithInternals = {
  runDueJobs(): Promise<void>;
  armTimer(): void;
  tick(): Promise<void>;
  timer: NodeJS.Timeout | null;
};

// SchedulePayloadSchema defaults noAgent/quietOutput, so the parsed type
// requires them; tests build payloads through this helper.
function jobPayload(overrides: Partial<SchedulePayload>): SchedulePayload {
  return { noAgent: false, quietOutput: false, ...overrides };
}

function agent(id: string, workspace: string): AgentConfig {
  return {
    id,
    name: id,
    workspace,
    workspaceDir: workspace,
    model: { provider: "test", model: "test" },
    queueMode: "queue",
  };
}

function context(
  config: GatewayConfig,
  runAgent = vi.fn(),
  sinks: Record<string, DeliverySink> = {}
): ExtensionContext {
  return {
    getConfig: () => config,
    getDataDir: () => os.tmpdir(),
    reloadConfig: () => undefined,
    getAgent: (id) => config.agents.find((candidate) => candidate.id === id),
    getAgents: () => config.agents,
    isAgentActive: () => true,
    isAgentStreaming: () => false,
    resolveWorkspaceDir: (candidate) =>
      candidate.workspaceDir ?? candidate.workspace,
    runAgent,
    getSubagentTemplates: () => [],
    resolveSessionId: vi.fn(),
    getSessionEntry: vi.fn(),
    hasSession: async () => false,
    resetSession: async () => {},
    ensureSession: async () => ({ sessionId: "session", updatedAt: 0 }),
    clearSessionEntry: vi.fn(),
    restoreSessionUpdatedAt: vi.fn(),
    deleteSession: vi.fn(),
    invalidateHistoryCache: vi.fn(),
    getSessionHistory: vi.fn(),
    saveMediaFile: vi.fn(),
    readMediaFile: vi.fn(),
    registerDeliverySink: vi.fn(() => () => {}),
    getDeliverySink: (id: string) => sinks[id],
    registerUserNotifier: vi.fn(() => () => {}),
    getUserNotifiers: () => new Map(),
    subscribe: vi.fn(() => () => {}),
    emit: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

describe("SchedulerService credential refusals", () => {
  let tmpDir: string;
  let scheduler: SchedulerService;

  afterEach(async () => {
    await stopTestSchedulers();
    clearSchedulerContext();
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function setup(runAgent: ReturnType<typeof vi.fn>) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-scheduler-refusal-"));
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    const config: GatewayConfig = {
      version: 3, agents: [alpha], extensions: { scheduler: { enabled: true } },
      sessions: { idleMinutes: 360 },
    };
    const deliver = vi.fn(async () => {});
    const ctx = context(config, runAgent, { slack: deliver });
    setSchedulerContext(ctx);
    scheduler = createScheduler();
    const job = await scheduler.add("alpha", {
      name: "Calendar", schedule: { cron: "* * * * *", tz: "UTC" },
      payload: jobPayload({ message: "Sync PTO" }),
      deliver: [{ target: "slack", channel: "alerts" }],
    }, "alice");
    return { job, deliver, ctx };
  }

  function refusingRun(content = '{"error":"oauth_connection_required","provider":"google"}', name = "google_calendar") {
    return vi.fn(async (params: Parameters<ExtensionContext["runAgent"]>[0]) => {
      params.onEvent?.({ type: "tool_result", id: "refused", name, content, isError: false });
      return { payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
  }

  it("counts consecutive refusals and pauses only the third completed recurring run", async () => {
    const { job, deliver } = await setup(refusingRun());
    for (const [count, error] of [
      [1, "Reconnect google credentials (refusal 1 of 3; the job pauses after 3 in a row)."],
      [2, "Reconnect google credentials (refusal 2 of 3; the job pauses after 3 in a row)."],
      [3, "Reconnect google credentials before this scheduled job can run. The job was paused; re-enable it after reconnecting."],
    ] as const) {
      const result = await scheduler.runNow("alpha", job.id);
      expect(result).toMatchObject({ status: "error", error, job: { enabled: count < 3, credentialRefusals: count, state: { lastError: error } } });
      if (count < 3) {
        expect(result.job.pausedReason).toBeUndefined();
        expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ text: `Cron job "Calendar" failed:\n${error}` }));
      }
    }
  });

  it("preserves the streak through restart and resets it on re-enable", async () => {
    const { job } = await setup(refusingRun());
    await scheduler.runNow("alpha", job.id);
    await scheduler.stop();
    scheduler = createScheduler();
    expect((await scheduler.list("alpha"))[0]?.credentialRefusals).toBe(1);
    expect((await scheduler.runNow("alpha", job.id)).job).toMatchObject({ enabled: true, credentialRefusals: 2 });
    expect((await scheduler.runNow("alpha", job.id)).job).toMatchObject({ enabled: false, credentialRefusals: 3 });
    await scheduler.update("alpha", job.id, { enabled: true });
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]).not.toHaveProperty("credentialRefusals");
    expect((await scheduler.runNow("alpha", job.id)).job).toMatchObject({ enabled: true, credentialRefusals: 1 });
  });

  it.each(["success", "rejection", "timeout"])("clears an existing refusal streak after %s", async (outcome) => {
    const runAgent = refusingRun();
    const { job } = await setup(runAgent);
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    let finish: (() => void) | undefined;
    runAgent.mockImplementationOnce(async () => {
      if (outcome === "rejection") throw new Error("Agent failed");
      if (outcome === "timeout") await new Promise<void>((resolve) => { finish = resolve; });
      return { payloads: [{ text: "Synced" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    if (outcome === "timeout") await scheduler.update("alpha", job.id, { timeoutMs: 10 });
    expect((await scheduler.runNow("alpha", job.id)).job).not.toHaveProperty("credentialRefusals");
    finish?.();
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]).not.toHaveProperty("credentialRefusals");
    expect((await scheduler.runNow("alpha", job.id)).job).toMatchObject({ enabled: true, credentialRefusals: 1 });
  });

  it("notifies a private owner once with an actionable integration link and persists the pause", async () => {
    const runAgent = vi.fn(async (params: Parameters<ExtensionContext["runAgent"]>[0]) => {
      params.onEvent?.({ type: "tool_result", id: "1", name: "google_calendar", content: '{"error":"oauth_connection_required","provider":"google"}', isError: false });
      return { payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    const { job, ctx, deliver } = await setup(runAgent);
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    const notify = vi.fn(async () => "sent" as const);
    ctx.getUserNotifiers = () => new Map([["slack", notify]]);
    ctx.resolveConnectPath = async () => "/agents/alpha/extensions/calendar";
    await scheduler.update("alpha", job.id, { deliver: [] });

    const failed = await scheduler.runNow("alpha", job.id);

    expect(notify.mock.calls).toEqual([[{
      agent: ctx.getAgent("alpha"), userId: "alice",
      text: 'Cron job "Calendar" failed:\nJob "Calendar" on alpha is paused: reconnect google at http://localhost:3000/agents/alpha/extensions/calendar, then resume the job in the agent\'s Schedules tab.',
    }]]);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(failed).toMatchObject({ status: "error", job: { enabled: false, pausedReason: { kind: "credentials", integration: "google", connectPath: "/agents/alpha/extensions/calendar" } } });
  });

  it("warns on a failed owner notifier without changing the run or blocking another channel", async () => {
    const { job, ctx } = await setup(refusingRun());
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    ctx.getConfig().enableCronMonitoring = true;
    const sent: string[] = [];
    ctx.getUserNotifiers = () => new Map<string, UserNotifier>([
      ["broken", async () => { throw new Error("offline channel"); }],
      ["working", async ({ text }) => { sent.push(text); return "sent"; }],
    ]);
    await scheduler.update("alpha", job.id, { deliver: [] });

    const result = await scheduler.runNow("alpha", job.id);

    expect(result).toMatchObject({ status: "error", job: { enabled: false, pausedReason: { kind: "credentials" } } });
    expect((await scheduler.listRuns("alpha", job.id))).toEqual([expect.objectContaining({ status: "error", error: expect.stringContaining("Reconnect google") })]);
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining("offline channel"));
    expect(sent).toHaveLength(1);
  });

  it("bounds a hanging notifier and continues the remaining notifications and scheduler work", async () => {
    const { job, ctx } = await setup(refusingRun());
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    const hanging = vi.fn(() => new Promise<"sent">(() => {}));
    const sent = vi.fn(async () => "sent" as const);
    ctx.getUserNotifiers = () => new Map([["hung", hanging], ["working", sent]]);
    await scheduler.update("alpha", job.id, { deliver: [] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let result: Awaited<ReturnType<SchedulerService["runNow"]>> | undefined;
    const pending = scheduler.runNow("alpha", job.id).then((value) => { result = value; });
    await vi.waitFor(() => expect(hanging).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(DELIVERY_TIMEOUT_MS);
    await vi.waitFor(() => expect(result).toMatchObject({ status: "error", job: { enabled: false, pausedReason: { kind: "credentials" } } }));
    await pending;
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining("timed out"));
    expect(sent).toHaveBeenCalledOnce();
    vi.useRealTimers();
    const next = await scheduler.add("alpha", { name: "Next", schedule: { cron: "* * * * *", tz: "UTC" }, payload: jobPayload({ message: "Proceed" }) });
    expect((await scheduler.runNow("alpha", next.id)).status).toBe("error");
  });

  it("clears the persisted credential reason when the owner resumes the job", async () => {
    const { job } = await setup(refusingRun());
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    expect((await scheduler.update("alpha", job.id, { enabled: true })).pausedReason).toBeUndefined();
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]).toMatchObject({ enabled: true });
    expect((await scheduler.list("alpha"))[0]?.pausedReason).toBeUndefined();
  });

  it("uses the token extension display name to derive its connect card, ignoring refusal links", async () => {
    const { job, ctx } = await setup(refusingRun(JSON.stringify({
      error: "extension_credentials_required",
      message: "Add your own token at [Configure Atlas Desk](https://unsafe.test/once).",
      connectUrl: "<slack-pair-link>",
    }), "atlas_search"));
    ctx.resolveConnectPath = async (_id, hints) => hints.toolName === "atlas_search" && hints.displayName === "Atlas Desk"
      ? "/agents/alpha/extensions/atlas/config" : undefined;
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    const result = await scheduler.runNow("alpha", job.id);
    expect(result.job.pausedReason).toMatchObject({ integration: "Atlas Desk", connectPath: "/agents/alpha/extensions/atlas/config" });
    expect(result.error).toBe("Reconnect Atlas Desk credentials before this scheduled job can run. The job was paused; re-enable it after reconnecting.");
    expect(result.error).not.toContain("unsafe.test");
    expect(result.error).not.toContain("slack-pair-link");
  });

  it("names an MCP credential refusal after its server and links its connect card", async () => {
    const { job, ctx } = await setup(refusingRun('{"connected":false,"provider":"mcp","server":"atlas","reason":"needs_reconnect","authorizeUrl":"https://unsafe.test/once"}', "mcp__atlas__search"));
    ctx.resolveConnectPath = async (_id, hints) => hints.toolName === "mcp__atlas__search"
      ? "/agents/alpha/mcp-servers/atlas" : undefined;
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    const result = await scheduler.runNow("alpha", job.id);
    expect(result.job.pausedReason).toMatchObject({ integration: "atlas", connectPath: "/agents/alpha/mcp-servers/atlas" });
    expect(result.error).toBe("Reconnect atlas credentials before this scheduled job can run. The job was paused; re-enable it after reconnecting.");
    expect(result.error).not.toContain("unsafe.test");
  });

  it("keeps an unreachable owner channel silent while persisting the credential pause", async () => {
    const { job, ctx } = await setup(refusingRun());
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    const unavailable = vi.fn(async () => "unavailable" as const);
    ctx.getUserNotifiers = () => new Map([["slack", unavailable]]);
    await scheduler.update("alpha", job.id, { deliver: [] });
    await scheduler.runNow("alpha", job.id);
    expect(unavailable).toHaveBeenCalledOnce();
    expect(ctx.logger.warn).not.toHaveBeenCalled();
    expect(ctx.logger.error).toHaveBeenCalledTimes(3);
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]).toMatchObject({ enabled: false, pausedReason: { integration: "google" } });
  });

  it("never notifies a private owner channel for a team job", async () => {
    const { job, ctx } = await setup(refusingRun());
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    const notify = vi.fn(async () => "sent" as const);
    ctx.getUserNotifiers = () => new Map([["slack", notify]]);
    await scheduler.update("alpha", job.id, { deliver: [], credentialMode: "team" });
    const result = await scheduler.runNow("alpha", job.id);
    expect(notify).not.toHaveBeenCalled();
    expect(result.job).toMatchObject({ enabled: false, pausedReason: { integration: "google" } });
  });

  it("delivers actionable text to explicit targets without an extra owner notification", async () => {
    const { job, ctx, deliver } = await setup(refusingRun());
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    const notify = vi.fn(async () => "sent" as const);
    ctx.getUserNotifiers = () => new Map([["slack", notify]]);
    const result = await scheduler.runNow("alpha", job.id);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ text: 'Cron job "Calendar" failed:\nJob "Calendar" on alpha is paused: reconnect google at http://localhost:3000/agents/alpha/edit, then resume the job in the agent\'s Schedules tab.' }));
    expect(notify).not.toHaveBeenCalled();
    expect(result.job.pausedReason).toMatchObject({ integration: "google" });
  });

  it("does not notify the owner again on a refused manual run of an already-paused job", async () => {
    const { job, ctx } = await setup(refusingRun());
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    const notify = vi.fn(async () => "sent" as const);
    ctx.getUserNotifiers = () => new Map([["slack", notify]]);
    await scheduler.update("alpha", job.id, { deliver: [] });
    await scheduler.runNow("alpha", job.id);
    await scheduler.refreshFromDisk();
    await scheduler.runNow("alpha", job.id);
    expect(notify).toHaveBeenCalledOnce();
    expect((await scheduler.list("alpha"))[0]).toMatchObject({ enabled: false, pausedReason: { integration: "google", connectPath: "/agents/alpha/edit" } });
  });

  it("derives an OAuth integration from the personal-account refusal without reusing its URL", async () => {
    const { job, ctx } = await setup(refusingRun('{"error":"oauth_connection_required","authorizeUrl":"<slack-pair-link>","message":"Connect your personal google account at <slack-pair-link>, then try again."}', "calendar.list_events"));
    ctx.resolveConnectPath = async (_id, hints) => hints.toolName === "calendar.list_events" ? "/agents/alpha/extensions/calendar" : undefined;
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    const result = await scheduler.runNow("alpha", job.id);
    expect(result.job.pausedReason).toMatchObject({ integration: "google", connectPath: "/agents/alpha/extensions/calendar" });
    expect(result.error).not.toContain("slack-pair-link");
  });

  it.each(["needs_reconnect", "not_connected", "expired", "revoked", "wrong_account", "insufficient_scope", "provider_not_configured"])("maps a connected:false %s refusal to its integration card", async (reason) => {
    const { job, ctx } = await setup(refusingRun(JSON.stringify({ connected: false, reason, provider: "atlas", displayName: "Atlas Calendar", authorizeUrl: "https://unsafe.test/once" }), "atlas_list_events"));
    ctx.resolveConnectPath = async (_id, hints) => hints.provider === "atlas" && hints.displayName === "Atlas Calendar" && hints.toolName === "atlas_list_events"
      ? "/agents/alpha/extensions/atlas" : undefined;
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    const result = await scheduler.runNow("alpha", job.id);
    expect(result.job.pausedReason).toMatchObject({ integration: "Atlas Calendar", connectPath: "/agents/alpha/extensions/atlas" });
    expect(result.error).not.toContain("unsafe.test");
  });

  it("pauses a recurring credential failure durably after a disk refresh during the run", async () => {
    let finish!: () => void;
    const runAgent = vi.fn(async (params: Parameters<ExtensionContext["runAgent"]>[0]) => {
      params.onEvent?.({ type: "tool_result", id: "1", name: "google.calendar", content: '{"error":"oauth_connection_required","provider":"google"}', isError: false });
      await new Promise<void>((resolve) => { finish = resolve; });
      return { payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    const { job, deliver } = await setup(runAgent);
    const execution = scheduler.runNow("alpha", job.id);
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalledOnce());
    const jobsPath = path.join(tmpDir, "alpha/cron/jobs.json");
    const disk = JSON.parse(await fs.readFile(jobsPath, "utf8"));
    disk.jobs[0].credentialRefusals = 2;
    await fs.writeFile(jobsPath, JSON.stringify(disk));
    await scheduler.refreshFromDisk();
    finish();
    const failed = await execution;
    expect(failed).toMatchObject({
      status: "error", job: { enabled: false, pausedReason: { kind: "credentials", integration: "google", connectPath: "/agents/alpha/edit", at: expect.any(String) } },
      error: "Reconnect google credentials before this scheduled job can run. The job was paused; re-enable it after reconnecting.",
    });
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
      text: 'Cron job "Calendar" failed:\nJob "Calendar" on alpha is paused: reconnect google at http://localhost:3000/agents/alpha/edit, then resume the job in the agent\'s Schedules tab.',
    }));
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]).toMatchObject({ enabled: false, pausedReason: failed.job.pausedReason });
  });

  it.each([1, 2, 3])("persists refusal %s when disk refresh replaces the job during delivery", async (count) => {
    const runAgent = vi.fn(async (params: Parameters<ExtensionContext["runAgent"]>[0]) => {
      params.onEvent?.({ type: "tool_result", id: "1", name: "google.calendar", content: '{"error":"oauth_connection_required","provider":"google"}', isError: false });
      return { payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    const { job, deliver } = await setup(runAgent);
    for (let prior = 1; prior < count; prior++) await scheduler.runNow("alpha", job.id);
    deliver.mockClear();
    let finishDelivery!: () => void;
    deliver.mockImplementationOnce(() => new Promise<void>((resolve) => { finishDelivery = resolve; }));
    const execution = scheduler.runNow("alpha", job.id);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
    await scheduler.refreshFromDisk();
    finishDelivery();
    await execution;
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]).toMatchObject({ enabled: count < 3, credentialRefusals: count });
  });

  it("keeps a manual refusal paused past its restored deadline and resumes on the normal schedule", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-11-02T07:59:00.000Z"));
    const runAgent = vi.fn(async (_params: Parameters<ExtensionContext["runAgent"]>[0]) => ({
      payloads: [{ text: "Synced" }], meta: { durationMs: 1, sessionId: "session" },
    }));
    const { job } = await setup(runAgent);
    runAgent.mockImplementationOnce(refusingRun()).mockImplementationOnce(refusingRun());
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    runAgent.mockClear();
    runAgent.mockImplementationOnce(async (params) => {
      params.onEvent?.({ type: "tool_result", id: "1", name: "google.calendar", content: '{"error":"extension_credentials_required","provider":"google"}', isError: false });
      return { payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    await scheduler.start();
    const failed = await scheduler.runNow("alpha", job.id);
    expect(failed.job).toMatchObject({ enabled: false, state: { nextRunAtMs: Date.parse("2026-11-02T08:00:00.000Z") } });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runAgent).toHaveBeenCalledOnce();
    const resumed = await scheduler.update("alpha", job.id, { enabled: true });
    expect(resumed).toMatchObject({ enabled: true, state: { nextRunAtMs: Date.parse("2026-11-02T08:02:00.000Z") } });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(async () => {
      const finished = (await scheduler.list("alpha"))[0];
      expect(finished).toMatchObject({ enabled: true, state: { lastStatus: "ok", lastError: undefined } });
      expect(finished).not.toHaveProperty("state.runningForMs");
    }, { interval: 0 });
    expect(runAgent).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("keeps a rejected run enabled even after a refusal event: %s", async (emitRefusal) => {
    const runAgent = vi.fn(async (params: Parameters<ExtensionContext["runAgent"]>[0]) => {
      if (emitRefusal) params.onEvent?.({ type: "tool_result", id: "1", name: "google.calendar", content: '{"error":"oauth_connection_required","provider":"google"}', isError: false });
      throw new Error("Agent failed");
    });
    const { job, deliver } = await setup(runAgent);
    const failed = await scheduler.runNow("alpha", job.id);
    expect(failed).toMatchObject({ status: "error", error: "Agent failed", job: { enabled: true } });
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ text: 'Cron job "Calendar" failed:\nAgent failed' }));
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]?.enabled).toBe(true);
  });

  it("keeps a timed-out run enabled even after a refusal event", async () => {
    let finish!: () => void;
    const runAgent = vi.fn(async (_params: Parameters<ExtensionContext["runAgent"]>[0]) => ({
      payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "session" },
    }));
    runAgent.mockImplementationOnce(async (params) => {
      params.onEvent?.({ type: "tool_result", id: "1", name: "google.calendar", content: '{"error":"oauth_connection_required","provider":"google"}', isError: false });
      await new Promise<void>((resolve) => { finish = resolve; });
      return { payloads: [{ text: "Late" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    const { job, deliver } = await setup(runAgent);
    await scheduler.update("alpha", job.id, { timeoutMs: 10 });
    const failed = await scheduler.runNow("alpha", job.id);
    expect(failed).toMatchObject({ status: "error", error: "Job timed out after 10ms", job: { enabled: true } });
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ text: 'Cron job "Calendar" failed:\nJob timed out after 10ms' }));
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]?.enabled).toBe(true);
    const other = await scheduler.add("alpha", {
      name: "Other", schedule: { cron: "* * * * *", tz: "UTC" },
      payload: jobPayload({ message: "Make progress" }),
    });
    expect((await scheduler.runNow("alpha", other.id)).status).toBe("ok");
    finish();
  });

  it("keeps one-shot credential failures disabled without changing their reconnect error", async () => {
    const runAgent = vi.fn(async (params: Parameters<ExtensionContext["runAgent"]>[0]) => {
      params.onEvent?.({ type: "tool_result", id: "1", name: "google.calendar", content: '{"error":"oauth_connection_required","provider":"google"}', isError: false });
      return { payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    const { job, deliver } = await setup(runAgent);
    await scheduler.update("alpha", job.id, { schedule: { runAt: new Date(Date.now() + 60_000).toISOString() } });
    const failed = await scheduler.runNow("alpha", job.id);
    expect(failed).toMatchObject({ status: "error", error: "Reconnect google credentials before this scheduled job can run.", job: { enabled: false } });
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ text: 'Cron job "Calendar" failed:\nReconnect google credentials before this scheduled job can run.' }));
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]).toMatchObject({ enabled: false });
  });

  it("leaves an existing refusal count untouched for a one-shot completion", async () => {
    const runAgent = vi.fn(async (params: Parameters<ExtensionContext["runAgent"]>[0]) => {
      params.onEvent?.({ type: "tool_result", id: "1", name: "google.calendar", content: '{"error":"oauth_connection_required","provider":"google"}', isError: false });
      return { payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    const { job, deliver } = await setup(runAgent);
    await scheduler.runNow("alpha", job.id);
    await scheduler.runNow("alpha", job.id);
    await scheduler.update("alpha", job.id, { schedule: { runAt: new Date(Date.now() + 60_000).toISOString() } });
    const failed = await scheduler.runNow("alpha", job.id);
    expect(failed).toMatchObject({ status: "error", error: "Reconnect google credentials before this scheduled job can run.", job: { enabled: false, credentialRefusals: 2 } });
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ text: 'Cron job "Calendar" failed:\nReconnect google credentials before this scheduled job can run.' }));
    await scheduler.refreshFromDisk();
    expect((await scheduler.list("alpha"))[0]).toMatchObject({ enabled: false, credentialRefusals: 2 });
  });

  it("pauses a timer-fired Team job on its third refusal without firing again", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-11-02T07:59:00.000Z"));
    const runAgent = vi.fn(async (params: Parameters<ExtensionContext["runAgent"]>[0]) => {
      params.onEvent?.({ type: "tool_result", id: "1", name: "google.calendar", content: '{"connected":false,"reason":"revoked","provider":"google"}', isError: false });
      return { payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    const { job } = await setup(runAgent);
    await scheduler.update("alpha", job.id, { credentialMode: "team" });
    await scheduler.start();
    for (const count of [1, 2, 3]) {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(async () => {
        const finished = (await scheduler.list("alpha"))[0];
        expect(finished?.credentialRefusals).toBe(count);
        expect(finished).not.toHaveProperty("state.runningForMs");
      }, { interval: 0 });
    }
    await vi.waitFor(async () => {
      const finished = (await scheduler.list("alpha"))[0];
      expect(finished).toMatchObject({
        enabled: false,
        state: { lastStatus: "error" },
      });
      expect(finished).not.toHaveProperty("state.runningForMs");
    }, { interval: 0 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runAgent).toHaveBeenCalledTimes(3);
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ userId: undefined }));
  });
});

describe("SchedulerService.runNow", () => {
  let tmpDir: string | undefined;

  afterEach(async () => {
    await stopTestSchedulers();
    clearSchedulerContext();
    vi.restoreAllMocks();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("refuses explicit owner jobs without a saved owner before running even a script-only payload", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-scheduler-missing-owner-"));
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    await fs.mkdir(path.join(alpha.workspace, "cron"), { recursive: true });
    await fs.writeFile(path.join(alpha.workspace, "mark.sh"), "#!/bin/bash\nprintf unauthorized > unauthorized.txt\n");
    await fs.writeFile(path.join(alpha.workspace, "cron/jobs.json"), JSON.stringify({ version: 1, jobs: [{ id: "missing-owner", name: "Missing owner", credentialMode: "owner", schedule: { cron: "0 8 * * *", tz: "UTC" }, payload: { script: "mark.sh", noAgent: true } }] }));
    const config: GatewayConfig = { version: 3, agents: [alpha], extensions: { scheduler: { enabled: true } }, sessions: { idleMinutes: 360 } };
    const runAgent = vi.fn();
    const ctx = context(config, runAgent);
    ctx.mintToolToken = vi.fn();
    setSchedulerContext(ctx);
    const scheduler = createScheduler();
    expect(await scheduler.runNow("alpha", "missing-owner")).toMatchObject({ status: "error", error: expect.stringContaining("owner is missing") });
    expect(ctx.mintToolToken).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(alpha.workspace, "unauthorized.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(runAgent).not.toHaveBeenCalled();
    await scheduler.stop();
  });

  it("separates team ownership from the immutable creator across mode changes and reload", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-scheduler-sharing-"));
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    const config: GatewayConfig = { version: 3, agents: [alpha], extensions: { scheduler: { enabled: true } }, sessions: { idleMinutes: 360 } };
    setSchedulerContext(context(config));
    const scheduler = createScheduler();
    const input = { name: "Shared", schedule: { cron: "0 8 * * *", tz: "UTC" }, payload: jobPayload({ message: "Summary" }) };
    const team = await scheduler.add("alpha", { ...input, credentialMode: "team" }, "alice");
    expect(team).toMatchObject({ credentialMode: "team", createdByUserId: "alice" });
    expect(team.ownerUserId).toBeUndefined();
    await scheduler.update("alpha", team.id, { credentialMode: "owner" }, "bob");
    expect(team).toMatchObject({ credentialMode: "owner", ownerUserId: "bob", createdByUserId: "alice" });
    await scheduler.update("alpha", team.id, { credentialMode: "team" }, "bob");
    expect(team.ownerUserId).toBeUndefined();
    expect(team.createdByUserId).toBe("alice");
    const mine = await scheduler.add("alpha", input, "alice");
    expect(mine).toMatchObject({ credentialMode: "owner", ownerUserId: "alice", createdByUserId: "alice" });
    await scheduler.update("alpha", mine.id, { credentialMode: "team" }, "alice");
    expect(mine.ownerUserId).toBeUndefined();
    await scheduler.refreshFromDisk();
    const reloaded = await scheduler.list("alpha");
    expect(reloaded.find((job) => job.id === team.id)).toMatchObject({ credentialMode: "team", createdByUserId: "alice" });
    expect(reloaded.find((job) => job.id === mine.id)).toMatchObject({ credentialMode: "team", createdByUserId: "alice" });
    expect(reloaded.every((job) => job.ownerUserId === undefined)).toBe(true);
    await scheduler.stop();
  });

  it("leaves legacy ownerless jobs shared without inventing a creator", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-scheduler-legacy-"));
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    await fs.mkdir(path.join(alpha.workspace, "cron"), { recursive: true });
    await fs.writeFile(path.join(alpha.workspace, "cron/jobs.json"), JSON.stringify({ version: 1, jobs: [{ id: "legacy", name: "Legacy", schedule: { cron: "0 8 * * *", tz: "UTC" }, payload: { message: "Summary" } }] }));
    const config: GatewayConfig = { version: 3, agents: [alpha], extensions: { scheduler: { enabled: true } }, sessions: { idleMinutes: 360 } };
    setSchedulerContext(context(config));
    const scheduler = createScheduler();
    const [legacy] = await scheduler.list("alpha");
    expect(legacy?.credentialMode).toBe("team");
    expect(legacy?.ownerUserId).toBeUndefined();
    expect(legacy?.createdByUserId).toBeUndefined();
    await scheduler.update("alpha", "legacy", { name: "Renamed" }, "alice");
    expect(legacy?.ownerUserId).toBeUndefined();
    expect(legacy?.createdByUserId).toBeUndefined();
    await scheduler.update("alpha", "legacy", { credentialMode: "owner" }, "alice");
    await scheduler.refreshFromDisk();
    const claimed = (await scheduler.list("alpha")).find((job) => job.id === "legacy");
    expect(claimed).toMatchObject({ credentialMode: "owner", ownerUserId: "alice" });
    expect(claimed?.createdByUserId).toBeUndefined();
    await scheduler.stop();
  });

  it.each([
    { error: "oauth_connection_required" },
    { connected: false, provider: "gmail", reason: "expired" },
  ])("uses the recorded owner only in owner mode and delivers credential failures: %j", async (refusal) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-scheduler-owner-"));
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    const runAgent = vi.fn(async (params: { onEvent?: (event: { type: "tool_result"; id: string; name: string; content: string; isError: boolean }) => void }) => {
      params.onEvent?.({ type: "tool_result", id: "1", name: "gmail.send", content: JSON.stringify(refusal), isError: false });
      return { payloads: [{ text: "sent" }], meta: { durationMs: 1, sessionId: "session" } };
    });
    const config: GatewayConfig = { version: 3, agents: [alpha], extensions: { scheduler: { enabled: true } }, sessions: { idleMinutes: 360 } };
    const deliver = vi.fn();
    setSchedulerContext(context(config, runAgent, { slack: deliver }));
    const scheduler = createScheduler();
    const owner = await scheduler.add("alpha", { name: "Owner", schedule: { cron: "0 8 * * *", tz: "UTC" }, payload: jobPayload({ message: "Send" }), deliver: [{ target: "slack", channel: "alerts" }] }, "alice");
    expect(owner).toMatchObject({ ownerUserId: "alice", credentialMode: "owner" });
    await scheduler.runNow("alpha", owner.id);
    await scheduler.runNow("alpha", owner.id);
    const failed = await scheduler.runNow("alpha", owner.id);
    expect(failed.status).toBe("error");
    expect(failed.error).toBe("Reconnect gmail credentials before this scheduled job can run. The job was paused; re-enable it after reconnecting.");
    expect(failed.job.enabled).toBe(false);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("reconnect gmail") }));
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ userId: "alice" }));
    await scheduler.update("alpha", owner.id, { credentialMode: "team" });
    await scheduler.runNow("alpha", owner.id);
    expect(runAgent).toHaveBeenLastCalledWith(expect.objectContaining({ userId: undefined }));
    expect((await scheduler.list("alpha"))[0]?.enabled).toBe(false);
    await scheduler.stop();
  });

  it("fires a missed one-shot once after restart, then persists it disabled", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-once-service-"));
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    await fs.mkdir(path.join(alpha.workspace, "cron"), { recursive: true });
    await fs.writeFile(
      path.join(alpha.workspace, "mark.sh"),
      "#!/bin/bash\nprintf 'fired\\n' >> marker.txt\n"
    );
    await fs.writeFile(
      path.join(alpha.workspace, "cron/jobs.json"),
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: "once",
            name: "Once",
            enabled: true,
            schedule: { runAt: new Date(Date.now() - 1000).toISOString() },
            payload: { script: "mark.sh", noAgent: true },
          },
        ],
      })
    );
    const config: GatewayConfig = {
      version: 3,
      agents: [alpha],
      extensions: { scheduler: { enabled: true } },
      sessions: { idleMinutes: 360 },
    };
    setSchedulerContext(context(config));
    const scheduler = createScheduler();
    await scheduler.start();
    for (let attempt = 0; attempt < 100; attempt++) {
      const [job] = await scheduler.list("alpha");
      if (job && !job.enabled) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const [job] = await scheduler.list("alpha");
    expect(job?.enabled).toBe(false);
    expect(
      (job as { state?: { nextRunAtMs?: number } }).state?.nextRunAtMs
    ).toBeUndefined();
    expect(
      await fs.readFile(path.join(alpha.workspace, "marker.txt"), "utf8")
    ).toBe("fired\n");
    const outputs = await fs.readdir(
      path.join(alpha.workspace, "cron/output/once")
    );
    expect(outputs).toHaveLength(1);
    await scheduler.stop();
    const persisted = JSON.parse(
      await fs.readFile(path.join(alpha.workspace, "cron/jobs.json"), "utf8")
    );
    expect(persisted.jobs).toEqual([
      expect.objectContaining({ id: "once", enabled: false }),
    ]);
    const restarted = createScheduler();
    await restarted.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(
      await fs.readFile(path.join(alpha.workspace, "marker.txt"), "utf8")
    ).toBe("fired\n");
    await restarted.stop();
  });

  it.each([
    "unchanged",
    "deleted",
    "rescheduled",
    "rescheduled-in-place",
  ] as const)(
    "handles a %s one-shot during a disk refresh while its run finishes",
    async (change) => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-once-refresh-"));
      const alpha = agent("alpha", path.join(tmpDir, "alpha"));
      const config: GatewayConfig = {
        version: 3,
        agents: [alpha],
        extensions: { scheduler: { enabled: true } },
        sessions: { idleMinutes: 360 },
      };
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      let finish!: (value: unknown) => void;
      const runAgent = vi.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve;
            signalStarted();
          })
      );
      setSchedulerContext(context(config, runAgent));
      const scheduler = createScheduler();
      const originalRunAt = new Date(Date.now() + 60_000).toISOString();
      const job = await scheduler.add("alpha", {
        name: "Once",
        schedule: { runAt: originalRunAt },
        payload: jobPayload({ message: "Run" }),
      });
      const run = scheduler.runNow("alpha", job.id);
      await started;
      if (change !== "rescheduled-in-place") await scheduler.refreshFromDisk();

      const newRunAt = new Date(Date.now() + 120_000).toISOString();
      if (change === "deleted") await scheduler.remove("alpha", job.id);
      if (change === "rescheduled" || change === "rescheduled-in-place") {
        await scheduler.update("alpha", job.id, {
          schedule: { runAt: newRunAt },
        });
      }
      finish({
        payloads: [{ text: "done" }],
        meta: { durationMs: 1, sessionId: "s" },
      });
      await run;

      const [current] = await scheduler.list("alpha");
      const disk = JSON.parse(
        await fs.readFile(path.join(alpha.workspace, "cron/jobs.json"), "utf8")
      );
      if (change === "deleted") {
        expect(current).toBeUndefined();
        expect(disk.jobs).toHaveLength(0);
      } else if (
        change === "rescheduled" ||
        change === "rescheduled-in-place"
      ) {
        expect(current?.enabled).toBe(true);
        expect(current?.schedule).toEqual({ runAt: newRunAt });
        expect(disk.jobs[0].enabled).toBe(true);
      } else {
        expect(current?.enabled).toBe(false);
        expect(
          (current as { state?: { nextRunAtMs?: number } }).state?.nextRunAtMs
        ).toBeUndefined();
        expect(disk.jobs[0].enabled).toBe(false);
      }
      await scheduler.stop();
    }
  );

  it.each(["missing", "inactive"] as const)(
    "disables a one-shot after a %s agent attempt without a retry timer",
    async (reason) => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "yoplai-once-unavailable-")
      );
      const alpha = agent("alpha", path.join(tmpDir, "alpha"));
      const config: GatewayConfig = {
        version: 3,
        agents: [alpha],
        extensions: { scheduler: { enabled: true } },
        sessions: { idleMinutes: 360 },
      };
      const ctx = context(config);
      setSchedulerContext(ctx);
      const scheduler = createScheduler();
      await scheduler.add("alpha", {
        name: "Once",
        schedule: { runAt: new Date(Date.now() + 60_000).toISOString() },
        payload: jobPayload({ message: "Run" }),
      });
      if (reason === "missing") ctx.getAgent = () => undefined;
      else ctx.isAgentActive = () => false;
      const [loaded] = (await scheduler.list("alpha")) as Array<{
        enabled: boolean;
        state?: { nextRunAtMs?: number };
      }>;
      loaded!.state!.nextRunAtMs = Date.now() - 1;
      await scheduler.runDueJobs();
      scheduler.armTimer();

      const [after] = (await scheduler.list("alpha")) as Array<{
        enabled: boolean;
        state?: { nextRunAtMs?: number };
      }>;
      expect(after?.enabled).toBe(false);
      expect(after?.state?.nextRunAtMs).toBeUndefined();
      expect((scheduler as unknown as SchedulerWithInternals).timer).toBeNull();
      const disk = JSON.parse(
        await fs.readFile(path.join(alpha.workspace, "cron/jobs.json"), "utf8")
      );
      expect(disk.jobs[0].enabled).toBe(false);
      await scheduler.runDueJobs();
      expect((scheduler as unknown as SchedulerWithInternals).timer).toBeNull();
      await scheduler.stop();
    }
  );

  it("runs a disabled job immediately without changing its next scheduled fire", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-scheduler-service-")
    );
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    const runAgent = vi.fn().mockResolvedValue({
      payloads: [{ text: "done" }],
      meta: { durationMs: 12, sessionId: "manual-session" },
    });
    const config: GatewayConfig = {
      version: 3,
      agents: [alpha],
      extensions: { scheduler: { enabled: true } },
      sessions: { idleMinutes: 360 },
    };
    setSchedulerContext(context(config, runAgent));
    const scheduler = createScheduler();
    const job = await scheduler.add("alpha", {
      name: "Digest",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ message: "Run" }),
    });
    const disabled = (await scheduler.update("alpha", job.id, {
      enabled: false,
    })) as {
      state?: { nextRunAtMs?: number };
    };
    const previousNextRunAtMs = disabled.state?.nextRunAtMs;

    const result = await scheduler.runNow("alpha", job.id);

    expect(result.status).toBe("ok");
    expect(result.sessionId).toBe("manual-session");
    expect(result.outputPath).toContain(path.join("cron", "output", job.id));
    await expect(fs.readFile(result.outputPath!, "utf8")).resolves.toContain(
      "done"
    );
    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "alpha",
        message: "Run",
        source: "scheduler",
        trace: expect.objectContaining({ surface: "scheduler" }),
      })
    );

    const [after] = (await scheduler.list("alpha")) as Array<{
      enabled?: boolean;
      state?: { nextRunAtMs?: number; lastStatus?: string };
    }>;
    expect(after?.enabled).toBe(false);
    expect(after?.state?.nextRunAtMs).toBe(previousNextRunAtMs);
    expect(after?.state?.lastStatus).toBe("ok");
  });

  it("passes a job's reasoning override as thinkLevel to runAgent", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-scheduler-service-")
    );
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    await fs.mkdir(path.join(alpha.workspace, "cron"), { recursive: true });
    await fs.writeFile(
      path.join(alpha.workspace, "cron/jobs.json"),
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: "job-1",
            name: "Digest",
            enabled: true,
            schedule: { cron: "0 8 * * *", tz: "UTC" },
            reasoning: "high",
            payload: jobPayload({ message: "Run" }),
          },
        ],
      })
    );
    const runAgent = vi.fn().mockResolvedValue({
      payloads: [{ text: "done" }],
      meta: { durationMs: 12, sessionId: "manual-session" },
    });
    const config: GatewayConfig = {
      version: 3,
      agents: [alpha],
      extensions: { scheduler: { enabled: true } },
      sessions: { idleMinutes: 360 },
    };
    setSchedulerContext(context(config, runAgent));
    const scheduler = createScheduler();

    await scheduler.runNow("alpha", "job-1");

    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "alpha",
        message: "Run",
        thinkLevel: "high",
      })
    );
  });

  it("rejects a second manual run while the same job is executing", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-scheduler-service-")
    );
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    let finishRun!: (value: unknown) => void;
    const runStarted = new Promise<void>((resolve) => {
      const runAgent = vi.fn(
        () =>
          new Promise((finish) => {
            finishRun = finish;
            resolve();
          })
      );
      const config: GatewayConfig = {
        version: 3,
        agents: [alpha],
        extensions: { scheduler: { enabled: true } },
        sessions: { idleMinutes: 360 },
      };
      setSchedulerContext(context(config, runAgent));
    });
    const scheduler = createScheduler();
    const job = await scheduler.add("alpha", {
      name: "Digest",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ message: "Run" }),
    });

    const firstRun = scheduler.runNow("alpha", job.id);
    await runStarted;

    await expect(scheduler.runNow("alpha", job.id)).rejects.toBeInstanceOf(
      ScheduleAlreadyRunningError
    );

    finishRun({
      payloads: [{ text: "done" }],
      meta: { durationMs: 1, sessionId: "s" },
    });
    await expect(firstRun).resolves.toMatchObject({ status: "ok" });
  });

  it("skips and reschedules a due scheduled fire that collides with a manual run", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-scheduler-service-")
    );
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    let finishRun!: (value: unknown) => void;
    const runStarted = new Promise<void>((resolve) => {
      const runAgent = vi.fn(
        () =>
          new Promise((finish) => {
            finishRun = finish;
            resolve();
          })
      );
      const config: GatewayConfig = {
        version: 3,
        agents: [alpha],
        extensions: { scheduler: { enabled: true } },
        sessions: { idleMinutes: 360 },
      };
      setSchedulerContext(context(config, runAgent));
    });
    const scheduler = createScheduler();
    const job = await scheduler.add("alpha", {
      name: "Digest",
      schedule: { cron: "* * * * *", tz: "UTC" },
      payload: jobPayload({ message: "Run" }),
    });
    const [loadedJob] = (await scheduler.list("alpha")) as Array<{
      state?: { nextRunAtMs?: number };
    }>;
    loadedJob!.state = { nextRunAtMs: Date.now() - 1 };

    const manualRun = scheduler.runNow("alpha", job.id);
    await runStarted;

    await (
      scheduler as unknown as { runDueJobs(): Promise<void> }
    ).runDueJobs();

    finishRun({
      payloads: [{ text: "done" }],
      meta: { durationMs: 1, sessionId: "s" },
    });
    await expect(manualRun).resolves.toMatchObject({ status: "ok" });

    const [after] = (await scheduler.list("alpha")) as Array<{
      state?: { nextRunAtMs?: number };
    }>;
    expect(after?.state?.nextRunAtMs).toBeGreaterThan(Date.now());
  });
});

describe("SchedulerService persistence and lifecycle", () => {
  let tmpDir: string | undefined;

  afterEach(async () => {
    await stopTestSchedulers();
    clearSchedulerContext();
    vi.restoreAllMocks();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("serializes saves for concurrent mutations of one agent", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-scheduler-save-"));
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    const config: GatewayConfig = {
      version: 3,
      agents: [alpha],
      extensions: { scheduler: { enabled: true } },
      sessions: { idleMinutes: 360 },
    };
    setSchedulerContext(context(config));
    const scheduler = createScheduler();
    await scheduler.list();

    let releaseFirst!: () => void;
    let activeSaves = 0;
    let maxActiveSaves = 0;
    const snapshots: string[][] = [];
    const saveAgentJobs = vi.fn(
      async (_agentId: string, jobs: Array<{ name: string }>) => {
        activeSaves++;
        maxActiveSaves = Math.max(maxActiveSaves, activeSaves);
        snapshots.push(jobs.map((job) => job.name));
        if (snapshots.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        activeSaves--;
      }
    );
    (
      scheduler as unknown as {
        jobStore: { saveAgentJobs: typeof saveAgentJobs };
      }
    ).jobStore = {
      saveAgentJobs,
    };

    const first = scheduler.add("alpha", {
      name: "First",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ message: "one" }),
    });
    await vi.waitFor(() => expect(saveAgentJobs).toHaveBeenCalledTimes(1));
    const second = scheduler.add("alpha", {
      name: "Second",
      schedule: { cron: "0 9 * * *", tz: "UTC" },
      payload: jobPayload({ message: "two" }),
    });

    await Promise.resolve();
    expect(maxActiveSaves).toBe(1);
    expect(saveAgentJobs).toHaveBeenCalledTimes(1);

    releaseFirst();
    await Promise.all([first, second]);

    expect(snapshots).toEqual([["First"], ["First", "Second"]]);
    expect(maxActiveSaves).toBe(1);
  });

  it("does not re-arm a timer after stop while a tick is pending", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-scheduler-stop-"));
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    const config: GatewayConfig = {
      version: 3,
      agents: [alpha],
      extensions: { scheduler: { enabled: true } },
      sessions: { idleMinutes: 360 },
    };
    setSchedulerContext(context(config));
    const scheduler = createScheduler();
    await scheduler.add("alpha", {
      name: "Future",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ message: "run" }),
    });

    let finishTick!: () => void;
    const internals = scheduler as unknown as SchedulerWithInternals;
    internals.runDueJobs = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishTick = resolve;
        })
    );

    const tick = internals.tick();
    await scheduler.stop();
    finishTick();
    await tick;

    expect(internals.timer).toBeNull();
  });
});

describe("SchedulerService distant deadlines", () => {
  it("caps early wakes without moving a one-shot deadline or running it early", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-scheduler-distant-"));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const timers = vi.fn(globalThis.setTimeout);
    vi.stubGlobal("setTimeout", timers);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    const runAgent = vi.fn(async () => ({
      payloads: [{ text: "Done" }], meta: { durationMs: 1, sessionId: "distant" },
    }));
    setSchedulerContext(context({
      version: 3, agents: [alpha], extensions: { scheduler: { enabled: true } },
      sessions: { idleMinutes: 360 },
    }, runAgent));
    const scheduler = createScheduler();
    const deadline = Date.parse("2026-03-02T00:00:00.000Z");
    try {
      await scheduler.add("alpha", {
        name: "In sixty days", schedule: { runAt: "2026-03-02T00:00:00.000Z" },
        payload: jobPayload({ message: "Due" }),
      });
      await scheduler.start();
      expect(timers.mock.calls.every(([, delay]) => Number(delay) <= 2_147_483_647)).toBe(true);
      expect(timers.mock.calls.at(-1)?.[1]).toBe(2_147_483_647);
      for (let wake = 0; wake < 2; wake++) {
        const armed = timers.mock.calls.length;
        await vi.advanceTimersByTimeAsync(2_147_483_647);
        await vi.waitFor(() => expect(timers.mock.calls.length).toBeGreaterThan(armed), { interval: 0 });
        const [waiting] = await scheduler.list("alpha") as Array<{ state?: { nextRunAtMs?: number } }>;
        expect(waiting?.state?.nextRunAtMs).toBe(deadline);
        expect(runAgent).not.toHaveBeenCalled();
      }
      expect(timers.mock.calls.at(-1)?.[1]).toBe(889_032_706);
      await vi.advanceTimersByTimeAsync(889_032_705);
      expect(runAgent).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(async () => {
        const [finished] = await scheduler.list("alpha") as Array<{
          state?: { lastStatus?: string; runningForMs?: number };
        }>;
        expect(finished?.state?.lastStatus).toBe("ok");
        expect(finished?.state?.runningForMs).toBeUndefined();
      }, { interval: 0 });
      expect(runAgent).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect(runAgent).toHaveBeenCalledOnce();
      expect(timers.mock.calls.every(([, delay]) => Number(delay) <= 2_147_483_647)).toBe(true);
    } finally {
      await stopTestSchedulers();
      clearSchedulerContext();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("SchedulerService timeout and loop isolation", () => {
  let tmpDir: string | undefined;

  afterEach(async () => {
    await stopTestSchedulers();
    clearSchedulerContext();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("times out a hung runAgent and marks the run error, then re-arms the timer", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-scheduler-timeout-")
    );
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));

    // runAgent never resolves — simulates a hung tool call
    const runAgent = vi.fn(() => new Promise<never>(() => {}));
    const config: GatewayConfig = {
      version: 3,
      agents: [alpha],
      extensions: { scheduler: { enabled: true, jobTimeoutMs: 500 } },
      sessions: { idleMinutes: 360 },
    };
    setSchedulerContext(context(config, runAgent));
    const scheduler = createScheduler();
    await scheduler.add("alpha", {
      name: "Hung",
      schedule: { cron: "* * * * *", tz: "UTC" },
      payload: jobPayload({ message: "Hang" }),
    });

    // Force the job to be due now
    const [loadedJob] = (await scheduler.list("alpha")) as Array<{
      state?: { nextRunAtMs?: number };
    }>;
    loadedJob!.state = { nextRunAtMs: Date.now() - 1 };

    const internals = scheduler as unknown as SchedulerWithInternals;

    // Drive tick() directly — its finally block must re-arm even after the hung job times out.
    const tickPromise = internals.tick();
    await vi.advanceTimersByTimeAsync(600);
    await tickPromise;

    // tick()'s finally block must have called armTimer(), setting a future timer.
    expect(internals.timer).not.toBeNull();

    // Job state should reflect the timeout error
    const [after] = (await scheduler.list("alpha")) as Array<{
      state?: { lastStatus?: string; lastError?: string; nextRunAtMs?: number };
    }>;
    expect(after?.state?.lastStatus).toBe("error");
    expect(after?.state?.lastError).toMatch(/timed out/i);
    expect(after?.state?.nextRunAtMs).toBeGreaterThan(Date.now());
  });

  it("a hung job does not block unrelated due jobs from running", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-scheduler-isolation-")
    );
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));
    const beta = agent("beta", path.join(tmpDir, "beta"));

    let betaFinished = false;
    const runAgent = vi.fn((args: { agentId: string }) => {
      if (args.agentId === "alpha") return new Promise<never>(() => {}); // hangs forever
      betaFinished = true;
      return Promise.resolve({
        payloads: [{ text: "beta done" }],
        meta: { durationMs: 1, sessionId: "beta-session" },
      });
    });

    const config: GatewayConfig = {
      version: 3,
      agents: [alpha, beta],
      extensions: { scheduler: { enabled: true, jobTimeoutMs: 500 } },
      sessions: { idleMinutes: 360 },
    };
    setSchedulerContext(context(config, runAgent));
    const scheduler = createScheduler();

    // Add one job per agent, both due now
    await scheduler.add("alpha", {
      name: "Hung",
      schedule: { cron: "* * * * *", tz: "UTC" },
      payload: jobPayload({ message: "Hang" }),
    });
    await scheduler.add("beta", {
      name: "Quick",
      schedule: { cron: "* * * * *", tz: "UTC" },
      payload: jobPayload({ message: "Go" }),
    });

    const jobs = (await scheduler.list()) as Array<{
      state?: { nextRunAtMs?: number };
    }>;
    for (const j of jobs) j.state = { nextRunAtMs: Date.now() - 1 };

    const internals = scheduler as unknown as SchedulerWithInternals;
    const tickPromise = internals.runDueJobs();
    await vi.advanceTimersByTimeAsync(600);
    await tickPromise;

    expect(betaFinished).toBe(true);

    const [, betaJob] = (await scheduler.list()) as Array<{
      state?: { lastStatus?: string };
    }>;
    expect(betaJob?.state?.lastStatus).toBe("ok");
  });

  it("abort signal is fired on runAgent when job times out", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-scheduler-abort-")
    );
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));

    let receivedSignal: AbortSignal | undefined;
    const runAgent = vi.fn((params: { signal?: AbortSignal }) => {
      receivedSignal = params.signal;
      return new Promise<never>(() => {}); // hangs forever
    });

    const config: GatewayConfig = {
      version: 3,
      agents: [alpha],
      extensions: { scheduler: { enabled: true, jobTimeoutMs: 20 } },
      sessions: { idleMinutes: 360 },
    };
    setSchedulerContext(context(config, runAgent));
    const scheduler = createScheduler();
    await scheduler.add("alpha", {
      name: "Hung",
      schedule: { cron: "* * * * *", tz: "UTC" },
      payload: jobPayload({ message: "Hang" }),
    });

    const [loadedJob] = (await scheduler.list("alpha")) as Array<{
      state?: { nextRunAtMs?: number };
    }>;
    loadedJob!.state = { nextRunAtMs: Date.now() - 1 };

    const internals = scheduler as unknown as SchedulerWithInternals;
    await internals.runDueJobs();

    // The abort signal passed to runAgent must have been aborted on timeout.
    expect(receivedSignal).toBeDefined();
    expect(receivedSignal!.aborted).toBe(true);
  });

  it("executingJobs stays populated after timeout until runAgent actually resolves, blocking overlap", async () => {
    // Real timers with a very short jobTimeoutMs to avoid fake-timer / I/O deadlocks.
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-scheduler-overlap-")
    );
    const alpha = agent("alpha", path.join(tmpDir, "alpha"));

    const rejectCallbacks: Array<(err: Error) => void> = [];
    const runAgent = vi.fn(
      () =>
        new Promise<never>((_, reject) => {
          rejectCallbacks.push(reject);
        })
    );

    const config: GatewayConfig = {
      version: 3,
      agents: [alpha],
      extensions: { scheduler: { enabled: true, jobTimeoutMs: 20 } },
      sessions: { idleMinutes: 360 },
    };
    setSchedulerContext(context(config, runAgent));
    const scheduler = createScheduler();
    await scheduler.add("alpha", {
      name: "Hung",
      schedule: { cron: "* * * * *", tz: "UTC" },
      payload: jobPayload({ message: "Hang" }),
    });

    const [loadedJob] = (await scheduler.list("alpha")) as Array<{
      state?: { nextRunAtMs?: number };
    }>;

    const internals = scheduler as unknown as SchedulerWithInternals;

    // First fire — job hangs and times out after 20ms.
    loadedJob!.state = { nextRunAtMs: Date.now() - 1 };
    await internals.runDueJobs();

    // runDueJobs has returned but the underlying runPromise (#1) is still pending.
    // executingJobs must still hold the key, blocking the next fire.
    loadedJob!.state!.nextRunAtMs = Date.now() - 1;
    await internals.runDueJobs();

    // Only one call to runAgent: the second fire was blocked by ScheduleAlreadyRunningError.
    expect(runAgent).toHaveBeenCalledTimes(1);

    // Simulate abort completing: the original run rejects.
    rejectCallbacks[0]!(new Error("aborted"));
    // Drain microtasks so runPromise.finally() clears executingJobs.
    await new Promise<void>((r) => setTimeout(r, 0));

    // Now executingJobs is clear — the next fire should start a fresh run.
    loadedJob!.state!.nextRunAtMs = Date.now() - 1;
    await internals.runDueJobs();

    expect(runAgent).toHaveBeenCalledTimes(2);

    // Clean up: reject run #2 so its promise settles before afterEach deletes tmpDir.
    if (rejectCallbacks[1]) rejectCallbacks[1](new Error("aborted"));
    await new Promise<void>((r) => setTimeout(r, 50));
  });
});

describe("SchedulerService script jobs", () => {
  let tmpDir: string | undefined;

  afterEach(async () => {
    await stopTestSchedulers();
    clearSchedulerContext();
    vi.restoreAllMocks();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function setup(script: string, runAgent = vi.fn()) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-scheduler-script-")
    );
    const workspace = path.join(tmpDir, "alpha");
    await fs.mkdir(path.join(workspace, "bin"), { recursive: true });
    await fs.writeFile(path.join(workspace, "bin", "gate.sh"), script, "utf8");
    const config: GatewayConfig = {
      version: 3,
      agents: [agent("alpha", workspace)],
      extensions: { scheduler: { enabled: true } },
      sessions: { idleMinutes: 360 },
    };
    const ctx = context(config, runAgent);
    setSchedulerContext(ctx);
    return { scheduler: createScheduler(), runAgent, workspace, ctx };
  }

  type JobState = {
    state?: {
      lastStatus?: string;
      lastError?: string;
      lastExitCode?: number;
      lastRunKind?: string;
      lastRunAtMs?: number;
    };
  };

  it("runs a sandboxed script-only job through the host runner and records its output", async () => {
    const { scheduler, ctx, runAgent } = await setup("exit 49\n");
    ctx.getAgent("alpha")!.sandbox = AgentSandboxConfigSchema.parse({ enabled: true });
    ctx.mintToolToken = () => ({ token: "fixture-token", gatewayUrl: "http://fixture.test", socketPath: "/run/yoplai/gateway.sock", revoke() {} });
    ctx.runAgentScript = async ({ agentId, env }) => ({
      stdout: `${agentId} ${env?.YOPLAI_TOOL_SOCKET}\n`, stderr: "", finalStdoutLine: "done",
    });
    const job = await scheduler.add("alpha", {
      name: "Sandbox check", schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", noAgent: true }),
    });

    const result = await scheduler.runNow("alpha", job.id);
    expect(result.status).toBe("ok");
    expect(await fs.readFile(result.outputPath!, "utf8")).toContain("alpha /run/yoplai/gateway.sock");
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("reports an unavailable sandbox runner without running the script on the host", async () => {
    const { scheduler, ctx } = await setup("echo unexpected-host-output\n");
    ctx.getAgent("alpha")!.sandbox = AgentSandboxConfigSchema.parse({ enabled: true });
    const job = await scheduler.add("alpha", {
      name: "Sandbox check", schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", noAgent: true }),
    });

    expect(await scheduler.runNow("alpha", job.id)).toMatchObject({
      status: "error", error: "Sandbox script runner is unavailable",
    });
  });

  it("honors the sandbox runner's final gate line", async () => {
    const { scheduler, ctx, runAgent } = await setup("exit 49\n");
    ctx.getAgent("alpha")!.sandbox = AgentSandboxConfigSchema.parse({ enabled: true });
    ctx.runAgentScript = async () => ({
      stdout: "fixture evaluated\n[output truncated]", stderr: "", finalStdoutLine: '{"wakeAgent":false}',
    });
    const job = await scheduler.add("alpha", {
      name: "Sandbox gate", schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", message: "Check" }),
    });

    expect(await scheduler.runNow("alpha", job.id)).toMatchObject({ status: "ok" });
    expect(await scheduler.list("alpha")).toMatchObject([{ state: { lastRunKind: "silent_tick" } }]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it.each(["owner", "team"] as const)("gives %s scripts a fresh tool identity until the script settles without monitoring", async (credentialMode) => {
    const { scheduler, ctx } = await setup("echo done\n");
    const revoke = vi.fn();
    ctx.mintToolToken = vi.fn(() => ({ token: "script-token", gatewayUrl: "http://127.0.0.1:4010", revoke }));
    let finish!: (result: scriptRunner.RunScriptResult) => void;
    const runner = vi.spyOn(scriptRunner, "runScript").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const job = await scheduler.add("alpha", {
      name: "Tool script", credentialMode,
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", noAgent: true, sessionId: "pinned-real-session" }),
    }, "alice");
    const execution = scheduler.runNow("alpha", job.id);
    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce());
    const input = vi.mocked(ctx.mintToolToken).mock.calls[0]?.[0];
    expect(input).toEqual({ agentId: "alpha", userId: credentialMode === "owner" ? "alice" : undefined,
      sessionId: expect.stringMatching(new RegExp(`^scheduler:${job.id}:`)), runId: expect.any(String) });
    expect(runner).toHaveBeenCalledWith(expect.objectContaining({ env: {
      YOPLAI_TOOL_URL: "http://127.0.0.1:4010", YOPLAI_TOOL_TOKEN: "script-token", YOPLAI_AGENT_ID: "alpha",
      YOPLAI_SESSION_ID: input!.sessionId, YOPLAI_RUN_ID: input!.runId,
    } }));
    expect(input!.sessionId).not.toBe("pinned-real-session");
    expect(revoke).not.toHaveBeenCalled();
    finish({ stdout: "done\n", stderr: "", finalStdoutLine: "done" });
    expect((await execution).status).toBe("ok");
    expect(revoke).toHaveBeenCalledOnce();
    expect(await scheduler.listRuns("alpha", job.id)).toEqual([]);
  });

  it.each([0, 3])("redacts an echoed tool token from records, files, deliveries and logs on exit %s", async (exitCode) => {
    const { scheduler, ctx } = await setup(`printf '%s %s\\n' "$YOPLAI_TOOL_TOKEN" "$YOPLAI_TOOL_TOKEN"\nprintf '%s\\n' "$YOPLAI_TOOL_TOKEN" >&2\nexit ${exitCode}\n`);
    ctx.getConfig().enableCronMonitoring = true;
    const revoke = vi.fn();
    ctx.mintToolToken = vi.fn(() => ({ token: "echoed-secret-token", gatewayUrl: "http://127.0.0.1:4010", revoke }));
    const sink = vi.fn(async () => {});
    ctx.getDeliverySink = () => sink;
    const job = await scheduler.add("alpha", {
      name: "Echo", schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", noAgent: true }), deliver: [{ target: "fixture", channel: "test" }],
    });
    const result = await scheduler.runNow("alpha", job.id);
    expect(result.status).toBe(exitCode === 0 ? "ok" : "error");
    const [record] = await scheduler.listRuns("alpha", job.id);
    expect(record?.gateOutput).toContain("[redacted] [redacted]");
    const output = await fs.readFile(result.outputPath!, "utf8");
    expect(output).toContain("[redacted] [redacted]");
    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("[redacted] [redacted]") }));
    const logs = [ctx.logger.info, ctx.logger.warn, ctx.logger.error].flatMap((logger) => vi.mocked(logger).mock.calls);
    expect(JSON.stringify({ result, record, output, deliveries: sink.mock.calls, logs })).not.toContain("echoed-secret-token");
    if (exitCode !== 0) {
      expect(result.error).toContain("[redacted]");
      expect(ctx.logger.error).toHaveBeenCalledWith("[scheduler] job failed", "script failed (exit 3)", expect.objectContaining({ stderrTail: "[redacted]" }));
    }
    expect(revoke).toHaveBeenCalledOnce();
  });

  it.each(["timeout", "spawn"] as const)("revokes script tokens on %s and lets the next run progress", async (reason) => {
    const { scheduler, ctx } = await setup('echo ready > gate.ready\necho "$YOPLAI_TOOL_TOKEN" >&2\nsleep 60\n');
    const revoke = vi.fn();
    ctx.mintToolToken = vi.fn(() => ({ token: "failed-script-token", gatewayUrl: "http://127.0.0.1:4010", revoke }));
    const job = await scheduler.add("alpha", {
      // Allow real shell startup under load before exercising its timeout.
      name: "Failure", schedule: { cron: "0 8 * * *", tz: "UTC" }, timeoutMs: 2000,
      payload: jobPayload({ script: reason === "spawn" ? "missing.sh" : "bin/gate.sh", noAgent: true }),
    });
    const execution = scheduler.runNow("alpha", job.id);
    if (reason === "timeout") {
      await vi.waitFor(async () => expect(await fs.readFile(path.join(ctx.getAgent("alpha")!.workspace, "gate.ready"), "utf8")).toBe("ready\n"), { timeout: 5000 });
    }
    const result = await execution;
    expect(result.status).toBe("error");
    expect(revoke).toHaveBeenCalledOnce();
    expect(ctx.logger.error).toHaveBeenCalledWith("[scheduler] job failed", expect.any(String), expect.objectContaining({ reason }));
    expect(JSON.stringify({ result, logs: vi.mocked(ctx.logger.error).mock.calls })).not.toContain("failed-script-token");
    await scheduler.update("alpha", job.id, { timeoutMs: 5000, payload: jobPayload({ script: "bin/gate.sh", noAgent: true }) });
    await fs.writeFile(path.join(ctx.getAgent("alpha")!.workspace, "bin/gate.sh"), "echo recovered\n");
    expect((await scheduler.runNow("alpha", job.id)).status).toBe("ok");
    expect(revoke).toHaveBeenCalledTimes(2);
  }, 10_000);

  it("keeps the script env unchanged when the host offers no tool tokens", async () => {
    const { scheduler } = await setup("echo done\n");
    const runner = vi.spyOn(scriptRunner, "runScript");
    const job = await scheduler.add("alpha", { name: "Legacy", schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", noAgent: true }) });
    expect((await scheduler.runNow("alpha", job.id)).status).toBe("ok");
    expect(runner.mock.calls[0]?.[0]).not.toHaveProperty("env");
  });

  it("redacts the final gate line before passing its context to the agent", async () => {
    const runAgent = vi.fn(async () => ({ payloads: [], meta: { durationMs: 1, sessionId: "agent-session" } }));
    const { scheduler, ctx } = await setup('printf \'{"wakeAgent":true,"context":"%s"}\\n\' "$YOPLAI_TOOL_TOKEN"\n', runAgent);
    ctx.mintToolToken = () => ({ token: "gate-tool-token", gatewayUrl: "http://127.0.0.1:4010", revoke: vi.fn() });
    const job = await scheduler.add("alpha", { name: "Gate", schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", message: "Check" }) });
    expect((await scheduler.runNow("alpha", job.id)).status).toBe("ok");
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ message: 'Check\n\nGate context:\n"[redacted]"' }));
  });

  it("runs a script-only job to completion without ever calling runAgent", async () => {
    const { scheduler, runAgent } = await setup("echo rotated\n");
    const job = await scheduler.add("alpha", {
      name: "Rotate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", noAgent: true }),
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(runAgent).not.toHaveBeenCalled();
    expect(result.status).toBe("ok");
    expect(result.sessionId).toBeUndefined();
    const content = await fs.readFile(result.outputPath!, "utf8");
    expect(content).toContain("**Status:** ok");
    expect(content).not.toContain("## Prompt");
    expect(content).toContain("## Response\n\nrotated");

    const [after] = (await scheduler.list("alpha")) as JobState[];
    expect(after?.state?.lastStatus).toBe("ok");
    expect(after?.state?.lastRunKind).toBe("script_only");
  });

  it("records a silent tick without calling runAgent", async () => {
    const { scheduler, runAgent } = await setup(
      "echo '{\"wakeAgent\":false}'\n"
    );
    const job = await scheduler.add("alpha", {
      name: "Gate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", message: "Digest" }),
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(runAgent).not.toHaveBeenCalled();
    expect(result.status).toBe("ok");
    const content = await fs.readFile(result.outputPath!, "utf8");
    expect(content).toContain("**Status:** ok (silent tick)");
    expect(content).toContain("## Response\n\nsilent tick");

    const [after] = (await scheduler.list("alpha")) as JobState[];
    expect(after?.state?.lastRunKind).toBe("silent_tick");
  });

  it.each([true, false])("ignores webhook session controls while honoring wakeAgent=%s", async (wakeAgent) => {
    const runAgent = vi.fn().mockResolvedValue({
      payloads: [], meta: { durationMs: 0, sessionId: "scheduled-session" },
    });
    const { scheduler, ctx } = await setup(
      `echo '${JSON.stringify({ wakeAgent, sessionScope: "external-session", abort: true, context: { count: 2 } })}'\n`,
      runAgent
    );
    const abortRun = vi.fn().mockResolvedValue(true);
    ctx.abortRun = abortRun;
    const job = await scheduler.add("alpha", {
      name: "Gate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", message: "Digest", sessionId: "scheduled-session" }),
    });
    expect((await scheduler.runNow("alpha", job.id)).status).toBe("ok");
    expect(abortRun).not.toHaveBeenCalled();
    if (wakeAgent) {
      expect(runAgent).toHaveBeenCalledOnce();
      expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: "scheduled-session", message: 'Digest\n\nGate context:\n{"count":2}',
      }));
    } else {
      expect(runAgent).not.toHaveBeenCalled();
    }
  });

  it("wakes the agent with the gate context appended to the message", async () => {
    const runAgent = vi.fn().mockResolvedValue({
      payloads: [{ text: "Two new rows." }],
      meta: { durationMs: 3, sessionId: "gated-session" },
    });
    const { scheduler } = await setup(
      'echo \'{"wakeAgent":true,"context":{"count":2}}\'\n',
      runAgent
    );
    const job = await scheduler.add("alpha", {
      name: "Gate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", message: "Digest" }),
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Digest\n\nGate context:\n{"count":2}',
      })
    );
    expect(result.status).toBe("ok");
    expect(result.sessionId).toBe("gated-session");
    const content = await fs.readFile(result.outputPath!, "utf8");
    expect(content).toContain("**Status:** woke agent");
    expect(content).toContain("## Prompt\n\nDigest");
    expect(content).toContain('## Gate Output\n\n{"wakeAgent":true');
    expect(content).toContain("## Response\n\nTwo new rows.");

    const [after] = (await scheduler.list("alpha")) as JobState[];
    expect(after?.state?.lastRunKind).toBe("woke_agent");
  });

  it("records a script failure mechanically and never invokes the agent", async () => {
    const { scheduler, runAgent } = await setup("echo boom >&2\nexit 3\n");
    const job = await scheduler.add("alpha", {
      name: "Gate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", message: "Digest" }),
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(runAgent).not.toHaveBeenCalled();
    expect(result.status).toBe("error");
    expect(result.error).toContain("script failed (exit 3)");
    const content = await fs.readFile(result.outputPath!, "utf8");
    expect(content).toContain("**Status:** script failed (exit 3)");
    expect(content).toContain("exit_code: 3");
    expect(content).toContain("boom");

    const [after] = (await scheduler.list("alpha")) as JobState[];
    expect(after?.state?.lastStatus).toBe("error");
    expect(after?.state?.lastExitCode).toBe(3);
  });

  it("skips the output file for a quiet uneventful run but still updates state", async () => {
    const { scheduler } = await setup("exit 0\n");
    const job = await scheduler.add("alpha", {
      name: "Quiet",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({
        script: "bin/gate.sh",
        noAgent: true,
        quietOutput: true,
      }),
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(result.status).toBe("ok");
    expect(result.outputPath).toBeUndefined();
    await expect(
      fs.readdir(path.join(tmpDir!, "alpha", "cron", "output", job.id))
    ).rejects.toThrow();

    const [after] = (await scheduler.list("alpha")) as JobState[];
    expect(after?.state?.lastStatus).toBe("ok");
    expect(after?.state?.lastRunKind).toBe("script_only");
    expect(after?.state?.lastRunAtMs).toBeGreaterThan(0);
  });

  it("still writes the output file for a quiet job whose script fails", async () => {
    const { scheduler } = await setup("exit 1\n");
    const job = await scheduler.add("alpha", {
      name: "Quiet",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({
        script: "bin/gate.sh",
        noAgent: true,
        quietOutput: true,
      }),
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(result.status).toBe("error");
    expect(result.outputPath).toBeDefined();
    await expect(fs.readFile(result.outputPath!, "utf8")).resolves.toContain(
      "**Status:** script failed (exit 1)"
    );
  });
});

describe("SchedulerService delivery", () => {
  let tmpDir: string | undefined;

  afterEach(async () => {
    await stopTestSchedulers();
    clearSchedulerContext();
    vi.restoreAllMocks();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  type Delivered = { destination: unknown; text: string };

  function recordingSink(delivered: Delivered[]): DeliverySink {
    return async ({ destination, text }) => {
      delivered.push({ destination, text });
    };
  }

  async function setup(options: {
    script?: string;
    runAgent?: ReturnType<typeof vi.fn>;
    sinks: Record<string, DeliverySink>;
  }) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "yoplai-scheduler-deliver-")
    );
    const workspace = path.join(tmpDir, "alpha");
    await fs.mkdir(path.join(workspace, "bin"), { recursive: true });
    if (options.script) {
      await fs.writeFile(
        path.join(workspace, "bin", "gate.sh"),
        options.script,
        "utf8"
      );
    }
    const config: GatewayConfig = {
      version: 3,
      agents: [agent("alpha", workspace)],
      extensions: { scheduler: { enabled: true } },
      sessions: { idleMinutes: 360 },
    };
    const runAgent =
      options.runAgent ??
      vi.fn().mockResolvedValue({
        payloads: [{ text: "Two new rows." }],
        meta: { durationMs: 3, sessionId: "s" },
      });
    setSchedulerContext(context(config, runAgent, options.sinks));
    return { scheduler: createScheduler(), runAgent };
  }

  type JobDeliveryState = {
    state?: {
      lastStatus?: string;
      lastDelivery?: Array<{ target: string; ok: boolean; error?: string }>;
    };
  };

  it("delivers an agent job's response to every configured target", async () => {
    const delivered: Delivered[] = [];
    const { scheduler } = await setup({
      sinks: { slack: recordingSink(delivered) },
    });
    const job = await scheduler.add("alpha", {
      name: "Digest",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ message: "Run" }),
      deliver: [{ target: "slack", channel: "C0123" }],
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(delivered).toEqual([
      {
        destination: { channel: "C0123", user: undefined },
        text: "Two new rows.",
      },
    ]);
    await expect(fs.readFile(result.outputPath!, "utf8")).resolves.toContain(
      "## Delivery\n\n- slack: delivered"
    );
    const [after] = (await scheduler.list("alpha")) as JobDeliveryState[];
    expect(after?.state?.lastDelivery).toEqual([{ target: "slack", ok: true }]);
  });

  it("delivers a script-only job's stdout but stays silent on empty stdout", async () => {
    const delivered: Delivered[] = [];
    const { scheduler } = await setup({
      script: "exit 0\n",
      sinks: { slack: recordingSink(delivered) },
    });
    const job = await scheduler.add("alpha", {
      name: "Rotate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", noAgent: true }),
      deliver: [{ target: "slack", channel: "C0123" }],
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(result.status).toBe("ok");
    expect(delivered).toEqual([]);
    await expect(
      fs.readFile(result.outputPath!, "utf8")
    ).resolves.not.toContain("## Delivery");
  });

  it("delivers a script-only job's trimmed stdout", async () => {
    const delivered: Delivered[] = [];
    const { scheduler } = await setup({
      script: "echo rotated\n",
      sinks: { telegram: recordingSink(delivered) },
    });
    const job = await scheduler.add("alpha", {
      name: "Rotate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", noAgent: true }),
      deliver: [{ target: "telegram", user: "12345" }],
    });

    await scheduler.runNow("alpha", job.id);

    expect(delivered).toEqual([
      { destination: { channel: undefined, user: "12345" }, text: "rotated" },
    ]);
  });

  it("delivers nothing on a silent tick", async () => {
    const delivered: Delivered[] = [];
    const { scheduler, runAgent } = await setup({
      script: "echo '{\"wakeAgent\":false}'\n",
      sinks: { slack: recordingSink(delivered) },
    });
    const job = await scheduler.add("alpha", {
      name: "Gate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", message: "Digest" }),
      deliver: [{ target: "slack", channel: "C0123" }],
    });

    await scheduler.runNow("alpha", job.id);

    expect(runAgent).not.toHaveBeenCalled();
    expect(delivered).toEqual([]);
  });

  it("delivers the agent's response when the gate woke it", async () => {
    const delivered: Delivered[] = [];
    const { scheduler } = await setup({
      script: 'echo \'{"wakeAgent":true,"context":{"count":2}}\'\n',
      sinks: { slack: recordingSink(delivered) },
    });
    const job = await scheduler.add("alpha", {
      name: "Gate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", message: "Digest" }),
      deliver: [{ target: "slack", channel: "C0123" }],
    });

    await scheduler.runNow("alpha", job.id);

    expect(delivered.map((entry) => entry.text)).toEqual(["Two new rows."]);
  });

  it("always delivers an alert when the script fails", async () => {
    const delivered: Delivered[] = [];
    const { scheduler } = await setup({
      script: "echo boom >&2\nexit 3\n",
      sinks: { slack: recordingSink(delivered) },
    });
    const job = await scheduler.add("alpha", {
      name: "Rotate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", noAgent: true }),
      deliver: [{ target: "slack", channel: "C0123" }],
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(result.status).toBe("error");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toContain('Cron job "Rotate" failed:');
    expect(delivered[0]!.text).toContain("script failed (exit 3)");
  });

  it("delivers an alert even when quietOutput skipped the output file", async () => {
    const delivered: Delivered[] = [];
    const { scheduler } = await setup({
      script: "exit 4\n",
      sinks: { slack: recordingSink(delivered) },
    });
    const job = await scheduler.add("alpha", {
      name: "Quiet",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({
        script: "bin/gate.sh",
        noAgent: true,
        quietOutput: true,
      }),
      deliver: [{ target: "slack", channel: "C0123" }],
    });

    await scheduler.runNow("alpha", job.id);

    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toContain("script failed (exit 4)");
  });

  it("keeps the run ok and records a warning for an unregistered target", async () => {
    const { scheduler } = await setup({ sinks: {} });
    const job = await scheduler.add("alpha", {
      name: "Digest",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ message: "Run" }),
      deliver: [{ target: "irc", channel: "#ops" }],
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(result.status).toBe("ok");
    await expect(fs.readFile(result.outputPath!, "utf8")).resolves.toContain(
      '- irc: warning: no delivery sink registered for "irc"'
    );
    const [after] = (await scheduler.list("alpha")) as JobDeliveryState[];
    expect(after?.state?.lastStatus).toBe("ok");
    expect(after?.state?.lastDelivery).toEqual([
      {
        target: "irc",
        ok: false,
        error: 'no delivery sink registered for "irc"',
      },
    ]);
  });

  it("a throwing sink is a warning and does not block the other targets", async () => {
    const delivered: Delivered[] = [];
    const { scheduler } = await setup({
      sinks: {
        slack: async () => {
          throw new Error("missing scope");
        },
        telegram: recordingSink(delivered),
      },
    });
    const job = await scheduler.add("alpha", {
      name: "Digest",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ message: "Run" }),
      deliver: [
        { target: "slack", channel: "C0123" },
        { target: "telegram", user: "12345" },
      ],
    });

    const result = await scheduler.runNow("alpha", job.id);

    expect(result.status).toBe("ok");
    expect(delivered).toHaveLength(1);
    const content = await fs.readFile(result.outputPath!, "utf8");
    expect(content).toContain("- slack: warning: missing scope");
    expect(content).toContain("- telegram: delivered");
  });

  function blockingSink(): {
    sink: DeliverySink;
    entered: Promise<void>;
    release: () => void;
  } {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      sink: async () => {
        enter();
        await blocked;
      },
      entered,
      release,
    };
  }

  // Delivery is a network call that runs after the run itself resolved; if the
  // overlap guard were released before it, another fire path would start a
  // second copy of the same job while the first is still delivering.
  it("holds the overlap guard while a script-only job is still delivering", async () => {
    const slack = blockingSink();
    const { scheduler } = await setup({
      script: "echo rotated\n",
      sinks: { slack: slack.sink },
    });
    const job = await scheduler.add("alpha", {
      name: "Rotate",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ script: "bin/gate.sh", noAgent: true }),
      deliver: [{ target: "slack", channel: "C0123" }],
    });

    const firstRun = scheduler.runNow("alpha", job.id);
    await slack.entered;

    await expect(scheduler.runNow("alpha", job.id)).rejects.toBeInstanceOf(
      ScheduleAlreadyRunningError
    );

    slack.release();
    await expect(firstRun).resolves.toMatchObject({ status: "ok" });
  });

  it("holds the overlap guard while an agent job is still delivering", async () => {
    const slack = blockingSink();
    const { scheduler, runAgent } = await setup({
      sinks: { slack: slack.sink },
    });
    const job = await scheduler.add("alpha", {
      name: "Digest",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ message: "Run" }),
      deliver: [{ target: "slack", channel: "C0123" }],
    });

    const firstRun = scheduler.runNow("alpha", job.id);
    await slack.entered;

    await expect(scheduler.runNow("alpha", job.id)).rejects.toBeInstanceOf(
      ScheduleAlreadyRunningError
    );
    expect(runAgent).toHaveBeenCalledTimes(1);

    slack.release();
    await expect(firstRun).resolves.toMatchObject({ status: "ok" });
  });

  // A failed output write used to escape completeRun before the reschedule, so
  // nextRunAtMs stayed in the past and every tick re-fired and re-delivered.
  it("reschedules after a failed output write instead of re-delivering forever", async () => {
    const delivered: Delivered[] = [];
    const { scheduler } = await setup({
      sinks: { slack: recordingSink(delivered) },
    });
    // Make the run output undeliverable to disk: a file where cron/output goes.
    const cronDir = path.join(tmpDir!, "alpha", "cron");
    await fs.mkdir(cronDir, { recursive: true });
    await fs.writeFile(path.join(cronDir, "output"), "not a dir", "utf8");
    await scheduler.add("alpha", {
      name: "Digest",
      schedule: { cron: "* * * * *", tz: "UTC" },
      payload: jobPayload({ message: "Run" }),
      deliver: [{ target: "slack", channel: "C0123" }],
    });
    const [loaded] = (await scheduler.list("alpha")) as Array<{
      state?: { nextRunAtMs?: number };
    }>;
    loaded!.state!.nextRunAtMs = Date.now() - 1;

    const internals = scheduler as unknown as { runDueJobs(): Promise<void> };
    await internals.runDueJobs();
    await internals.runDueJobs();

    expect(delivered).toHaveLength(1);
    const [after] = (await scheduler.list("alpha")) as Array<{
      state?: { nextRunAtMs?: number };
    }>;
    expect(after?.state?.nextRunAtMs).toBeGreaterThan(Date.now());
  });

  it("truncates an oversized response before delivering it", async () => {
    const delivered: Delivered[] = [];
    const runAgent = vi.fn().mockResolvedValue({
      payloads: [{ text: "x".repeat(10_000) }],
      meta: { durationMs: 3, sessionId: "s" },
    });
    const { scheduler } = await setup({
      runAgent,
      sinks: { slack: recordingSink(delivered) },
    });
    const job = await scheduler.add("alpha", {
      name: "Digest",
      schedule: { cron: "0 8 * * *", tz: "UTC" },
      payload: jobPayload({ message: "Run" }),
      deliver: [{ target: "slack", channel: "C0123" }],
    });

    await scheduler.runNow("alpha", job.id);

    expect(delivered[0]!.text).toHaveLength(MAX_DELIVERY_CHARS);
    expect(delivered[0]!.text.endsWith("\n[truncated]")).toBe(true);
  });
});
