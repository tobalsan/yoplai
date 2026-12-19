import * as fs from "node:fs/promises";
import * as path from "node:path";
import { homedir } from "node:os";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { formatProgressLine } from "./progress.js";
import { expandPath } from "@mage/shared";
import type {
  ActiveWorkItem,
  PreparePiSubagent,
  SubagentChangedEvent,
  SubagentLogEvent,
  SubagentParent,
  SubagentProgressUpdate,
  SubagentReportInput,
  SubagentRun,
  SubagentRunStatus,
  SubagentRuntimeCli,
} from "@mage/shared";

export const SUPPORTED_SUBAGENT_CLIS = ["claude", "codex", "pi", "opencode", "antigravity", "grok"] as const;

type ReportBack = Pick<SubagentReportInput, "agentId" | "owner" | "target"> & {
  instruction?: string;
};

type ReportAttempt = {
  key: string;
  label: string;
  destination: ReportBack;
};

type RunScope = { owner: string; agentId?: string };
type NativeAttempt = {
  mode: "sync" | "async";
  sessionId: string;
  toolCallId?: string;
};

type RunTarget =
  | { cli: SubagentRuntimeCli; runtime?: never; provider?: never; model?: string }
  | { runtime: "pi-sdk"; cli?: never; provider: string; model: string };

export type StartSubagentInput = RunTarget & Partial<RunScope> & Partial<NativeAttempt> & {
  cwd: string;
  prompt: string;
  label: string;
  parent?: SubagentParent;
  projectId?: string;
  sliceId?: string;
  reasoningEffort?: string;
  profile?: string;
  reportBack?: ReportBack;
};

export type ResumeSubagentInput = {
  prompt: string;
  owner?: string;
  reportBack?: ReportBack;
  enableReportBack?: boolean;
  native?: NativeAttempt & { agentId: string };
};

export class SubagentReportOwnerError extends Error {}
export const PI_TOOL_ONLY = "Pi-SDK profiles run through the agent subagent tool";

type StoredConfig = RunTarget & Partial<RunScope> & Partial<NativeAttempt> & {
  id: string;
  label: string;
  parent?: SubagentParent;
  projectId?: string;
  sliceId?: string;
  cwd: string;
  prompt: string;
  reasoningEffort?: string;
  profile?: string;
  createdAt: string;
  archived?: boolean;
  reportBack?: ReportBack;
};

type StoredState = {
  pid?: number;
  cliSessionId?: string;
  piSessionFile?: string;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  status: SubagentRunStatus;
  lastError?: string;
  output?: string;
};

type FinishedRun = Pick<StoredState, "exitCode" | "signal" | "lastError"> & { status: SubagentReportInput["status"] };

type StoredProgress = {
  lastActiveAt?: string;
  latestOutput?: string;
  updates?: SubagentProgressUpdate[];
};

type RuntimeOptions = {
  dataDir: string;
  emit: (event: SubagentChangedEvent) => void;
  setActiveWork?: (items: ActiveWorkItem[]) => void;
  report?: (input: SubagentReportInput) => void | Promise<void>;
  logger?: Pick<Console, "warn">;
  maxActiveRuns?: number;
  preparePiSubagent?: PreparePiSubagent;
  workspace?: Parameters<PreparePiSubagent>[0]["workspace"];
  parentTools?: Parameters<PreparePiSubagent>[0]["parentTools"];
  signal?: AbortSignal;
};

function reportActiveWork(options: RuntimeOptions): void {
  options.setActiveWork?.(
    [...liveRunsById.values()]
      .filter((run) => run.status === "starting" || run.status === "running")
      .map((run) => ({
        kind: "subagent" as const,
        id: run.runId,
        label: run.label,
        startedAt: run.startedAt,
      }))
  );
}

export type LiveSubagentRunSummary = {
  runId: string;
  label: string;
  cli: SubagentRuntimeCli;
  cwd: string;
  status: SubagentRunStatus;
  startedAt: string;
  updatedAt: string;
};

type RunPaths = {
  dir: string;
  config: string;
  state: string;
  progress: string;
  logs: string;
  history: string;
  piSession: string;
};

const activeChildren = new Map<string, ChildProcess>();
const activePiRuns = new Map<string, { controller: AbortController; completion: Promise<void> }>();
const liveRunsById = new Map<string, Omit<LiveSubagentRunSummary, "cli"> & RunScope & { cli?: SubagentRuntimeCli; dataDir: string }>();
// One cohesive keyed serializer for every mutation. Reservation keys
// (`start:…`, config paths) and per-run mutation keys (`run:…`) share this
// single queue implementation so session-ID writes, interrupt, and exit
// finalization for a run can never interleave their read-then-write of
// state.json/history.jsonl.
const serializedByKey = new Map<string, Promise<void>>();
const activeReportAttempts = new Map<string, ReportAttempt>();
const reportedAttempts = new Set<string>();
// Tracks floating background chains (output persistence, finalization, report
// delivery) so tests can drain them deterministically before removing temp dirs.
const backgroundWork = new Set<Promise<unknown>>();
let lastReportTimestamp = 0;

/** Deterministic seams for tests. Production code never sets these. */
export const __subagentTestHooks: {
  /** When set, session-ID persistence awaits this gate before read-then-write. */
  sessionWriteGate?: () => Promise<void>;
  /** When set, invoked right after a terminal finalization queues on the per-run lock. */
  onFinishQueued?: (runId: string, status: FinishedRun["status"]) => void;
  /** When true, the next session-ID write throws an injected error instead. */
  failNextSessionWrite?: boolean;
  /** When true, the next terminal state write throws an injected error instead. */
  failNextTerminalWrite?: boolean;
} = {};

type AttemptSettlement = {
  logsOffset?: number;
  captureAnswer: boolean;
  promise: Promise<AttemptResult | undefined>;
  resolve: (result?: AttemptResult) => void;
  reject: (error: unknown) => void;
};
// Completion tracking per attempt (`${runId}:${startedAt}`), so callers and
// tests can await one attempt's settlement instead of an unrelated global drain.
const attemptSettlements = new Map<string, AttemptSettlement>();
const synchronousResults = new WeakMap<SubagentRun, AttemptSettlement["promise"]>();

type AttemptResult = { status: FinishedRun["status"]; output: string; error?: string };

function trackAttempt(attemptKey: string, captureAnswer: boolean, logsOffset?: number) {
  let resolve!: AttemptSettlement["resolve"];
  let reject!: (error: unknown) => void;
  const promise = new Promise<AttemptResult | undefined>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Mark handled internally so an un-awaited rejection never crashes the
  // process; awaiting the original promise still observes the rejection.
  promise.catch(() => {});
  attemptSettlements.set(attemptKey, { promise, resolve, reject, captureAnswer, logsOffset });
  return promise;
}

function settleAttempt(attemptKey: string, error?: unknown, result?: AttemptResult): void {
  const settlement = attemptSettlements.get(attemptKey);
  if (!settlement) return;
  if (error !== undefined) settlement.reject(error);
  else {
    settlement.resolve(result);
    attemptSettlements.delete(attemptKey);
  }
}

/** Awaits settlement of one attempt, or every attempt of a run. */
export function waitForSubagentAttempt(runId: string, startedAt?: string): Promise<void> {
  if (startedAt) {
    return attemptSettlements.get(`${runId}:${startedAt}`)?.promise.then(() => undefined) ?? Promise.resolve();
  }
  const matches = [...attemptSettlements.entries()]
    .filter(([key]) => key.startsWith(`${runId}:`))
    .map(([, settlement]) => settlement.promise);
  return matches.length ? Promise.all(matches).then(() => undefined) : Promise.resolve();
}

