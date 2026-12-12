import crypto from "node:crypto";
import type {
  AgentConfig,
  ScheduleJob,
  ScheduleRun,
  ScheduleRunTrace,
  CreateScheduleRequest,
  UpdateScheduleRequest,
  ExtensionContext,
  RunAgentParams,
  StreamEvent,
  CredentialConnectHints,
} from "@yoplai/shared";
import { DEVICE_OFFLINE_CALL_TEXT, resolveWebBaseUrl } from "@yoplai/shared";
import { deliverRunResult, deliveryText, withDeliveryTimeout, type DeliveryOutcome } from "./deliver.js";
import { PerAgentScheduleStore, type ScheduleStore } from "./store.js";
import { computeNextRunAtMs } from "./schedule.js";
import {
  formatScheduleForOutput,
  latestAssistantText,
  writeCronRunOutput,
} from "./output.js";
import {
  parseWakeAgent,
  ScriptExecutionError,
  runScript,
  terminateRunningScripts,
  type RunScriptResult,
} from "./script.js";

const CREDENTIAL_REFUSAL_PAUSE_THRESHOLD = 3;
const warnedOverrides = new Set<string>();

const DEFAULT_JOB_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

/** The error text of a job that needs the device when the device is not connected. */
export const DEVICE_OFFLINE_JOB_TEXT =
  "This job needs the device of the user, and the device is not connected. The job did not run.";
const DEVICE_DROPPED_JOB_TEXT = "The device of the user went offline during the job. The job stopped.";
const DEVICE_OFFLINE_CODE = "device_offline";

type CredentialRefusal = CredentialConnectHints & { integration: string };

function credentialError(event: StreamEvent): CredentialRefusal | undefined {
  if (event.type !== "tool_result") return undefined;
  try {
    const result = JSON.parse(event.content) as { error?: string; connected?: boolean; reason?: string; provider?: string; message?: string; displayName?: string; server?: string };
    const refused = result.error === "oauth_connection_required" || result.error === "extension_credentials_required" ||
      (result.connected === false && ["needs_reconnect", "not_connected", "expired", "revoked", "wrong_account", "insufficient_scope", "provider_not_configured"].includes(result.reason ?? ""));
    if (!refused) return undefined;
    const displayName = result.displayName ?? result.message?.match(/\[Configure ([^\]]+)\]/)?.[1];
    const integration = displayName ?? (result.provider === "mcp" ? result.server : result.provider) ??
      result.message?.match(/personal ([\w-]+) account/)?.[1] ??
      event.name.match(/^mcp__(.+?)__/u)?.[1] ?? event.name.split(/[._]/)[0] ?? "integration";
    return { integration, toolName: event.name, provider: result.provider, displayName };
  } catch {
    return undefined;
  }
}

/** A job with no agent run has no device tools, so the flag cannot work with it. */
function assertDeviceJobValid(
  requiresDevice: boolean | undefined,
  noAgent: boolean | undefined,
  multiUser: boolean,
  credentialMode: "owner" | "team" | undefined
): void {
  if (!requiresDevice) return;
  if (noAgent) {
    throw new Error("requiresDevice cannot be used with noAgent. A script-only job has no agent run, so it has no device tools.");
  }
  if (multiUser && credentialMode !== "owner") {
    throw new Error("requiresDevice needs credentialMode owner on a multi-user gateway. A team job has no user, so it cannot match a device.");
  }
}

/** True for the result of a device tool that found no device. */
function isDeviceOfflineResult(event: StreamEvent): boolean {
  return event.type === "tool_result" && event.isError && /^device_(read|write|edit|bash)$/.test(event.name) &&
    event.content.includes(DEVICE_OFFLINE_CALL_TEXT);
}

type SchedulerRunKind = "script_only" | "silent_tick" | "woke_agent";

type SchedulerState = {
  nextRunAtMs?: number;
  lastRunAtMs?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
  /** Machine-readable reason of the last error, for example `device_offline`. */
  lastErrorCode?: string;
  lastExitCode?: number;
  lastRunKind?: SchedulerRunKind;
  /** Per-target delivery outcomes of the last run; absent when nothing was pushed. */
  lastDelivery?: DeliveryOutcome[];
  runningForMs?: number;
};

export type SchedulerRunResult = {
  job: ScheduleJob;
  status: "ok" | "error" | "skipped" | "accepted";
  firedAt: string;
  finishedAt: string;
  sessionId?: string;
  outputPath?: string;
  error?: string;
  errorCode?: string;
};

type JobWithState = ScheduleJob & {
  state?: SchedulerState;
  timeoutMs?: number;
};

type DetachedRun = { sessionId: string; previousNextRunAtMs?: number; runId?: string };

type CompleteRunInput = {
  ledgerRun?: ScheduleRun;
  payload: ScheduleJob["payload"];
  job: JobWithState;
  scheduledRunAt?: string;
  agent: AgentConfig;
  workspaceDir: string;
  model: { provider: string; model: string };
  firedAt: Date;
  sessionId?: string;
  status: "ok" | "error";
  statusLabel: string;
  runKind?: SchedulerRunKind;
  exitCode?: number;
  prompt?: string;
  response?: string;
  gateOutput?: string;
  error?: unknown;
  errorMessage?: string;
  errorCode?: string;
  credentialRefused?: CredentialRefusal;
  durable?: boolean;
};

let schedulerCtx: ExtensionContext | null = null;

/** The job of an update does not exist. The route answers 404. */
export class ScheduleNotFoundError extends Error {
  constructor(agentId: string, id: string) {
    super(`Schedule not found: ${agentId}/${id}`);
    this.name = "ScheduleNotFoundError";
  }
}

/** A job cannot take owner credentials with no authenticated requester. The route answers with a safe 403. */
export class OwnerIdentityRequiredError extends Error {
  constructor() {
    super("Owner credentials require an authenticated user");
    this.name = "OwnerIdentityRequiredError";
  }
}

export class ScheduleAlreadyRunningError extends Error {
  constructor(agentId: string, id: string) {
    super(`Schedule already running: ${agentId}/${id}`);
    this.name = "ScheduleAlreadyRunningError";
  }
}