export async function awaitSubagentResult(options: RuntimeOptions, run: SubagentRun, signal?: AbortSignal) {
  const settled = synchronousResults.get(run);
  let stop: Promise<SubagentRun> | undefined;
  const abort = () => {
    stop = interruptSubagentRun(options, run.id, run.startedAt);
    stop.catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const result = await settled;
    await stop;
    if (!result) throw new Error("Subagent attempt did not settle.");
    return {
      runId: run.id, label: run.label, status: result.status, error: result.error,
      output: result.output,
    };
  } finally {
    signal?.removeEventListener("abort", abort);
    synchronousResults.delete(run);
  }
}

function trackWork<T>(promise: Promise<T>): Promise<T> {
  backgroundWork.add(promise);
  const cleanup = () => {
    backgroundWork.delete(promise);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

/** Resolves once all floating subagent background chains have settled. */
export async function waitForSubagentBackgroundWork(): Promise<void> {
  while (backgroundWork.size > 0) {
    await Promise.allSettled([...backgroundWork]);
  }
}

async function withSerializedKey<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = serializedByKey.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  serializedByKey.set(key, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (serializedByKey.get(key) === queued) {
      serializedByKey.delete(key);
    }
  }
}

const runMutationKey = (runId: string): string => `run:${runId}`;

async function withFinalization<T>(runId: string, operation: () => Promise<T>): Promise<T> {
  return withSerializedKey(runMutationKey(runId), operation);
}

function claimReport(attempt?: ReportAttempt): ReportAttempt | undefined {
  if (!attempt || reportedAttempts.has(attempt.key)) return undefined;
  reportedAttempts.add(attempt.key);
  return attempt;
}

function runsRoot(dataDir: string): string {
  return path.join(dataDir, "sessions", "subagents", "runs");
}

function runPaths(dataDir: string, runId: string): RunPaths {
  const dir = path.join(runsRoot(dataDir), runId);
  return {
    dir,
    config: path.join(dir, "config.json"),
    state: path.join(dir, "state.json"),
    progress: path.join(dir, "progress.json"),
    logs: path.join(dir, "logs.jsonl"),
    history: path.join(dir, "history.jsonl"),
    piSession: path.join(dir, "pi-session.jsonl"),
  };
}

function parentKey(parent?: SubagentParent): string {
  return parent ? `${parent.type}:${parent.id}` : "";
}

async function canonicalPath(rawPath: string): Promise<string> {
  const expanded = expandPath(rawPath);
  try {
    return await fs.realpath(expanded);
  } catch {
    return path.resolve(expanded);
  }
}

function parseParent(value: string | undefined): SubagentParent | undefined {
  if (!value) return undefined;
  const separator = value.indexOf(":");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  return { type: value.slice(0, separator), id: value.slice(separator + 1) };
}

function createRunId(): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `sar_${Date.now().toString(36)}${random}`;
}

async function readJson<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await fs.writeFile(tempPath, JSON.stringify(value, null, 2), "utf8");
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function appendJsonl(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.appendFile(filePath, `${JSON.stringify(value)}\n`, "utf8");
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

function isProcessAlive(pid: number | undefined, startedAt?: string): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (!startedAt) return true;
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) return true;
  return Date.now() >= started;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  return fs
    .stat(filePath)
    .then((st) => {
      if (st.isDirectory()) return false;
      if (os.platform() === "win32") return true;
      return (st.mode & 0o111) !== 0;
    })
    .catch(() => false);
}

async function resolveFromPath(execName: string): Promise<string | null> {
  for (const part of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!part) continue;
    const candidate = path.join(part, execName);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function commonCandidatePaths(execName: string): string[] {
  const home = homedir();
  const candidates = [path.join(path.dirname(process.execPath), execName)];
  if (home) {
    if (execName === "claude") {
      candidates.push(
        path.join(home, ".claude", "local", "claude"),
        path.join(home, ".claude", "local", "bin", "claude")
      );
    }
    if (execName === "codex") {
      candidates.push(path.join(home, ".cargo", "bin", "codex"));
    }
    candidates.push(
      path.join(home, ".local", "bin", execName),
      path.join(home, "bin", execName),
      path.join(home, ".cargo", "bin", execName)
    );
  }
  if (os.platform() === "darwin") {
    candidates.push(
      path.join("/opt", "homebrew", "bin", execName),
      path.join("/usr", "local", "bin", execName)
    );
  } else {
    candidates.push(path.join("/usr", "local", "bin", execName));
  }
  return Array.from(new Set(candidates));
}

async function resolveCliCommand(
  cli: SubagentRuntimeCli,
  args: string[]
): Promise<{ command: string; args: string[] }> {
  const execName = cli === "antigravity" ? "agy" : cli;
  if (
    (execName.includes("/") || execName.includes("\\")) &&
    (await isExecutableFile(execName))
  ) {
    return { command: execName, args };
  }
  const fromPath = await resolveFromPath(execName);
  if (fromPath) return { command: fromPath, args };
  for (const candidate of commonCandidatePaths(execName)) {
    if (await isExecutableFile(candidate)) return { command: candidate, args };
  }
  if (cli === "opencode" || cli === "antigravity" || cli === "grok") {
    throw new Error(`${cli} CLI not found (looked for \`${execName}\`)`);
  }
  throw new Error(`${execName} not found`);
}

export function buildArgs(
  cli: SubagentRuntimeCli,
  prompt: string,
  options: {
    sessionId?: string;
    sessionFile?: string;
    model?: string;
    reasoningEffort?: string;
  }
): string[] {
  switch (cli) {
    case "claude": {
      const args = [
        "-p",
        prompt,
        "--output-format",
        "stream-json",
        "--verbose",
        "--dangerously-skip-permissions",
      ];
      if (options.model) args.push("--model", options.model);
      if (options.reasoningEffort)
        args.push("--effort", options.reasoningEffort);
      return options.sessionId ? ["-r", options.sessionId, ...args] : args;
    }
    case "codex": {
      const args = [
        "exec",
        "--json",
        "--dangerously-bypass-approvals-and-sandbox",
      ];
      if (options.model) args.push("-m", options.model);
      if (options.reasoningEffort) {
        args.push("-c", `model_reasoning_effort=${options.reasoningEffort}`);
      }
      return options.sessionId
        ? [...args, "resume", options.sessionId, prompt]
        : [...args, prompt];
    }
    case "opencode": {
      const args = ["run", "--format", "json", "--auto"];
      if (options.model && options.model !== "default") args.push("-m", options.model);
      if (options.sessionId) args.push("-s", options.sessionId);
      return [...args, prompt];
    }
    case "grok": {
      const args = ["-p", prompt, "--output-format", "stream-json", "--always-approve"];
      if (options.model && options.model !== "default") args.push("-m", options.model);
      if (options.reasoningEffort) args.push("--reasoning-effort", options.reasoningEffort);
      if (options.sessionId) args.push("-r", options.sessionId);
      return args;
    }
    case "antigravity": {
      const args = ["-p", prompt, "--output-format", "stream-json", "--dangerously-skip-permissions"];
      if (options.model && options.model !== "default") args.push("--model", options.model);
      if (options.reasoningEffort) args.push("--effort", options.reasoningEffort);
      if (options.sessionId) args.push("--conversation", options.sessionId);
      return args;
    }
    case "pi": {
      if (!options.sessionFile) throw new Error("Missing Pi session file path");
      const args = ["--mode", "json", "--session", options.sessionFile];
      if (options.model) args.push("--model", options.model);
      if (options.reasoningEffort) {
        args.push("--thinking", options.reasoningEffort);
      }
      args.push(prompt);
      return args;
    }
  }
  const unsupported: never = cli;
  throw new Error(`Unsupported CLI: ${unsupported}`);
}

function extractTextFromRawLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.text === "string") return parsed.text;
    if (typeof parsed.message === "string") return parsed.message;
    if (typeof parsed.content === "string") return parsed.content;
    const item = parsed.item as Record<string, unknown> | undefined;
    if (typeof item?.text === "string") return item.text;
    if (typeof item?.content === "string") return item.content;
    const message = parsed.message as Record<string, unknown> | undefined;
    const content = message?.content;
    if (Array.isArray(content)) {
      return content
        .map((part) =>
          part && typeof part === "object" && "text" in part
            ? String((part as { text?: unknown }).text ?? "")
            : ""
        )
        .filter(Boolean)
        .join("\n");
    }
  } catch {
    return trimmed;
  }
  return "";
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isNoisyStderr(text: string): boolean {
  return (
    text === "Reading additional input from stdin..." ||
    /\b(?:WARN|ERROR) codex_/.test(text) ||
    text.includes("Failed to terminate MCP process group")
  );
}