function uuidv7(): string {
  const bytes = crypto.randomBytes(16);
  const ts = Date.now();
  bytes[0] = (ts / 2 ** 40) & 0xff;
  bytes[1] = (ts / 2 ** 32) & 0xff;
  bytes[2] = (ts >>> 24) & 0xff;
  bytes[3] = (ts >>> 16) & 0xff;
  bytes[4] = (ts >>> 8) & 0xff;
  bytes[5] = ts & 0xff;
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Pulls the exit code back out of a `runScript` failure message so the run is
 * recorded mechanically instead of from an LLM self-report.
 */
function parseScriptExitCode(message: string | undefined): number | undefined {
  const match = /^script failed \(exit (-?\d+)\)/.exec(message ?? "");
  return match ? Number(match[1]) : undefined;
}

function errorStatusLabel(message: string | undefined): string {
  const firstLine = message?.split("\n")[0] ?? "";
  return firstLine.startsWith("script failed (exit ") ? firstLine : "error";
}

export function hasSchedulerContext(): boolean {
  return schedulerCtx !== null;
}

export function getSchedulerContext(): ExtensionContext {
  if (!schedulerCtx) {
    throw new Error("Scheduler context not initialized");
  }
  return schedulerCtx;
}

export function setSchedulerContext(ctx: ExtensionContext): void {
  schedulerCtx = ctx;
}

export function clearSchedulerContext(): void {
  schedulerCtx = null;
  instance = null;
}

export class SchedulerService {
  private store: ScheduleStore = { version: 1, jobs: [] };
  private jobStore: PerAgentScheduleStore;
  private timer: NodeJS.Timeout | null = null;
  private loaded = false;
  private stopped = false;
  private agentSaveChains = new Map<string, Promise<void>>();
  private executingJobs = new Set<string>();
  private runningJobStartedAtMs = new Map<string, number>();
  private executingJobControllers = new Map<string, AbortController>();
  private skippedScheduledFireKeys = new Set<string>();

  constructor() {
    const ctx = getSchedulerContext();
    this.jobStore = new PerAgentScheduleStore(
      ctx.getAgents(),
      (agent) => ctx.resolveWorkspaceDir(agent),
      ctx.getDataDir(),
      (message) => ctx.logger.warn(message)
    );
  }

  async start() {
    this.stopped = false;
    await this.load();
    await this.jobStore.reconcileRunningRuns();
    const config = getSchedulerContext().getConfig();
    if (config.extensions?.scheduler?.enabled === false) {
      console.log("[scheduler] Disabled");
      return;
    }

    this.recomputeNextRuns();
    this.armTimer();
    console.log(`[scheduler] Started with ${this.store.jobs.length} job(s)`);
  }

  async stop() {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // Script children are detached, so without this a shutdown mid-run leaves
    // them running with no timeout left to enforce and a second copy spawning
    // when the gateway comes back.
    try {
      await terminateRunningScripts();
    } finally {
      // Finish pending persistence before a restart can load the job files.
      await Promise.all(this.agentSaveChains.values());
    }
    console.log("[scheduler] Stopped");
  }

  async refreshFromDisk() {
    const ctx = getSchedulerContext();
    this.jobStore = new PerAgentScheduleStore(
      ctx.getAgents(),
      (agent) => ctx.resolveWorkspaceDir(agent),
      ctx.getDataDir(),
      (message) => ctx.logger.warn(message)
    );
    this.store = await this.jobStore.load();
    this.loaded = true;
    this.recomputeNextRuns();
    this.armTimer();
  }

  async list(agentId?: string): Promise<ScheduleJob[]> {
    await this.load();
    const now = Date.now();
    return (this.store.jobs as JobWithState[])
      .filter((job) => !agentId || job.agentId === agentId)
      .map((job) => {
        const key = this.executionKey(job);
        const startedAt = this.runningJobStartedAtMs.get(key);
        if (startedAt !== undefined) {
          return {
            ...job,
            state: { ...(job.state ?? {}), runningForMs: now - startedAt },
          };
        }
        return job;
      });
  }

  async listRuns(agentId: string, jobId: string): Promise<ScheduleRun[]> {
    const runs = await this.jobStore.listRuns(agentId, jobId);
    return runs.sort((a, b) =>
      Number(b.status === "running") - Number(a.status === "running") ||
      b.startedAt.localeCompare(a.startedAt)
    );
  }

  async getRunTrace(agentId: string, jobId: string, runId: string): Promise<ScheduleRunTrace | undefined> {
    const run = (await this.listRuns(agentId, jobId)).find((candidate) => candidate.id === runId);
    if (!run) return undefined;
    const ctx = getSchedulerContext();
    if (!run.sessionId || !ctx.getFullSessionHistory) return { run, messages: [] };
    const snapshot = await ctx.getFullSessionHistory(agentId, run.sessionId, run.storageOwnerId);
    const prefix = `scheduler:${jobId}:`;
    const generatedSession = run.sessionId.startsWith(prefix) &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(run.sessionId.slice(prefix.length));
    const pinned = run.pinnedSession ?? !generatedSession;
    const messages = [...snapshot.messages];
    if (run.status === "running" && snapshot.liveTurn && (!pinned || snapshot.liveTurn.prompt === run.prompt)) {
      for (const message of snapshot.liveTurn.messages) {
        if (!messages.some((persisted) => persisted.role === message.role && persisted.timestamp === message.timestamp &&
          (message.role !== "toolResult" || (persisted.role === "toolResult" && persisted.toolCallId === message.toolCallId)))) {
          messages.push(message);
        }
      }
      messages.sort((a, b) => a.timestamp - b.timestamp);
    }
    if (!pinned) return { run, messages };
    const startedAt = Date.parse(run.startedAt);
    const start = messages.findIndex((message) => message.role === "user" &&
      message.timestamp >= startedAt && message.content
        .filter((block) => block.type === "text").map((block) => block.text).join("") === run.prompt);
    if (start === -1) return { run, messages: [] };
    const next = messages.findIndex((message, index) => index > start && message.role === "user");
    return { run, messages: messages.slice(start, next === -1 ? undefined : next) };
  }

  async add(
    agentId: string,
    input: Omit<CreateScheduleRequest, "agentId">,
    ownerUserId?: string
  ): Promise<ScheduleJob> {
    await this.load();
    const ctx = getSchedulerContext();
    if (!ctx.getAgent(agentId)) throw new Error(`Agent not found: ${agentId}`);
    const credentialMode = input.credentialMode ?? (ownerUserId ? "owner" : "team");
    if (credentialMode === "owner" && !ownerUserId) throw new Error("Owner credentials require an authenticated user");
    assertDeviceJobValid(input.requiresDevice, input.payload.noAgent, !!ctx.getConfig().extensions?.multiUser?.enabled, credentialMode);
    const id = crypto.randomUUID();
    const job: JobWithState = {
      id,
      name: input.name,
      ownerUserId: credentialMode === "owner" ? ownerUserId : undefined,
      createdByUserId: ownerUserId,
      credentialMode,
      agentId,
      enabled: true,
      schedule: input.schedule,
      model: input.model,
      payload: input.payload,
      requiresDevice: input.requiresDevice,
      deliver: input.deliver,
      timeoutMs: input.timeoutMs,
      createdAt: new Date().toISOString(),
      state: {},
    };

    job.state!.nextRunAtMs = computeNextRunAtMs(job.schedule, Date.now());
    this.store.jobs.push(job);
    await this.saveAgent(agentId);
    this.armTimer();

    return job;
  }

  async update(
    agentId: string,
    id: string,
    patch: UpdateScheduleRequest,
    ownerUserId?: string
  ): Promise<ScheduleJob> {
    await this.load();
    const job = this.findJob(agentId, id);
    if (!job) throw new ScheduleNotFoundError(agentId, id);

    if (patch.credentialMode === "owner" && !job.ownerUserId && !ownerUserId) throw new OwnerIdentityRequiredError();
    assertDeviceJobValid(
      patch.requiresDevice ?? job.requiresDevice,
      (patch.payload ?? job.payload).noAgent,
      !!getSchedulerContext().getConfig().extensions?.multiUser?.enabled,
      patch.credentialMode ?? job.credentialMode
    );
    if (patch.name !== undefined) job.name = patch.name;
    if (patch.credentialMode !== undefined) job.credentialMode = patch.credentialMode;
    if (patch.credentialMode === "team") delete job.ownerUserId;
    if (job.credentialMode === "owner" && !job.ownerUserId) job.ownerUserId = ownerUserId;
    if (patch.enabled !== undefined) {
      job.enabled = patch.enabled;
      if (patch.enabled) delete job.credentialRefusals;
      delete job.pausedReason;
    }
    if (patch.schedule) job.schedule = patch.schedule;
    if (patch.model) job.model = patch.model;
    if (patch.payload) job.payload = patch.payload;
    if (patch.requiresDevice !== undefined) job.requiresDevice = patch.requiresDevice;
    if (patch.deliver !== undefined) job.deliver = patch.deliver;
    if (patch.timeoutMs !== undefined) job.timeoutMs = patch.timeoutMs;

    if (job.enabled) {
      job.state = job.state ?? {};
      job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, Date.now());
    }

    await this.saveAgent(agentId);
    this.armTimer();

    return job;
  }

  async remove(agentId: string, id: string): Promise<{ removed: boolean }> {
    await this.load();
    const before = this.store.jobs.length;
    this.store.jobs = this.store.jobs.filter(
      (job) => !(job.agentId === agentId && job.id === id)
    );
    const removed = this.store.jobs.length !== before;
    if (removed) {
      await this.saveAgent(agentId);
      this.armTimer();
    }
    return { removed };
  }

  async runNow(agentId: string, id: string): Promise<SchedulerRunResult> {
    await this.load();
    const job = this.findJob(agentId, id);
    if (!job) throw new Error(`Schedule not found: ${agentId}/${id}`);

    const key = this.executionKey(job);
    const previousNextRunAtMs = job.state?.nextRunAtMs;
    const result = await this.executeJob(job);
    const skippedScheduledFire = this.skippedScheduledFireKeys.delete(key);

    if (!skippedScheduledFire && job.schedule.runAt === undefined) {
      job.state = job.state ?? {};
      if (previousNextRunAtMs === undefined) {
        delete job.state.nextRunAtMs;
      } else {
        job.state.nextRunAtMs = previousNextRunAtMs;
      }
    }
    await this.saveAgent(agentId);
    this.armTimer();

    return result;
  }

  async runNowDetached(
    agentId: string,
    id: string
  ): Promise<SchedulerRunResult> {
    await this.load();
    const job = this.findJob(agentId, id);
    if (!job) throw new Error(`Schedule not found: ${agentId}/${id}`);

    const key = this.executionKey(job);
    if (this.executingJobs.has(key)) {
      throw new ScheduleAlreadyRunningError(agentId, id);
    }

    const firedAt = new Date();
    const sessionId =
      job.payload.sessionId ?? `scheduler:${job.id}:${uuidv7()}`;
    const previousNextRunAtMs = job.state?.nextRunAtMs;
    const execution: DetachedRun = { sessionId, previousNextRunAtMs };
    const failureFields = {
      jobId: job.id,
      jobName: job.name,
      agentId: job.agentId,
      kind: !job.payload.script ? "agent" : job.payload.noAgent ? "script" : "gated",
    };

    void this.executeJob(job, execution).catch(
      (error) => {
        const message = error instanceof Error ? error.message : String(error);
        getSchedulerContext().logger.error("[scheduler] job failed", message.split("\n")[0], {
          ...failureFields, runId: execution.runId,
        });
      }
    );

    return {
      job,
      status: "accepted",
      firedAt: firedAt.toISOString(),
      finishedAt: firedAt.toISOString(),
      sessionId,
    };
  }

  private async load() {
    if (this.loaded) return;
    this.store = await this.jobStore.load();
    this.loaded = true;
  }

  private findJob(agentId: string, id: string): JobWithState | undefined {
    return this.store.jobs.find(
      (job) => job.agentId === agentId && job.id === id
    ) as JobWithState | undefined;
  }

  private disableCompletedOneShot(job: JobWithState, completedRunAt: string) {
    if (job.schedule.runAt === completedRunAt) {
      job.enabled = false;
      job.state = job.state ?? {};
      delete job.state.nextRunAtMs;
    }

    // A disk refresh may replace the object while the run is in flight. Only
    // finish the same one-shot schedule; a deleted or rescheduled job wins.
    const current = this.findJob(job.agentId, job.id);
    if (
      current &&
      current !== job &&
      current.schedule.runAt === completedRunAt
    ) {
      current.enabled = false;
      current.state = { ...current.state, ...job.state };
      delete current.state.nextRunAtMs;
    }
  }

  private recomputeNextRuns() {
    const now = Date.now();
    for (const job of this.store.jobs as JobWithState[]) {
      if (!job.enabled) continue;
      job.state = job.state ?? {};
      job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, now);
    }
  }

  private async saveAgent(agentId: string) {
    await this.serializeAgentSave(agentId, () =>
      this.jobStore.saveAgentJobs(
        agentId,
        this.store.jobs.filter((job) => job.agentId === agentId)
      )
    );
  }

  private async serializeAgentSave(agentId: string, save: () => Promise<void>) {
    const previous = this.agentSaveChains.get(agentId) ?? Promise.resolve();
    const operation = previous.then(save);
    const chain = operation.catch(() => {});
    this.agentSaveChains.set(agentId, chain);
    chain.finally(() => {
      if (this.agentSaveChains.get(agentId) === chain) {
        this.agentSaveChains.delete(agentId);
      }
    });
    await operation;
  }

  private async saveRun(run: ScheduleRun) {
    try {
      await this.serializeAgentSave(run.agentId, () => this.jobStore.saveRun(run));
    } catch (error) {
      getSchedulerContext().logger.error(`[scheduler] Failed to save run ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  armTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stopped) return;

    const config = getSchedulerContext().getConfig();
    if (config.extensions?.scheduler?.enabled === false) return;

    const nextAt = this.getNextWakeAt();
    if (!nextAt) return;

    const delay = Math.min(Math.max(nextAt - Date.now(), 0), 2_147_483_647);
    this.timer = setTimeout(() => this.tick(), delay);
    this.timer.unref?.();
  }

  private getNextWakeAt(): number | undefined {
    const enabled = (this.store.jobs as JobWithState[]).filter(
      (j) => j.enabled && j.state?.nextRunAtMs
    );
    if (enabled.length === 0) return undefined;
    return Math.min(...enabled.map((j) => j.state!.nextRunAtMs!));
  }

  async tick() {
    try {
      await this.runDueJobs();
    } finally {
      // Re-arm in finally so a hung or erroring job never wedges the scheduler loop.
      this.armTimer();
    }
  }

  async runDueJobs() {
    const now = Date.now();
    const due = (this.store.jobs as JobWithState[]).filter((j) => {
      if (!j.enabled) return false;
      return j.state?.nextRunAtMs && now >= j.state.nextRunAtMs;
    });

    // Run all due jobs concurrently so one slow/hung job doesn't delay others.
    await Promise.allSettled(
      due.map(async (job) => {
        try {
          await this.executeJob(job, undefined, job.state?.nextRunAtMs);
        } catch (error) {
          if (error instanceof ScheduleAlreadyRunningError) {
            getSchedulerContext().logger.warn(error.message);
            job.state = job.state ?? {};
            job.state.nextRunAtMs =
              job.schedule.runAt === undefined
                ? computeNextRunAtMs(job.schedule, Date.now())
                : undefined;
            this.skippedScheduledFireKeys.add(this.executionKey(job));
            await this.saveAgent(job.agentId);
            return;
          }
          getSchedulerContext().logger.error(
            `[scheduler] Unexpected error executing job ${job.name}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      })
    );
  }

  private executionKey(job: Pick<ScheduleJob, "agentId" | "id">): string {
    return `${job.agentId}/${job.id}`;
  }

  private async executeJob(
    job: JobWithState,
    detached?: DetachedRun,
    scheduledFiredAtMs?: number
  ): Promise<SchedulerRunResult> {
    const key = this.executionKey(job);
    if (this.executingJobs.has(key)) {
      throw new ScheduleAlreadyRunningError(job.agentId, job.id);
    }
    // Settings can change while persistence or a gate awaits; this fire keeps
    // the same payload and credentials that its ledger record describes.
    const payload = { ...job.payload };
    const { credentialMode, ownerUserId, requiresDevice } = job;
    const scheduledRunAt = job.schedule.runAt;
    this.executingJobs.add(key);
    this.runningJobStartedAtMs.set(key, Date.now());
    if (scheduledRunAt !== undefined) {
      job.state = job.state ?? {};
      delete job.state.nextRunAtMs;
    }

    const ctx = getSchedulerContext();
    const config = ctx.getConfig();
    const defaultTimeoutMs =
      config.extensions?.scheduler?.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    const timeoutMs = job.timeoutMs ?? defaultTimeoutMs;

    const agent = ctx.getAgent(job.agentId);
    const firedAt = new Date();
    const sessionId =
      detached?.sessionId ??
      payload.sessionId ??
      `scheduler:${job.id}:${uuidv7()}`;
    const ledgerRun: ScheduleRun | undefined = config.enableCronMonitoring &&
      (!agent || ctx.isAgentActive(job.agentId))
      ? {
        id: uuidv7(),
        jobId: job.id,
        agentId: job.agentId,
        firedAt: new Date(scheduledFiredAtMs ?? firedAt.getTime()).toISOString(),
        startedAt: firedAt.toISOString(),
        status: "running",
        runKind: payload.script ? "script_only" : "woke_agent",
        sessionId: payload.script ? undefined : sessionId,
        prompt: payload.message ?? "",
        storageOwnerId: credentialMode === "owner" ? ownerUserId ?? null : null,
        pinnedSession: payload.sessionId !== undefined,
      }
      : undefined;
    if (detached) detached.runId = ledgerRun?.id;
    if (ledgerRun) await this.saveRun(ledgerRun);

    if (!agent) {
      ctx.logger.error("[scheduler] job failed", "Agent not found", {
        jobId: job.id,
        jobName: job.name,
        agentId: job.agentId,
        runId: ledgerRun?.id,
        kind: !payload.script ? "agent" : payload.noAgent ? "script" : "gated",
      });
      this.executingJobs.delete(key);
      this.runningJobStartedAtMs.delete(key);
      job.state = job.state ?? {};
      job.state.lastStatus = "error";
      job.state.lastError = "Agent not found";
      delete job.state.lastErrorCode;
      job.state.lastRunAtMs = firedAt.getTime();
      if (ledgerRun) await this.saveRun({ ...ledgerRun, status: "error", error: "Agent not found", finishedAt: new Date().toISOString() });
      if (scheduledRunAt !== undefined) {
        this.disableCompletedOneShot(job, scheduledRunAt);
        await this.saveAgent(job.agentId);
      } else {
        job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, Date.now());
      }
      return {
        job,
        status: "error",
        firedAt: firedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        sessionId,
        error: "Agent not found",
      };
    }

    // Skip if agent not active (single-agent mode filter)
    if (!ctx.isAgentActive(job.agentId)) {
      this.executingJobs.delete(key);
      this.runningJobStartedAtMs.delete(key);
      job.state = job.state ?? {};
      if (scheduledRunAt !== undefined) {
        this.disableCompletedOneShot(job, scheduledRunAt);
        await this.saveAgent(job.agentId);
      } else {
        job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, Date.now());
      }
      return {
        job,
        status: "skipped",
        firedAt: firedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        sessionId,
        error: "Agent not active",
      };
    }

    console.log(`[scheduler] Running job: ${job.name} -> ${agent.name}`);

    const workspaceDir = ctx.resolveWorkspaceDir(agent);
    const configuredModel = {
      provider: agent.model.provider ?? "",
      model: agent.model.model,
    };
    const outputModel = job.model ?? configuredModel;

    let authorityError: string | undefined;
    if (credentialMode === "owner") {
      if (!ownerUserId) {
        authorityError = "Scheduled job owner is missing; assign an owner before running it.";
      } else if (config.extensions?.multiUser?.enabled) {
        const { getMultiUserRuntime, getEligibleAccount, hasAgentAccess } = await import("@yoplai/extension-multi-user");
        const runtime = getMultiUserRuntime();
        const account = runtime && getEligibleAccount(runtime.db, ownerUserId, { approvalBypass: "superadmin" });
        if (!account || !(await hasAgentAccess({ user: { id: account.id, email: account.email, role: account.role, approved: true }, session: { id: "scheduler-owner", userId: account.id } }, agent.id))) authorityError = "Agent access denied";
      }
    }
    if (authorityError) {
      const message = authorityError;
      ctx.logger.error("[scheduler] job failed", message, {
        jobId: job.id,
        jobName: job.name,
        agentId: job.agentId,
        runId: ledgerRun?.id,
        kind: !payload.script ? "agent" : payload.noAgent ? "script" : "gated",
      });
      return this.completeAndRelease(key, { ledgerRun, payload, job, scheduledRunAt, agent, workspaceDir, model: outputModel, firedAt, status: "error", statusLabel: "error", error: new Error(message), errorMessage: message });
    }

    if (requiresDevice && !ctx.isDeviceOnline?.(credentialMode === "owner" ? ownerUserId : undefined)) {
      ctx.logger.error("[scheduler] job failed", DEVICE_OFFLINE_JOB_TEXT, {
        jobId: job.id,
        jobName: job.name,
        agentId: job.agentId,
        runId: ledgerRun?.id,
        kind: "agent",
      });
      return this.completeAndRelease(key, { ledgerRun, payload, job, scheduledRunAt, agent, workspaceDir, model: outputModel, firedAt, status: "error", statusLabel: "error", error: new Error(DEVICE_OFFLINE_JOB_TEXT), errorMessage: DEVICE_OFFLINE_JOB_TEXT, errorCode: DEVICE_OFFLINE_CODE });
    }

    let prompt = payload.message ?? "";
    let gateOutput: string | undefined;
    let runKind: SchedulerRunKind | undefined;

    // A `script` payload runs the script itself before (or instead of) the LLM,
    // so a deterministic job's success signal is its exit code, not a model's
    // self-report. The script enforces its own timeout, so it stays outside the
    // AbortController race below.
    if (payload.script) {
      let script: RunScriptResult;
      let toolToken: ReturnType<NonNullable<ExtensionContext["mintToolToken"]>> | undefined;
      const redact = (text: string) => toolToken ? text.replaceAll(toolToken.token, "[redacted]") : text;
      try {
        const runId = crypto.randomUUID();
        const scriptSessionId = `scheduler:${job.id}:${runId}`;
        toolToken = ctx.mintToolToken?.({
          agentId: agent.id,
          userId: credentialMode === "owner" ? ownerUserId : undefined,
          sessionId: scriptSessionId,
          runId,
        });
        try {
          const input = {
            workspaceDir,
            script: payload.script,
            timeoutMs,
            ...(toolToken && { env: {
              YOPLAI_TOOL_URL: toolToken.gatewayUrl,
              YOPLAI_TOOL_TOKEN: toolToken.token,
              YOPLAI_AGENT_ID: agent.id,
              YOPLAI_SESSION_ID: scriptSessionId,
              YOPLAI_RUN_ID: runId,
              ...(toolToken.socketPath && { YOPLAI_TOOL_SOCKET: toolToken.socketPath }),
            } }),
          };
          if (ctx.runAgentScript) {
            script = await ctx.runAgentScript({ ...input, agentId: agent.id });
          } else {
            if (agent.sandbox?.enabled) {
              throw new ScriptExecutionError("Sandbox script runner is unavailable", "spawn", "");
            }
            script = await runScript(input);
          }
        } finally {
          toolToken?.revoke();
        }
        script = {
          stdout: redact(script.stdout),
          stderr: redact(script.stderr),
          finalStdoutLine: script.finalStdoutLine === undefined ? undefined : redact(script.finalStdoutLine),
        };
      } catch (error) {
        // Rebuild the error so its stack, as well as its message and stderr
        // metadata, cannot carry the bearer token into output or delivery.
        const err = !toolToken ? error : error instanceof ScriptExecutionError
          ? new ScriptExecutionError(redact(error.message), error.reason, redact(error.stderrTail), error.exitCode)
          : new Error(redact(error instanceof Error ? error.message : String(error)));
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.error("[scheduler] job failed", message.split("\n")[0], {
          jobId: job.id,
          jobName: job.name,
          agentId: job.agentId,
          runId: ledgerRun?.id,
          kind: payload.noAgent ? "script" : "gated",
          phase: "script",
          reason: err instanceof ScriptExecutionError ? err.reason : "spawn",
          exitCode: err instanceof ScriptExecutionError ? err.exitCode : undefined,
          stderrTail: err instanceof ScriptExecutionError ? err.stderrTail : "",
        });
        return this.completeAndRelease(key, {
          ledgerRun,
          payload,
          job,
          scheduledRunAt,
          agent,
          workspaceDir,
          model: outputModel,
          firedAt,
          status: "error",
          statusLabel: errorStatusLabel(message),
          exitCode: parseScriptExitCode(message),
          gateOutput: message.match(/\nstdout:\n([\s\S]*)/)?.[1],
          prompt: payload.message,
          error: err,
          errorMessage: message,
        });
      }

      gateOutput = script.stdout;
      if (ledgerRun) {
        ledgerRun.gateOutput = gateOutput;
        ledgerRun.exitCode = 0;
      }

      if (payload.noAgent) {
        if (ledgerRun) await this.saveRun(ledgerRun);
        return this.completeAndRelease(key, {
          ledgerRun,
          payload,
          job,
          scheduledRunAt,
          agent,
          workspaceDir,
          model: outputModel,
          firedAt,
          status: "ok",
          statusLabel: "ok",
          runKind: "script_only",
          gateOutput,
          response: script.stdout,
        });
      }

      const gate = parseWakeAgent(script.finalStdoutLine);
      if (!gate.wake) {
        if (ledgerRun) {
          ledgerRun.runKind = "silent_tick";
          await this.saveRun(ledgerRun);
        }
        return this.completeAndRelease(key, {
          ledgerRun,
          payload,
          job,
          scheduledRunAt,
          agent,
          workspaceDir,
          model: outputModel,
          firedAt,
          status: "ok",
          statusLabel: "ok (silent tick)",
          runKind: "silent_tick",
          gateOutput,
          prompt: payload.message,
          response: "silent tick",
        });
      }

      runKind = "woke_agent";
      gateOutput = script.stdout;
      if (gate.context) prompt = `${prompt}\n\nGate context:\n${gate.context}`;
    }

    if (ledgerRun && payload.script) {
      ledgerRun.runKind = "woke_agent";
      ledgerRun.prompt = prompt;
      ledgerRun.sessionId = sessionId;
      ledgerRun.gateOutput = gateOutput;
      await this.saveRun(ledgerRun);
    }

    // The script can take a long time, so check the device again before the model starts.
    if (requiresDevice && payload.script && !ctx.isDeviceOnline?.(credentialMode === "owner" ? ownerUserId : undefined)) {
      ctx.logger.error("[scheduler] job failed", DEVICE_OFFLINE_JOB_TEXT, {
        jobId: job.id,
        jobName: job.name,
        agentId: job.agentId,
        runId: ledgerRun?.id,
        kind: "gated",
      });
      return this.completeAndRelease(key, { ledgerRun, payload, job, scheduledRunAt, agent, workspaceDir, model: outputModel, firedAt, status: "error", statusLabel: "error", gateOutput, prompt, error: new Error(DEVICE_OFFLINE_JOB_TEXT), errorMessage: DEVICE_OFFLINE_JOB_TEXT, errorCode: DEVICE_OFFLINE_CODE });
    }

    // Each execution gets its own AbortController so timeout can cancel the run.
    const controller = new AbortController();
    this.executingJobControllers.set(key, controller);

    // Start the underlying run. executingJobs stays populated until runPromise
    // actually settles — even if executeJob returns early due to timeout —
    // so the next scheduled fire cannot overlap with a still-aborting run.
    let missingCredentialError: CredentialRefusal | undefined;
    let deviceDropped = false;
    let durableKey: string | undefined;
    const legacyParams: RunAgentParams = {
      agentId: job.agentId,
      userId: credentialMode === "owner" ? ownerUserId : undefined,
      actorUserId: config.extensions?.multiUser?.enabled ? (credentialMode === "owner" ? ownerUserId : undefined) : "local",
      actorKind: config.extensions?.multiUser?.enabled ? (credentialMode === "owner" ? "user" : "service") : "local",
      message: prompt,
      sessionId,
      model: job.model,
      thinkLevel: job.reasoning,
      source: "scheduler",
      requiresDevice,
      // Without an explicit surface the tracer falls back to "chat", so
      // scheduled runs would show up as yoplai:chat:<agent> in Langfuse.
      trace: {
        surface: "scheduler",
        metadata: { jobId: job.id, jobName: job.name },
      },
      signal: controller.signal,
      onEvent: (event) => {
        missingCredentialError ??= credentialError(event);
        if (!deviceDropped && isDeviceOfflineResult(event)) {
          deviceDropped = true;
          controller.abort();
        }
      },
    };
    const durableScope = !config.extensions?.multiUser?.enabled ? { owner: "local" }
      : credentialMode === "team" ? { team: true as const }
      : credentialMode === "owner" && ownerUserId ? { owner: ownerUserId }
      : undefined;
    let legacyLaunchFailure: { error: unknown } | undefined;
    const runPromise = (async () => {
      if (durableScope && !requiresDevice && payload.sessionId === undefined) {
        const outcome = await ctx.runJobTick?.({
          agentId: job.agentId, ...durableScope, jobId: job.id, jobName: job.name,
          tickTime: scheduledFiredAtMs ?? firedAt.getTime(), prompt, signal: controller.signal,
          onAdmitted(tickKey) {
            durableKey = tickKey;
            if ((job.model || job.reasoning) && !warnedOverrides.has(job.agentId)) {
              warnedOverrides.add(job.agentId);
              ctx.logger.warn("[scheduler] model and reasoning overrides are ignored for Durable runs", { agentId: job.agentId });
            }
          },
        });
        if (outcome?.status === "done") return outcome.result;
      }
      try {
        return ctx.runAgent(legacyParams);
      } catch (error) {
        legacyLaunchFailure = { error };
        throw error;
      }
    })();

    const runSettled = runPromise
      .catch(() => {})
      .then(() => {
        this.executingJobControllers.delete(key);
      });

    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        controller.abort();
        reject(new Error(`Job timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timeoutId.unref?.();
    });

    let runStatus: "ok" | "error" = "ok";
    let runSessionId = sessionId;
    let response: string | undefined;
    let runError: string | undefined;
    let errorValue: unknown;
    let credentialRefused: CredentialRefusal | undefined;
    let errorCode: string | undefined;

    try {
      const result = await Promise.race([runPromise, timeoutPromise]);
      if (missingCredentialError) {
        credentialRefused = missingCredentialError;
        throw new Error(`Reconnect ${missingCredentialError.integration} credentials before this scheduled job can run.`);
      }

      runSessionId = result.meta.sessionId;
      response = latestAssistantText(result.payloads);
    } catch (err) {
      // A synchronous legacy launch failure belongs to the caller's dispatch error handling.
      if (legacyLaunchFailure && err === legacyLaunchFailure.error) {
        void runSettled.then(() => this.releaseExecution(key));
        throw err;
      }
      runStatus = "error";
      errorValue = err;
      runError = err instanceof Error ? err.message : String(err);
      // A rejected run keeps a timeout as a timeout. A device drop must not hide a credential refusal.
      if (deviceDropped && missingCredentialError && !credentialRefused) {
        credentialRefused = missingCredentialError;
        runError = `Reconnect ${missingCredentialError.integration} credentials before this scheduled job can run.`;
        errorValue = new Error(runError);
      }
      ctx.logger.error("[scheduler] job failed", runError.split("\n")[0], {
        jobId: job.id,
        jobName: job.name,
        agentId: job.agentId,
        runId: ledgerRun?.id,
        kind: payload.script ? "gated" : "agent",
        phase: "agent",
      });
    } finally {
      clearTimeout(timeoutId);
    }
    if (deviceDropped && !credentialRefused) {
      runStatus = "error";
      runError = DEVICE_DROPPED_JOB_TEXT;
      errorValue = new Error(DEVICE_DROPPED_JOB_TEXT);
      errorCode = DEVICE_OFFLINE_CODE;
    }

    return this.completeAndRelease(key, {
      ledgerRun,
      payload,
      job,
      scheduledRunAt,
      agent,
      workspaceDir,
      model: durableKey ? configuredModel : outputModel,
      firedAt,
      sessionId: durableKey ?? runSessionId,
      durable: durableKey !== undefined,
      status: runStatus,
      statusLabel:
        runStatus === "error"
          ? errorStatusLabel(runError)
          : runKind === "woke_agent"
            ? "woke agent"
            : "ok",
      runKind,
      prompt,
      response,
      gateOutput,
      error: errorValue,
      errorMessage: runError,
      errorCode,
      credentialRefused,
    }, detached, runSettled);
  }

  /** Keep the overlap guard through delivery and schedule bookkeeping. */
  private async completeAndRelease(
    key: string,
    input: CompleteRunInput,
    detached?: DetachedRun,
    runSettled?: Promise<void>
  ): Promise<SchedulerRunResult> {
    const { job } = input;
    let completion: Awaited<ReturnType<SchedulerService["completeRun"]>> | undefined;
    try {
      completion = await this.completeRun(input);
      await this.saveAgent(job.agentId);
      if (detached) {
        const skippedScheduledFire = this.skippedScheduledFireKeys.delete(key);
        if (!skippedScheduledFire && job.schedule.runAt === undefined) {
          job.state = job.state ?? {};
          if (detached.previousNextRunAtMs === undefined) {
            delete job.state.nextRunAtMs;
          } else {
            job.state.nextRunAtMs = detached.previousNextRunAtMs;
          }
        }
        await this.saveAgent(job.agentId);
        this.armTimer();
      }
      return completion.result;
    } finally {
      if (runSettled && input.status === "error") {
        // A timeout may be reported while the underlying run is still aborting.
        void runSettled.then(() => this.releaseExecution(key));
      } else {
        await runSettled;
        this.releaseExecution(key);
      }
      // Once /runs exposes success, a new trigger must be able to acquire the guard.
      if (completion) await this.publishRun(input, completion);
    }
  }

  private releaseExecution(key: string) {
    this.executingJobs.delete(key);
    this.runningJobStartedAtMs.delete(key);
  }

  /**
   * Common tail for every fire path: records runtime state, writes the run's
   * output file (unless `quietOutput` suppresses an uneventful run) and
   * reschedules. Runtime state is updated on every tick regardless.
   */
  private async completeRun(input: CompleteRunInput) {
    const { job, firedAt, payload } = input;
    const recurring = job.schedule.runAt === undefined;
    if (recurring) {
      const current = this.findJob(job.agentId, job.id) ?? job;
      if (input.credentialRefused) {
        job.credentialRefusals = (current.credentialRefusals ?? 0) + 1;
        current.credentialRefusals = job.credentialRefusals;
        const integration = input.credentialRefused.integration;
        input.errorMessage = job.credentialRefusals >= CREDENTIAL_REFUSAL_PAUSE_THRESHOLD
          ? `Reconnect ${integration} credentials before this scheduled job can run. The job was paused; re-enable it after reconnecting.`
          : `Reconnect ${integration} credentials (refusal ${job.credentialRefusals} of ${CREDENTIAL_REFUSAL_PAUSE_THRESHOLD}; the job pauses after ${CREDENTIAL_REFUSAL_PAUSE_THRESHOLD} in a row).`;
        input.error = new Error(input.errorMessage);
      } else {
        delete job.credentialRefusals;
        delete current.credentialRefusals;
      }
    }
    const pauseForCredentials = input.credentialRefused && recurring &&
      (job.credentialRefusals ?? 0) >= CREDENTIAL_REFUSAL_PAUSE_THRESHOLD;
    let deliveryErrorMessage = input.errorMessage;
    const newlyPaused = pauseForCredentials && job.enabled;
    if (pauseForCredentials) {
      const ctx = getSchedulerContext();
      const refusal = input.credentialRefused!;
      const connectPath = await ctx.resolveConnectPath?.(job.agentId, refusal) ?? `/agents/${encodeURIComponent(job.agentId)}/edit`;
      job.pausedReason = { kind: "credentials", integration: refusal.integration, connectPath, at: new Date().toISOString() };
      job.enabled = false;
      // A refresh may have replaced the executing job while the run awaited.
      const current = this.findJob(job.agentId, job.id);
      if (current) {
        current.enabled = false;
        current.pausedReason = job.pausedReason;
      }
      deliveryErrorMessage = `Job "${job.name}" on ${input.agent.name} is paused: reconnect ${refusal.integration} at ${resolveWebBaseUrl(ctx.getConfig())}${connectPath}, then resume the job in the agent's Schedules tab.`;
    }
    job.state = job.state ?? {};
    job.state.lastStatus = input.status;
    job.state.lastError = input.errorMessage;
    job.state.lastErrorCode = input.errorCode;
    job.state.lastExitCode = input.exitCode;
    job.state.lastRunKind = input.runKind;

    // Delivery is runtime behavior, not an LLM tool call, and runs for every job
    // shape — including one whose `quietOutput` skipped the file below.
    const delivery = await deliverRunResult({
      ctx: getSchedulerContext(),
      agent: input.agent,
      targets: job.deliver,
      run: {
        jobName: job.name,
        status: input.status,
        silentTick: input.runKind === "silent_tick",
        response: input.response,
        errorMessage: deliveryErrorMessage,
      },
    });
    job.state.lastDelivery = delivery.length > 0 ? delivery : undefined;

    if (newlyPaused && !job.deliver?.length && job.ownerUserId) {
      const ctx = getSchedulerContext();
      const text = deliveryText({ jobName: job.name, status: "error", errorMessage: deliveryErrorMessage })!;
      for (const [id, notifier] of ctx.getUserNotifiers()) {
        try {
          await withDeliveryTimeout(notifier({ agent: input.agent, userId: job.ownerUserId, text }));
        } catch (error) {
          ctx.logger.warn(`[scheduler] Owner notification via ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    const uneventful =
      payload.quietOutput === true &&
      input.status === "ok" &&
      (input.runKind === "silent_tick" ||
        (input.runKind === "script_only" &&
          (input.response ?? "").trim() === ""));

    let outputPath: string | undefined;
    if (!uneventful) {
      try {
        outputPath = await writeCronRunOutput({
          workspaceDir: input.workspaceDir,
          jobId: job.id,
          agentId: job.agentId,
          sessionId: input.sessionId,
          model: input.model,
          runType: "cron",
          name: job.name,
          prompt: input.runKind === "script_only" ? undefined : payload.message,
          schedule: formatScheduleForOutput(job.schedule),
          firedAt,
          finishedAt: new Date(),
          status: input.status,
          statusLabel: input.statusLabel,
          exitCode: input.exitCode,
          durationMs: Date.now() - firedAt.getTime(),
          response: input.durable ? undefined : input.response,
          gateOutput: input.runKind === "woke_agent" ? input.gateOutput : undefined,
          error: input.error,
          delivery,
        });
      } catch (err) {
        // An unwritable output dir must not skip the reschedule below: leaving
        // nextRunAtMs in the past re-fires the job on every tick, re-delivering
        // the result each time.
        getSchedulerContext().logger.error(
          `[scheduler] Failed to write output for job ${job.name}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const finishedAt = new Date();
    job.state.lastRunAtMs = firedAt.getTime();
    if (input.scheduledRunAt !== undefined) {
      this.disableCompletedOneShot(job, input.scheduledRunAt);
    } else {
      job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, Date.now());
    }
    if (pauseForCredentials) {
      job.enabled = false;
      // Delivery/output awaits can let another refresh replace the job again.
      const current = this.findJob(job.agentId, job.id);
      if (current) {
        current.enabled = false;
        current.pausedReason = job.pausedReason;
      }
    }
    if (recurring) {
      const current = this.findJob(job.agentId, job.id);
      if (current) {
        if (job.credentialRefusals === undefined) delete current.credentialRefusals;
        else current.credentialRefusals = job.credentialRefusals;
      }
    }
    const result: SchedulerRunResult = {
      job,
      status: input.status,
      firedAt: firedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      sessionId: input.sessionId,
      outputPath,
      error: input.errorMessage,
      errorCode: input.errorCode,
    };
    return { result, uneventful };
  }

  private async publishRun(
    input: CompleteRunInput,
    { result, uneventful }: Awaited<ReturnType<SchedulerService["completeRun"]>>
  ) {
    const { job, ledgerRun } = input;
    if (!ledgerRun) return;
    if (uneventful) {
      try {
        await this.serializeAgentSave(job.agentId, () =>
          this.jobStore.deleteRun(job.agentId, job.id, ledgerRun.id)
        );
      } catch (error) {
        getSchedulerContext().logger.error(`[scheduler] Failed to delete run ${ledgerRun.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    await this.saveRun({
      ...ledgerRun,
      status: input.status,
      finishedAt: result.finishedAt,
      runKind: input.runKind ?? ledgerRun.runKind,
      sessionId: input.sessionId ?? ledgerRun.sessionId,
      prompt: input.prompt ?? ledgerRun.prompt,
      exitCode: input.exitCode ?? ledgerRun.exitCode,
      gateOutput: input.gateOutput ?? ledgerRun.gateOutput,
      error: input.errorMessage,
      errorCode: input.errorCode,
      outputPath: result.outputPath,
    });
  }
}

let instance: SchedulerService | null = null;

export function getScheduler(): SchedulerService {
  if (!instance) {
    instance = new SchedulerService();
  }
  return instance;
}

export async function startScheduler() {
  await getScheduler().start();
}

export async function stopScheduler() {
  await getScheduler().stop();
}