function shouldHideParsedLog(parsed: Record<string, unknown>): boolean {
  const type = typeof parsed.type === "string" ? parsed.type : "";
  if (
    type === "system" ||
    type === "rate_limit_event" ||
    type === "thread.started" ||
    type === "turn.started" ||
    type === "turn.completed" ||
    type === "step_start" ||
    type === "step_finish" ||
    type === "agent_start" ||
    type === "agent_settled" ||
    type === "turn_start" ||
    type === "message_start" ||
    type === "message_update" ||
    type === "message_end" ||
    type === "text_start" ||
    type === "text_delta" ||
    type === "text_end" ||
    type === "thinking_start" ||
    type === "thinking_delta" ||
    type === "thinking_end" ||
    type === "thinking" ||
    type === "toolcall_start" ||
    type === "toolcall_delta" ||
    type === "toolcall_end" ||
    type === "tool_execution_update"
  ) {
    return true;
  }
  if (type !== "item.started" && type !== "item.completed") return false;

  const item = getRecord(parsed.item);
  const itemType = typeof item?.type === "string" ? item.type : "";
  if (itemType === "command_execution") return false;
  if (itemType !== "agent_message") return true;
  if (!item) return true;
  return typeof item.text !== "string" || item.text.trim().length === 0;
}

function extractTextFromContentBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const block = part as Record<string, unknown>;
      return block.type === "text" && typeof block.text === "string"
        ? block.text
        : "";
    })
    .filter(Boolean)
    .join("\n");
}

function firstContentBlock(
  content: unknown,
  blockType: string
): Record<string, unknown> | undefined {
  if (!Array.isArray(content)) return undefined;
  return content.map(getRecord).find((block) => block?.type === blockType);
}

function formatToolDetails(value: unknown): string {
  if (typeof value === "string") return value;
  return value == null ? "" : JSON.stringify(value, null, 2);
}

function normalizeAntigravityLog(parsed: Record<string, unknown>): SubagentLogEvent | null {
  if (parsed.event === "result") {
    const response = getRecord(parsed.result)?.response;
    return { type: "result", text: typeof response === "string" ? response : "" };
  }
  const step = getRecord(parsed.step_update);
  const info = getRecord(step?.tool_info);
  if (parsed.event !== "step_update" || step?.step_type !== "tool" || !info) return null;
  const name = typeof step.tool_name === "string" ? step.tool_name : "tool";
  const id = typeof step.step_index === "number" ? String(step.step_index) : undefined;
  const output = formatToolDetails(info.output);
  return output
    ? { type: "tool_output", text: output, tool: { name, id } }
    : { type: "tool_call", text: formatToolDetails(info.parameters) || name, tool: { name, id } };
}

function normalizeOpenCodeTool(part: Record<string, unknown> | undefined): SubagentLogEvent | null {
  const state = getRecord(part?.state);
  const name = typeof part?.tool === "string" ? part.tool : undefined;
  if (!state || !name) return null;
  const id = typeof part?.callID === "string" ? part.callID : typeof part?.id === "string" ? part.id : undefined;
  const output = formatToolDetails(state.output ?? state.error);
  return state.status === "completed" || state.status === "error"
    ? { type: "tool_output", text: output || name, tool: { name, id } }
    : { type: "tool_call", text: formatToolDetails(state.input) || name, tool: { name, id } };
}

function normalizeGrokTool(parsed: Record<string, unknown>, call: Record<string, unknown>): SubagentLogEvent | null {
  const entry = Object.entries(call).find(([key]) => key.endsWith("ToolCall"));
  if (!entry) return null;
  const [key, details] = entry;
  const name = key.slice(0, -"ToolCall".length);
  const id = typeof parsed.call_id === "string" ? parsed.call_id : undefined;
  const tool = getRecord(details);
  if (parsed.subtype === "started") {
    return { type: "tool_call", text: formatToolDetails(tool?.args) || name, tool: { name, id } };
  }
  if (parsed.subtype === "completed") {
    const result = getRecord(tool?.result);
    const success = getRecord(result?.success);
    const output = formatToolDetails(success?.stdout ?? tool?.result);
    return { type: "tool_output", text: output || name, tool: { name, id } };
  }
  return null;
}

function normalizeParsedLog(
  parsed: Record<string, unknown>,
  raw: string
): SubagentLogEvent | null {
  if (shouldHideParsedLog(parsed)) return null;
  const type = typeof parsed.type === "string" ? parsed.type : "message";
  if (type === "tool_execution_start" || type === "tool_execution_end") {
    const name = parsed.toolName;
    if (typeof name !== "string" || !name) return null;
    const id = typeof parsed.toolCallId === "string" ? parsed.toolCallId : undefined;
    const tool = { name, id };
    return type === "tool_execution_start"
      ? { type: "tool_call", text: formatToolDetails(parsed.args) || name, tool }
      : { type: "tool_output", text: extractTextFromContentBlocks(getRecord(parsed.result)?.content), tool };
  }
  if (typeof parsed.event === "string") return normalizeAntigravityLog(parsed);
  if (type === "text") {
    const part = getRecord(parsed.part);
    if (part?.type === "text" && typeof part.text === "string") {
      return { type: "assistant", text: part.text };
    }
  }
  if (type === "tool_use") return normalizeOpenCodeTool(getRecord(parsed.part));
  const grokTool = type === "tool_call" ? getRecord(parsed.tool_call) : undefined;
  if (grokTool) return normalizeGrokTool(parsed, grokTool);
  if (type === "stderr") {
    const text = extractTextFromRawLine(raw);
    if (isNoisyStderr(text || raw)) return null;
    return { type, text: text || raw };
  }
  if (type === "result") {
    const text = typeof parsed.result === "string" ? parsed.result : "";
    return { type: "result", text };
  }
  if (type === "assistant") {
    const message = getRecord(parsed.message);
    const content = message?.content;
    const text = extractTextFromContentBlocks(content);
    if (text) return { type: "assistant", text };
    const toolUse = firstContentBlock(content, "tool_use");
    if (!toolUse) return null;
    const name = typeof toolUse.name === "string" ? toolUse.name : "";
    const id = typeof toolUse.id === "string" ? toolUse.id : "";
    const input = toolUse.input;
    const inputText =
      input && typeof input === "object" ? JSON.stringify(input, null, 2) : "";
    return { type: "tool_call", text: inputText || name, tool: { name, id } };
  }
  if (type === "user") {
    const message = getRecord(parsed.message);
    const toolResult = firstContentBlock(message?.content, "tool_result");
    if (!toolResult) return null;
    const content = toolResult.content;
    const text =
      typeof content === "string"
        ? content
        : extractTextFromContentBlocks(content);
    const id =
      typeof toolResult.tool_use_id === "string" ? toolResult.tool_use_id : "";
    return text ? { type: "tool_output", text, tool: { id } } : null;
  }
  if (type === "turn_end") {
    const message = getRecord(parsed.message);
    if (message?.role !== "assistant") return null;
    const text = extractTextFromContentBlocks(message.content);
    return text ? { type: "assistant", text } : null;
  }
  if (type === "agent_end") {
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = getRecord(messages[i]);
      if (message?.role !== "assistant") continue;
      const text = extractTextFromContentBlocks(message.content);
      if (text) return { type: "assistant", text };
    }
    return null;
  }
  if (type === "event_msg") {
    const payload = getRecord(parsed.payload);
    const payloadType = typeof payload?.type === "string" ? payload.type : "";
    const message = typeof payload?.message === "string" ? payload.message : "";
    if (payloadType === "user_message" && message) {
      return { type: "user", text: message };
    }
    if (payloadType === "agent_message" && message) {
      return { type: "assistant", text: message };
    }
    return null;
  }

  const text = extractTextFromRawLine(raw);
  return { type, text: text || raw };
}

function normalizeLogLine(line: string): SubagentLogEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const event = normalizeParsedLog(parsed, trimmed);
    return event && typeof parsed.ts === "string" ? { ...event, ts: parsed.ts } : event;
  } catch {
    return { type: "stdout", text: trimmed };
  }
}

function visibleOutputText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || isNoisyStderr(trimmed)) return undefined;
  try {
    return normalizeLogLine(trimmed)?.text?.trim() || undefined;
  } catch {
    return trimmed;
  }
}

async function latestOutputFromLogs(
  logsPath: string
): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(logsPath, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean).slice(-50).reverse();
    for (const line of lines) {
      const text = normalizeLogLine(line)?.text?.trim();
      if (text) return text.slice(0, 500);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function toRun(
  dataDir: string,
  runId: string,
  scope?: RunScope
): Promise<SubagentRun | null> {
  if (!runId || runId === "." || runId === ".." || path.basename(runId) !== runId) return null;
  const paths = runPaths(dataDir, runId);
  const config = await readJson<StoredConfig>(paths.config);
  if (!config) return null;
  const owner = config.owner ?? "local";
  if (scope && (owner !== scope.owner || (scope.agentId !== undefined && config.agentId !== scope.agentId))) return null;
  const state = await readJson<StoredState>(paths.state);
  const progress = await readJson<StoredProgress>(paths.progress);
  let status = state?.status ?? "done";
  if ((status === "running" || (status === "starting" && config.runtime === "pi-sdk")) &&
      !(config.runtime === "pi-sdk" ? liveRunsById.has(runId) : isProcessAlive(state?.pid, state?.startedAt))) {
    status = state?.exitCode === 0 ? "done" : "error";
  }
  return {
    id: config.id,
    label: config.label,
    parent: config.parent,
    projectId: config.projectId,
    sliceId: config.sliceId,
    cli: config.cli,
    runtime: config.runtime,
    provider: config.provider,
    owner,
    agentId: config.agentId,
    mode: config.mode,
    sessionId: config.sessionId,
    toolCallId: config.toolCallId,
    cwd: config.cwd,
    prompt: config.prompt,
    model: config.model,
    profile: config.profile,
    reasoningEffort: config.reasoningEffort,
    status,
    pid: state?.pid,
    cliSessionId: state?.cliSessionId,
    startedAt: state?.startedAt ?? config.createdAt,
    lastActiveAt: progress?.lastActiveAt,
    latestOutput:
      visibleOutputText(progress?.latestOutput ?? "") ??
      (await latestOutputFromLogs(paths.logs)),
    updates: progress?.updates ?? [],
    output: state?.output,
    finishedAt: state?.finishedAt,
    exitCode: state?.exitCode ?? undefined,
    lastError: state?.lastError,
    archived: config.archived ?? false,
  };
}

async function writeProgress(
  paths: RunPaths,
  runId: string,
  lines: string[],
  events: unknown[],
): Promise<void> {
  const lastActiveAt = new Date().toISOString();
  const live = liveRunsById.get(runId);
  if (live) live.updatedAt = lastActiveAt;
  const current = await readJson<StoredProgress>(paths.progress);
  const updates = current?.updates ?? [];
  for (const event of events) {
    const update = formatProgressLine(event);
    if (update && update.text !== updates.at(-1)?.text) {
      updates.push({ ...update, at: lastActiveAt });
    }
  }
  const latestOutput = lines.map((line) => normalizeLogLine(line)?.text?.trim()).filter(Boolean).at(-1);
  await writeJson(paths.progress, {
    lastActiveAt,
    latestOutput: latestOutput?.slice(0, 500) ?? current?.latestOutput,
    updates: updates.slice(-20),
  } satisfies StoredProgress);
}

function progressNotifier(options: RuntimeOptions, runId: string, startedAt: string) {
  let lastSent = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const publish = async () => {
    const live = liveRunsById.get(runId);
    if (live?.startedAt !== startedAt || live.status !== "running") return;
    lastSent = Date.now();
    await notifyChanged(options, runId, "running");
  };
  return {
    cancel,
    async changed() {
      if (timer) return;
      const delay = lastSent + 1000 - Date.now();
      if (delay <= 0) {
        await publish();
        return;
      }
      timer = setTimeout(() => {
        void trackWork(withFinalization(runId, async () => {
          if (!timer) return;
          timer = undefined;
          await publish();
        }).catch((error: unknown) => {
          (options.logger ?? console).warn(`[subagents] failed to notify progress for ${runId}:`, error);
        }));
      }, delay).unref();
    },
  };
}

async function notifyChanged(
  options: RuntimeOptions,
  runId: string,
  status: SubagentRunStatus
): Promise<void> {
  const config = await readJson<StoredConfig>(runPaths(options.dataDir, runId).config);
  options.emit({
    type: "subagent_changed",
    runId,
    parent: config?.parent,
    owner: config?.owner ?? "local",
    agentId: config?.agentId,
    status,
  });
}

export function parseSubagentParent(
  value: string | undefined
): SubagentParent | undefined {
  return parseParent(value);
}

export function isSupportedSubagentCli(
  value: string
): value is SubagentRuntimeCli {
  return (SUPPORTED_SUBAGENT_CLIS as readonly string[]).includes(value);
}

function getUnsupportedSubagentCliError(value: string): string {
  return `Unsupported CLI: ${value}. Supported CLIs: ${SUPPORTED_SUBAGENT_CLIS.join(", ")}.`;
}

export function getLiveSubagentRunsByCwd(): Map<
  string,
  LiveSubagentRunSummary
> {
  const byCwd = new Map<string, LiveSubagentRunSummary>();
  for (const { runId, label, cli, cwd, status, startedAt, updatedAt } of liveRunsById.values()) {
    if (cli) byCwd.set(cwd, { runId, label, cli, cwd, status, startedAt, updatedAt });
  }
  return byCwd;
}

export async function listSubagentRuns(
  options: RuntimeOptions,
  filters: {
    scope?: RunScope;
    parent?: SubagentParent;
    status?: SubagentRunStatus;
    includeArchived?: boolean;
    sessionId?: string;
    cwd?: string;
    projectId?: string;
    sliceId?: string;
  } = {}
): Promise<SubagentRun[]> {
  await fs.mkdir(runsRoot(options.dataDir), { recursive: true });
  const entries = await fs.readdir(runsRoot(options.dataDir), {
    withFileTypes: true,
  });
  const runs: SubagentRun[] = [];
  const cwd = filters.cwd ? await canonicalPath(filters.cwd) : undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const run = await toRun(options.dataDir, entry.name, filters.scope);
    if (!run) continue;
    if (!filters.includeArchived && run.archived) continue;
    if (filters.sessionId !== undefined && run.sessionId !== filters.sessionId) continue;
    if (filters.parent && parentKey(run.parent) !== parentKey(filters.parent)) {
      continue;
    }
    if (filters.status && run.status !== filters.status) continue;
    if (cwd && (await canonicalPath(run.cwd)) !== cwd) continue;
    if (filters.projectId && run.projectId !== filters.projectId) continue;
    if (filters.sliceId && run.sliceId !== filters.sliceId) continue;
    runs.push(run);
  }
  return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export async function getSubagentRun(
  options: RuntimeOptions,
  runId: string,
  scope?: RunScope
): Promise<SubagentRun | null> {
  return toRun(options.dataDir, runId, scope);
}

export async function startSubagentRun(
  options: RuntimeOptions,
  input: StartSubagentInput
): Promise<SubagentRun> {
  const owner = input.owner ?? input.reportBack?.owner ?? "local";
  const scope = { owner, agentId: input.agentId };
  return withRunCapacity(options, scope, () => startSubagentRunReserved(options, { ...input, owner }));
}

function withRunCapacity<T>(options: RuntimeOptions, scope: RunScope, operation: () => Promise<T>): Promise<T> {
  const dataDir = path.resolve(options.dataDir);
  return withReservation(JSON.stringify(["start", dataDir, scope.owner, scope.agentId]), async () => {
    const cap = options.maxActiveRuns ?? 8;
    if (scope.agentId !== undefined) {
      const active = new Set((await listSubagentRuns(options, { scope, includeArchived: true }))
        .filter((run) => run.status === "starting" || run.status === "running").map(({ id }) => id));
      for (const run of liveRunsById.values()) {
        if (run.dataDir === dataDir && run.owner === scope.owner && run.agentId === scope.agentId &&
            (run.status === "starting" || run.status === "running")) active.add(run.runId);
      }
      if (active.size >= cap) throw new Error(`Subagent active run limit reached (maxActiveRuns: ${cap}).`);
    }
    return operation();
  });
}

async function withReservation<T>(key: string, operation: () => Promise<T>): Promise<T> {
  return withSerializedKey(key, operation);
}

async function startSubagentRunReserved(
  options: RuntimeOptions,
  input: StartSubagentInput
): Promise<SubagentRun> {
  options.signal?.throwIfAborted();
  if (input.runtime !== "pi-sdk" && !isSupportedSubagentCli(input.cli)) {
    throw new Error(getUnsupportedSubagentCliError(input.cli));
  }
  const cwd = path.resolve(input.cwd);
  if (!(await isDirectory(cwd))) throw new Error(`cwd does not exist: ${cwd}`);
  if (!input.prompt.trim()) throw new Error("prompt is required");
  if (!input.label.trim()) throw new Error("label is required");

  const runs = await listSubagentRuns(options, {
    scope: { owner: input.owner ?? "local", agentId: input.agentId },
    parent: input.parent,
    includeArchived: true,
  });
  const label = input.label.trim();
  if (runs.some((run) =>
    run.agentId === input.agentId && run.label === label && (input.mode ? run.sessionId === input.sessionId : !run.mode)
  )) {
    throw new Error(`Subagent label already exists for parent: ${label}`);
  }

  const executePi = input.runtime === "pi-sdk" ? await preparePi(options, input) : undefined;
  const runId = createRunId();
  const paths = runPaths(options.dataDir, runId);
  return withReservation(path.resolve(paths.config), async () => {
    options.signal?.throwIfAborted();
    const config: StoredConfig = {
      ...input, id: runId, label, cwd, createdAt: new Date().toISOString(), archived: false,
    };
    await writeJson(paths.config, config);
    await appendJsonl(paths.history, {
      ts: config.createdAt,
      type: "subagent.started",
      data: { cli: input.cli, runtime: input.runtime, label },
    });
    const captureAnswer = input.mode === "sync";
    const { settled } = executePi
      ? await launchPiAttempt(options, config, input.prompt, executePi, captureAnswer)
      : await spawnRunProcess(options, config, input.prompt, undefined, captureAnswer);
    const run = await toRun(options.dataDir, runId);
    if (!run) throw new Error("Failed to read created subagent run");
    if (captureAnswer) synchronousResults.set(run, settled);
    return run;
  });
}

async function preparePi(options: RuntimeOptions, config: RunTarget & { agentId?: string; reasoningEffort?: string }) {
  if (!options.preparePiSubagent || config.runtime !== "pi-sdk" || !config.agentId) {
    throw new Error("Pi-SDK subagents require the agent subagent tool.");
  }
  return options.preparePiSubagent({
    agentId: config.agentId, provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort,
    signal: options.signal, workspace: options.workspace, parentTools: options.parentTools,
  });
}

async function launchPiAttempt(
  options: RuntimeOptions,
  config: StoredConfig,
  prompt: string,
  executePi: Awaited<ReturnType<PreparePiSubagent>>,
  captureAnswer: boolean
) {
  const runId = config.id;
  const paths = runPaths(options.dataDir, runId);
  const { state, settled } = await beginAttempt(options, config, prompt, undefined, captureAnswer);
  const progress = progressNotifier(options, runId, state.startedAt);
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const initialized = (async () => {
    await writeJson(paths.state, { ...state, status: "running" } satisfies StoredState);
    liveRunsById.set(runId, { ...liveRunsById.get(runId)!, status: "running" });
    reportActiveWork(options);
    await notifyChanged(options, runId, "running");
  })();
  const completion = trackWork(initialized.then(async () => {
    let writing = Promise.resolve();
    let outcome: Awaited<ReturnType<typeof executePi>>;
    try {
      outcome = await executePi({
        cwd: config.cwd, sessionFile: paths.piSession, prompt, signal: controller.signal,
        onEvent(event) {
          const ts = new Date().toISOString();
          writing = writing.then(async () => {
            const line = JSON.stringify({ ...event, ts });
            await fs.appendFile(paths.logs, `${line}\n`);
            await writeProgress(paths, runId, [line], [event]);
            await progress.changed();
          });
          writing.catch(() => controller.abort());
        },
      });
    } catch (error) {
      outcome = { status: "error", error: error instanceof Error ? error.message : String(error) };
    }
    let interrupted = controller.signal.aborted;
    try {
      await writing;
    } catch {
      interrupted = false;
      outcome = { status: "error", error: "Failed to write subagent logs." };
    }
    progress.cancel();
    await finishRun(options, runId, {
      status: interrupted ? "interrupted" : outcome.status,
      lastError: interrupted ? undefined : outcome.error,
    }, state.startedAt);
  }).finally(() => {
    options.signal?.removeEventListener("abort", abort);
    if (activePiRuns.get(runId)?.controller === controller) activePiRuns.delete(runId);
  }));
  activePiRuns.set(runId, { controller, completion });
  await initialized;
  return { settled };
}

export async function resumeSubagentRun(
  options: RuntimeOptions,
  runId: string,
  input: ResumeSubagentInput
): Promise<SubagentRun> {
  const scope = input.owner === undefined ? undefined : { owner: input.owner, agentId: input.native?.agentId };
  const existing = await getSubagentRun(options, runId, scope);
  if (!existing) throw new Error(`Subagent not found: ${runId}`);
  if (existing.runtime === "pi-sdk" && !input.native) throw new Error(PI_TOOL_ONLY);
  const paths = runPaths(options.dataDir, runId);
  return withRunCapacity(options, { owner: existing.owner ?? "local", agentId: existing.agentId }, () =>
    withReservation(path.resolve(paths.config), async () => {
      const config = await readJson<StoredConfig>(paths.config);
      if (!config) throw new Error(`Subagent not found: ${runId}`);
      if (input.owner !== undefined && config.reportBack && config.reportBack.owner !== input.owner &&
          (config.reportBack.target === "main" || !("roomId" in config.reportBack.target))) {
        throw new SubagentReportOwnerError("Only the report owner can resume this subagent.");
      }
      const run = await toRun(options.dataDir, runId, scope);
      if (!run) throw new Error(`Subagent not found: ${runId}`);
      // A child can exit before its output and report have been collected.
      if (liveRunsById.has(runId) || run.status === "running" || run.status === "starting") {
        throw new Error(
          "Subagent run is active; interrupt or wait before resuming."
        );
      }
      if (!input.prompt.trim()) throw new Error("prompt is required");
      options.signal?.throwIfAborted();
      const executePi = config.runtime === "pi-sdk" ? await preparePi(options, config) : undefined;
      options.signal?.throwIfAborted();
      if (input.native) {
        config.mode = input.native.mode;
        config.toolCallId = input.native.toolCallId;
        config.sessionId = input.native.sessionId;
        config.reportBack = input.reportBack;
        await writeJson(paths.config, config);
      } else if (input.reportBack && (config.reportBack || input.enableReportBack === true)) {
        config.reportBack = input.reportBack;
        await writeJson(paths.config, config);
      }
      const captureAnswer = input.native?.mode === "sync";
      const { settled } = executePi
        ? await launchPiAttempt(options, config, input.prompt, executePi, captureAnswer)
        : await spawnRunProcess(options, config, input.prompt, run.cliSessionId, captureAnswer);
      const resumed = await toRun(options.dataDir, runId);
      if (!resumed) throw new Error(`Subagent not found: ${runId}`);
      if (captureAnswer) synchronousResults.set(resumed, settled);
      return resumed;
    }));
}

async function beginAttempt(
  options: RuntimeOptions,
  config: StoredConfig,
  prompt: string,
  sessionId: string | undefined,
  captureAnswer: boolean
) {
  const runId = config.id;
  const paths = runPaths(options.dataDir, runId);
  const existingState = await readJson<StoredState>(paths.state);
  const sessionFile = existingState?.piSessionFile ?? paths.piSession;
  const now = Date.now();
  if (config.reportBack) {
    const previous = existingState ? Date.parse(existingState.startedAt) : 0;
    lastReportTimestamp = Math.max(now, lastReportTimestamp + 1, (previous || 0) + 1);
  }
  const previous = existingState ? Date.parse(existingState.startedAt) : 0;
  const startedAt = new Date(Math.max(config.reportBack ? lastReportTimestamp : now, previous + 1)).toISOString();
  const state: StoredState = {
    pid: undefined,
    cliSessionId: sessionId,
    piSessionFile: config.cli === "pi" || config.runtime === "pi-sdk" ? sessionFile : undefined,
    startedAt,
    status: "starting",
  };
  await writeJson(paths.state, state);
  await writeJson(paths.progress, { lastActiveAt: startedAt });
  liveRunsById.set(runId, {
    runId,
    label: config.label,
    cli: config.cli,
    owner: config.owner ?? "local",
    agentId: config.agentId,
    dataDir: path.resolve(options.dataDir),
    cwd: config.cwd,
    status: "starting",
    startedAt,
    updatedAt: startedAt,
  });
  await appendJsonl(paths.logs, {
    type: "event_msg",
    ts: startedAt,
    payload: { type: "user_message", message: prompt },
  });
  const logsOffset = config.reportBack || captureAnswer ? (await fs.stat(paths.logs)).size : undefined;
  const reportAttempt = config.reportBack && {
    key: `${runId}:${startedAt}`,
    label: config.label,
    destination: config.reportBack,
  };
  if (reportAttempt) activeReportAttempts.set(runId, reportAttempt);
  // The attempt stays registered until the serialized terminal mutation
  // commits or stands down: an interrupt racing the draining persistence
  // chain must still find the same attempt, and the winner elects the
  // report together with the committed state.
  // One attempt identity even without report-back, so callers can await it.
  const attemptKey = `${runId}:${startedAt}`;
  const settled = trackAttempt(attemptKey, captureAnswer, logsOffset);
  return { state, settled };
}

function cliSessionId(cli: SubagentRuntimeCli, event: Record<string, unknown>): unknown {
  switch (cli) {
    case "codex": return event.type === "thread.started" ? event.thread_id : undefined;
    case "claude": return event.type === "system" ? event.session_id : undefined;
    case "pi": return event.type === "session" ? event.id : undefined;
    case "opencode": return event.sessionID;
    case "grok": return event.type === "system" && event.subtype === "init" ? event.session_id : undefined;
    case "antigravity": return event.event === "init" ? event.conversation_id : undefined;
  }
}

async function spawnRunProcess(
  options: RuntimeOptions,
  config: StoredConfig,
  prompt: string,
  sessionId: string | undefined,
  captureAnswer: boolean
) {
  const runId = config.id;
  const paths = runPaths(options.dataDir, runId);
  const cli = config.cli;
  if (!cli) throw new Error("CLI subagent runtime is missing its command.");
  const existing = await readJson<StoredState>(paths.state);
  const args = buildArgs(cli, prompt, {
    sessionId,
    sessionFile: existing?.piSessionFile ?? paths.piSession,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
  });
  const resolved = await resolveCliCommand(cli, args);
  const { state, settled } = await beginAttempt(options, config, prompt, sessionId, captureAnswer);
  const startedAt = state.startedAt;
  const child = spawn(resolved.command, resolved.args, {
    cwd: config.cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Give the last pipe data time to arrive after exit. A descendant can
  // inherit the pipes, so close alone cannot determine completion.
  const completion = new Promise<FinishedRun>((resolve) => {
    let drainTimer: NodeJS.Timeout | undefined;
    const exited = (exitCode: number | null, signal: NodeJS.Signals | null) => ({
      status: exitCode === 0 ? "done" as const : "error" as const,
      exitCode,
      signal,
      lastError: exitCode === 0 ? undefined : `process exited (code ${exitCode ?? "null"})`,
    });
    child.once("error", (error) => resolve({
      status: "error", exitCode: null, signal: null, lastError: error.message,
    }));
    child.once("close", (exitCode, signal) => {
      clearTimeout(drainTimer);
      resolve(exited(exitCode, signal));
    });
    child.once("exit", (exitCode, signal) => {
      drainTimer = setTimeout(() => resolve(exited(exitCode, signal)), 100);
    });
  });

  const progress = progressNotifier(options, runId, startedAt);
  // The child repeats its session id on every line; persist it once per attempt.
  let lastSessionId: string | undefined = sessionId;

  let releasePersistence!: () => void;
  const initialized = new Promise<void>((resolve) => {
    releasePersistence = resolve;
  });
  let sessionWrites = initialized;

  // Serializes one attempt's session-ID writes against its terminal
  // mutation: a write queued before interrupt finalizes first (and then the
  // terminal guard skips the restore); a write holding the queue delays the
  // interrupt behind it. The memo updates only after the write succeeds, so
  // a failed write never suppresses retrying the same session ID.
  const recordSessionId = (nextSessionId: string): Promise<void> =>
    withSerializedKey(runMutationKey(runId), async () => {
      await __subagentTestHooks.sessionWriteGate?.();
      if (__subagentTestHooks.failNextSessionWrite) {
        __subagentTestHooks.failNextSessionWrite = false;
        throw new Error("injected session write failure");
      }
      const current = await readJson<StoredState>(paths.state);
      // Never restore `running` over a committed terminal state, and never
      // let a straggler from a superseded attempt touch the new attempt.
      if (current && current.status !== "running" && current.status !== "starting") return;
      if (current?.startedAt && current.startedAt !== state.startedAt) return;
      await writeJson(paths.state, {
        ...(current ?? state),
        cliSessionId: nextSessionId,
      } satisfies StoredState);
      lastSessionId = nextSessionId;
    }).catch((error: unknown) => {
      (options.logger ?? console).warn(
        `[subagents] failed to record session id for ${runId}:`,
        error
      );
    });

  const appendAttemptOutput = (chunk: Buffer | string, lines: string[], events: unknown[] = []) =>
    withFinalization(runId, async () => {
      await initialized;
      const live = liveRunsById.get(runId);
      if (!live || live.startedAt !== startedAt || live.status !== "running") return;
      if (chunk.length) await fs.appendFile(paths.logs, chunk);
      if (!lines.length) return;
      await writeProgress(paths, runId, lines, events);
      await progress.changed();
    }).catch((error: unknown) => {
      (options.logger ?? console).warn(`[subagents] failed to write output for ${runId}:`, error);
    });

  const decoder = new StringDecoder("utf8");
  let partialLine = "";
  let drained = false;
  const collectStdout = (chunk?: Buffer) => {
    const lines = (partialLine + (chunk ? decoder.write(chunk) : decoder.end())).split(/\r?\n/);
    partialLine = chunk ? lines.pop() ?? "" : "";
    const events = lines.flatMap((line) => {
      try {
        const event = getRecord(JSON.parse(line));
        return event ? [event] : [];
      } catch {
        return [];
      }
    });
    // Finish an unterminated line before any later attempt appends to this log.
    const appended = appendAttemptOutput(chunk ?? (lines[0] ? "\n" : ""), lines, events);
    sessionWrites = trackWork(Promise.all([sessionWrites, appended]).then(async () => {
      for (const event of events) {
        const nextSessionId = cliSessionId(cli, event);
        if (typeof nextSessionId === "string" && nextSessionId && nextSessionId !== lastSessionId) {
          await recordSessionId(nextSessionId);
        }
      }
    }));
  };

  child.stdout.on("data", (chunk: Buffer) => {
    if (!drained) collectStdout(chunk);
  });

  child.stderr.on("data", (chunk: Buffer) => {
    if (drained) return;
    const text = chunk.toString("utf8");
    const lines = text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.stringify({ type: "stderr", text: line }))
      .join("\n");
    if (!lines) return;
    void trackWork(appendAttemptOutput(`${lines}\n`, text.split(/\r?\n/)));
  });

  void trackWork(completion.then(async (patch) => {
    if (activeChildren.get(runId) === child) activeChildren.delete(runId);
    // Do NOT drop the report attempt here: interruptSubagentRun racing this
    // drain must still find it, and the loser stands down without consuming it.
    // Serialize final state with the output collected during the pipe drain.
    // The terminal mutation itself runs inside the per-run queue, after every
    // queued session-ID write, looks the attempt up, and elects its report
    // only after the terminal state is durably committed.
    drained = true;
    collectStdout();
    await sessionWrites;
    progress.cancel();
    await finishRun(options, runId, patch, state.startedAt);
  }));

  // Node drains untouched pipes after exit, so install all handlers before yielding.
  try {
    activeChildren.set(runId, child);
    await writeJson(paths.state, {
      ...state,
      pid: child.pid,
      status: "running",
    } satisfies StoredState);
    liveRunsById.set(runId, {
      ...liveRunsById.get(runId)!,
      status: "running",
      startedAt,
      updatedAt: new Date().toISOString(),
    });
    reportActiveWork(options);
    await notifyChanged(options, runId, "running");
  } finally {
    releasePersistence();
  }
  return { settled };
}

async function attemptOutput(
  options: RuntimeOptions, runId: string, offset: number | undefined
): Promise<string> {
  if (offset === undefined) return "(no output)";
  try {
    const raw = await fs.readFile(runPaths(options.dataDir, runId).logs);
    for (const line of raw.subarray(offset).toString("utf8").split(/\r?\n/).reverse()) {
      const event = normalizeLogLine(line);
      const text = event?.text?.trim();
      if (!event || !text) continue;
      if (event.type === "assistant" || event.type === "result") return text;
      if (event.type === "item.completed" && JSON.parse(line).item?.type === "agent_message") return text;
    }
  } catch (error) {
    (options.logger ?? console).warn(`[subagents] failed to read report output for ${runId}:`, error);
  }
  return "(no output)";
}

async function finishRun(
  options: RuntimeOptions,
  runId: string,
  patch: FinishedRun,
  attemptStartedAt?: string
): Promise<void> {
  const queued = withFinalization(runId, () =>
    finishRunLocked(options, runId, patch, attemptStartedAt)
  );
  __subagentTestHooks.onFinishQueued?.(runId, patch.status);
  return queued;
}

// Runs inside the per-run queue. Elects the terminal outcome and its report
// together, persists them, and only then delivers the report — so an
// exit-vs-interrupt race can never commit a state without its report, and a
// queued session-ID write can never restore `running` afterwards.
// The attempt is looked up here (never passed in): it stays registered from
// spawn until the winner commits, so an interrupt racing a drained exit
// path finds the same attempt, and a failed write leaves it unclaimed for
// the retry.
async function finishRunLocked(
  options: RuntimeOptions,
  runId: string,
  patch: FinishedRun,
  attemptStartedAt?: string
): Promise<void> {
    const paths = runPaths(options.dataDir, runId);
    const attemptKey = attemptStartedAt ? `${runId}:${attemptStartedAt}` : undefined;
    const fail = (error: unknown): never => {
      if (attemptKey) settleAttempt(attemptKey, error);
      throw error;
    };
    // Teardown (or deleteSubagentRun) may have removed the run while a straggler
    // finalizer was queued; never resurrect a deleted run (mkdir during a
    // concurrent recursive removal surfaces as ENOTEMPTY).
    if (!(await isDirectory(paths.dir))) {
      if (attemptKey) settleAttempt(attemptKey);
      return;
    }
    const current = await readJson<StoredState>(paths.state);
    // A straggler from a superseded attempt (child exited after a resume started
    // a new attempt) must not overwrite the new attempt's state.
    if (current?.startedAt && attemptStartedAt && current.startedAt !== attemptStartedAt) {
      if (attemptKey) settleAttempt(attemptKey);
      return;
    }
    // Exactly one terminal mutation wins per attempt: a terminal state is never
    // overwritten, so interrupt-after-exit and exit-after-interrupt agree.
    if (current && current.status !== "running" && current.status !== "starting") {
      if (attemptKey) settleAttempt(attemptKey);
      return;
    }
    // Look the attempt up now, but claim it only after the terminal state
    // below is durably committed: a failed write must leave the attempt
    // registered and unclaimed so a retrying interrupt still reports.
    const settlement = attemptKey ? attemptSettlements.get(attemptKey) : undefined;
    const output = await attemptOutput(options, runId, settlement?.logsOffset);
    const finishedAt = new Date().toISOString();
    if (__subagentTestHooks.failNextTerminalWrite) {
      __subagentTestHooks.failNextTerminalWrite = false;
      const error = new Error("injected terminal write failure");
      (options.logger ?? console).warn(
        `[subagents] failed to persist terminal state for ${runId}:`,
        error
      );
      fail(error);
    }
    try {
      await writeJson(paths.state, {
        ...(current ?? { startedAt: finishedAt }),
        ...patch,
        finishedAt,
        ...(settlement?.logsOffset !== undefined && { output: Array.from(output).slice(0, 2000).join("") }),
      } satisfies StoredState);
      await appendJsonl(paths.history, {
        ts: finishedAt,
        type: "subagent.finished",
        data: patch,
      });
    } catch (error) {
      // Never swallow a terminal persistence failure: the disk still says
      // `running`, so keep the live entry and reject the attempt instead of
      // resolving the drain as if the run had settled.
      (options.logger ?? console).warn(
        `[subagents] failed to persist terminal state for ${runId}:`,
        error
      );
      fail(error);
    }
    // Persistence succeeded: elect the report now, build its payload, and
    // consume the registration — all still inside the serialized section.
    const active = attemptKey ? activeReportAttempts.get(runId) : undefined;
    const matched = active && active.key === attemptKey ? active : undefined;
    const claimed = claimReport(matched);
    if (matched && activeReportAttempts.get(runId) === matched) activeReportAttempts.delete(runId);
    const report = options.report;
    let result: SubagentReportInput | undefined;
    if (claimed && report) {
      const { instruction, ...target } = claimed.destination;
      const reportOutput = Array.from(output).slice(-2000).join("");
      const details = [
        `Subagent ${claimed.label} (${runId}) finished with status ${patch.status}.`,
        patch.lastError && `Error: ${patch.lastError}`,
        instruction && `Instruction: ${instruction}`,
      ].filter(Boolean).join("\n");
      result = {
        ...target,
        label: claimed.label,
        requestId: `subagent:${claimed.key}`,
        runId,
        attempt: attemptStartedAt,
        finishedAt,
        status: patch.status,
        ...(patch.lastError && { error: patch.lastError }),
        ...(instruction && { instruction }),
        output: reportOutput,
        text: `${details}\n\n${reportOutput}\n\nUse the subagent tool with action "status" or "logs" and runId "${runId}".`,
      };
    }
    // Publish liveness, notify, and settle first.
    const currentLive = liveRunsById.get(runId);
    if (currentLive) {
      liveRunsById.set(runId, {
        ...currentLive,
        status: patch.status,
        updatedAt: finishedAt,
      });
      reportActiveWork(options);
    }
    await notifyChanged(options, runId, patch.status);
    liveRunsById.delete(runId);
    reportActiveWork(options);
    if (attemptKey) {
      const note = "\n[Output truncated. Use the subagent logs action for the rest.]";
      const result = settlement?.captureAnswer ? {
        status: patch.status, error: patch.lastError,
        output: output.length > 20_000 ? output.slice(0, 20_000 - note.length) + note : output,
      } : undefined;
      settleAttempt(attemptKey, undefined, result);
    }
    if (result && report) {
      const message = result;
      void trackWork(Promise.resolve().then(() => report(message)).catch((error: unknown) => {
        (options.logger ?? console).warn(`[subagents] failed to deliver report for ${runId}:`, error);
      }));
    }
}

export async function interruptSubagentRun(
  options: RuntimeOptions,
  runId: string,
  expectedAttempt?: string
): Promise<SubagentRun> {
  const paths = runPaths(options.dataDir, runId);
  return withReservation(path.resolve(paths.config), () => interruptSubagentRunLocked(options, runId, expectedAttempt));
}

async function interruptSubagentRunLocked(
  options: RuntimeOptions,
  runId: string,
  expectedAttempt?: string
): Promise<SubagentRun> {
  const run = await toRun(options.dataDir, runId);
  if (!run) throw new Error(`Subagent not found: ${runId}`);
  // Idempotent: a stored terminal state is never re-finalized. Go by the
  // stored status rather than the liveness-derived one, so an explicit
  // interrupt can still settle a run whose terminal persistence failed (disk
  // still says `running` while its pid is already gone).
  const stored = await readJson<StoredState>(runPaths(options.dataDir, runId).state);
  const active = stored
    ? stored.status === "running" || stored.status === "starting"
    : run.status === "running" || run.status === "starting";
  if (!active || (expectedAttempt && expectedAttempt !== stored?.startedAt)) return run;
  const pi = activePiRuns.get(runId);
  if (pi) {
    pi.controller.abort();
    await pi.completion;
    return (await toRun(options.dataDir, runId)) ?? run;
  }
  const child = activeChildren.get(runId);
  if (child && !child.killed) child.kill("SIGTERM");
  else if (run.pid) {
    try {
      process.kill(run.pid, "SIGTERM");
    } catch {
      // Already stopped.
    }
  }
  // The attempt stays registered; the serialized terminal mutation looks it
  // up and elects the report together with the winning outcome.
  await finishRun(options, runId, {
    status: "interrupted",
    exitCode: null,
    signal: "SIGTERM",
    lastError: undefined,
  }, run.startedAt);
  const interrupted = await toRun(options.dataDir, runId);
  if (!interrupted) throw new Error(`Subagent not found: ${runId}`);
  return interrupted;
}

export async function setSubagentArchived(
  options: RuntimeOptions,
  runId: string,
  archived: boolean
): Promise<SubagentRun> {
  const paths = runPaths(options.dataDir, runId);
  return withReservation(path.resolve(paths.config), async () => {
    const config = await readJson<StoredConfig>(paths.config);
    if (!config) throw new Error(`Subagent not found: ${runId}`);
    await writeJson(paths.config, { ...config, archived } satisfies StoredConfig);
    const run = await toRun(options.dataDir, runId);
    if (!run) throw new Error(`Subagent not found: ${runId}`);
    await notifyChanged(options, runId, run.status);
    return run;
  });
}

export async function deleteSubagentRun(
  options: RuntimeOptions,
  runId: string
): Promise<void> {
  const paths = runPaths(options.dataDir, runId);
  return withReservation(path.resolve(paths.config), async () => {
    const run = await toRun(options.dataDir, runId);
    if (!run) throw new Error(`Subagent not found: ${runId}`);
    if (liveRunsById.has(runId) || run.status === "running" || run.status === "starting") {
      await interruptSubagentRunLocked(options, runId);
    }
    await withFinalization(runId, async () => {
      await fs.rm(paths.dir, { recursive: true, force: true });
      activeReportAttempts.delete(runId);
      for (const key of reportedAttempts) {
        if (key.startsWith(`${runId}:`)) reportedAttempts.delete(key);
      }
      for (const key of attemptSettlements.keys()) {
        if (!key.startsWith(`${runId}:`)) continue;
        settleAttempt(key, new Error("Subagent was deleted."));
        attemptSettlements.delete(key);
      }
      options.emit({
        type: "subagent_changed",
        runId,
        parent: run.parent,
        owner: run.owner,
        agentId: run.agentId,
        status: run.status,
      });
    });
  });
}

export async function getSubagentLogs(
  options: RuntimeOptions,
  runId: string,
  since: number,
  completeLines = false,
): Promise<{ cursor: number; events: SubagentLogEvent[] }> {
  const paths = runPaths(options.dataDir, runId);
  let stat;
  try {
    stat = await fs.stat(paths.logs);
  } catch {
    return { cursor: 0, events: [] };
  }
  const cursor = Math.min(since, stat.size);
  const handle = await fs.open(paths.logs, "r");
  try {
    const length = stat.size - cursor;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, cursor);
    const read = buffer.subarray(0, bytesRead);
    // A follow request must leave a pending line for the next cursor.
    const end = completeLines ? read.lastIndexOf(0x0a) + 1 : bytesRead;
    const events = read
      .toString("utf8", 0, end)
      .split(/\r?\n/)
      .map(normalizeLogLine)
      .filter((event): event is SubagentLogEvent => event !== null);
    return { cursor: cursor + end, events };
  } finally {
    await handle.close();
  }
}

/** Byte cursors match the HTTP log reader at line boundaries. A long event
 * carries an additional text offset until all of its text has been returned. */
export async function getSubagentToolLogs(options: RuntimeOptions, run: SubagentRun, since: number | string) {
  const [offset, textOffset = 0] = String(since).split(":").map(Number);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(textOffset) || textOffset < 0) {
    throw new Error("Invalid since cursor");
  }
  const paths = runPaths(options.dataDir, run.id);
  const file = await fs.readFile(paths.logs).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return Buffer.alloc(0);
    throw error;
  });
  let cursor = Math.min(file.length, offset);
  const events: SubagentLogEvent[] = [];
  let budget = 7800;
  let skip = textOffset;
  while (cursor < file.length) {
    const newline = file.indexOf(10, cursor);
    if (newline === -1 && (run.status === "running" || run.status === "starting")) break;
    const end = newline === -1 ? file.length : newline;
    const next = newline === -1 ? end : end + 1;
    const event = normalizeLogLine(file.toString("utf8", cursor, end));
    if (event) {
      const current = skip ? { ...event, text: event.text?.slice(skip) } : event;
      const size = JSON.stringify(current).length + 1;
      if (size > budget) {
        if (events.length) break;
        const text = current.text ?? "";
        let length = Math.min(text.length, 7000);
        while (length > 0 && JSON.stringify({ ...current, text: text.slice(0, length) }).length >= budget) {
          length = Math.floor(length / 2);
        }
        if (length === 0) {
          events.push({ type: event.type.slice(0, 100), text: "[Log metadata exceeded the tool output limit.]" });
          cursor = next;
          break;
        }
        return { cursor: `${cursor}:${skip + length}`, events: [{ ...current, text: text.slice(0, length) }] };
      }
      events.push(current);
      budget -= size;
    }
    skip = 0;
    cursor = next;
  }
  return { cursor, events };
}
