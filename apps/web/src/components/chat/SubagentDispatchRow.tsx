import { Icon } from "../ui/Icon";
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import type { FeedToolCall, SubagentRun } from "@mage/shared/types";
import { createCopyFeedback } from "../CopyButton";
import { ThreadWorking } from "./ThreadWorking";
import { subagentElapsed, subagentIsRunning, type ChatSubagents } from "./chat-subagents";
import { subagentGist, subagentSummary } from "./subagent-gist";

const working = { icon: "loader-circle", label: "Working", verb: "working" } as const;
export const subagentStatuses = {
  starting: working,
  running: working,
  done: { icon: "circle-check", label: "Done", verb: "finished" },
  error: { icon: "circle-x", label: "Failed", verb: "failed" },
  interrupted: { icon: "circle-stop", label: "Stopped", verb: "stopped" },
} as const;

const cliNames = {
  pi: "Pi CLI",
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  grok: "Grok",
};
const pastTense: Record<string, string> = { Reading: "Read", Searching: "Searched", Fetching: "Fetched", Running: "Ran", Using: "Used" };
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", hour12: true });

export function subagentDispatchArgs(call: Pick<FeedToolCall, "name" | "arguments">) {
  if (call.name !== "subagent" || !call.arguments || typeof call.arguments !== "object") return;
  const args = call.arguments as Record<string, unknown>;
  if (args.action !== "start" && args.action !== "resume") return;
  return {
    label: typeof args.label === "string" ? args.label : undefined,
    mode: args.mode === "async" ? "async" : "sync",
    prompt: typeof args.prompt === "string" ? args.prompt : undefined,
    runId: typeof args.runId === "string" ? args.runId : undefined,
  };
}

function ProgressTime(props: { at: string }) {
  const text = () => clock.formatToParts(Date.parse(props.at))
    .filter(({ type }) => type !== "dayPeriod").map(({ value }) => value).join("").trim();
  return <time datetime={props.at}>{text()}</time>;
}

export function SubagentDispatchRow(props: {
  call: FeedToolCall;
  chat: ChatSubagents;
  agentName?: string;
  flashing?: string;
  modelName?: (run: SubagentRun) => string | undefined;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const [stopping, setStopping] = createSignal(false);
  const [stopError, setStopError] = createSignal(false);
  const flashing = () => props.flashing === props.call.id;
  createEffect(() => {
    if (flashing()) setExpanded(true);
  });
  const args = createMemo(() => subagentDispatchArgs(props.call));
  const run = () => props.chat.byCall().get(props.call.id);
  const callRunning = () => props.call.status === "running";
  const seen = callRunning() ? props.chat.firstSeen(props.call.id) : Date.now();
  createEffect(on(callRunning, (running, previous) => {
    props.chat.observeCall(props.call.id, running);
    if (previous && !running && !run()) void props.chat.refresh();
  }));

  const running = () => { const current = run(); return current ? subagentIsRunning(current) : callRunning(); };
  const status = () => subagentStatuses[run()?.status ?? "running"];
  const label = () => run()?.label ?? args()?.label ?? props.chat.byId().get(args()?.runId ?? "")?.label ?? "run";
  const mode = () => run()?.mode ?? args()?.mode;
  const startedAt = () => run()?.startedAt ?? new Date(seen).toISOString();
  const finishedAt = () => run()?.finishedAt;
  const elapsed = () => subagentElapsed(Date.parse(startedAt()), running()
    ? props.chat.now() : Date.parse(finishedAt() ?? startedAt()), running() ? "timer" : "duration");
  const updates = () => run()?.updates ?? [];
  const done = () => run()?.status === "done";
  const gist = () => running() ? updates().at(-1)?.text : done() || run()?.status === "error"
    ? subagentGist({ error: run()?.lastError, status: run()?.status === "error" ? "error" : "done", text: run()?.output ?? "" }) : undefined;
  const meta = () => {
    const current = run();
    const runtime = current?.runtime === "pi-sdk" ? "Pi SDK" : current?.cli && cliNames[current.cli];
    const model = current?.runtime === "pi-sdk" ? props.modelName?.(current) ?? current.model : current?.model;
    return [
      current?.profile, runtime, model,
      mode() === "async"
        ? running() ? "Runs in the background, reports back here" : "Ran in the background, reported back here"
        : `${props.agentName ?? "The agent"} ${running() ? "waits" : "waited"} for the result`,
    ].filter(Boolean).join(" · ");
  };
  const { feedback, copy } = createCopyFeedback(async () => {
    const current = run();
    if (!current) return false;
    await navigator.clipboard.writeText(current.id);
    return true;
  });
  async function stop(id: string) {
    setStopError(false);
    setStopping(true);
    try {
      await props.chat.stop(id);
    } catch {
      setStopError(true);
    } finally {
      setStopping(false);
    }
  }

  return <Show when={args() && !props.chat.disabled() && (run() || callRunning())}>
    <div class="feed-subagent subagent-dispatch" data-status={run()?.status ?? "running"}
      data-subagent-call={props.call.id} classList={{ "subagent-dispatch-flash": flashing() }}>
      <div class="subagent-dispatch-header">
        <button type="button" class="feed-subagent-toggle" aria-expanded={expanded()} onClick={() => setExpanded(!expanded())}>
          <Icon name="chevron-right" class="feed-subagent-chevron" aria-hidden="true" />
          <Show when={running()} fallback={<Icon name={status().icon} class="feed-subagent-status" role="img" aria-label={status().label} />}>
            <ThreadWorking decorative />
          </Show>
          <span class="feed-subagent-summary">
            Subagent <b>{label()}</b> {status().verb}
            <Show when={!running()}>{run()?.status === "done" ? " in " : " after "}{elapsed()}</Show>
            <Show when={gist()}><span class="feed-subagent-gist"> · {gist()}</span></Show>
          </span>
          <Show when={running()}><span class="subagent-elapsed">{elapsed()}</span></Show>
          <Show when={!running() && finishedAt()}>{(at) =>
            <time datetime={at()}>{clock.format(Date.parse(at()))}</time>
          }</Show>
        </button>
        <Show when={!running() && mode() === "async" && run()}>{(current) =>
          <button type="button" class="subagent-link subagent-report-link" onClick={() => props.chat.showReport(current())}>See report</button>
        }</Show>
      </div>
      <Show when={expanded()}>
        <div class="feed-subagent-details subagent-dispatch-details">
          <div class="subagent-meta">{meta()}</div>
          <Show when={args()?.prompt || run()?.prompt}>{(prompt) => <p class="subagent-task"><b>Task:</b> <span>{prompt()}</span></p>}</Show>
          <ol class="subagent-progress">
            <li><ProgressTime at={startedAt()} /><span>Started</span></li>
            <For each={updates()}>{(update, index) => {
              const latest = () => running() && index() === updates().length - 1;
              const line = () => !running() && update.kind === "tool"
                ? update.text.replace(/^\w+/, (verb) => pastTense[verb] ?? verb) : update.text;
              return <li classList={{ "subagent-progress-current": latest() }}><ProgressTime at={update.at} />
                <span>{line()}{latest() && !line().endsWith("…") ? "…" : ""}</span></li>;
            }}</For>
            <Show when={!running() && finishedAt()}>{(at) =>
              <li><ProgressTime at={at()} /><span>{run()?.status === "done" ? "Finished" : status().label}</span></li>
            }</Show>
          </ol>
          <Show when={done() && subagentSummary(run()?.output ?? "")}>{(text) => <p class="subagent-result">{text()}</p>}</Show>
          <Show when={run()}>{(current) =>
            <div class="subagent-actions">
              <Show when={running()}>
                <button type="button" class="subagent-link" disabled={stopping()}
                  onClick={() => void stop(current().id)}>Stop subagent</button>
              </Show>
              <button type="button" class="subagent-link" onClick={() => props.chat.openLog(current())}>View log</button>
              <button type="button" class="subagent-link" aria-label="Copy run ID" title={current().id}
                data-feedback={feedback() || undefined} onClick={copy}><span role="status">{feedback() || "Copy run ID"}</span></button>
            </div>
          }</Show>
          <Show when={stopError()}><span class="feed-subagent-error" role="alert">Couldn’t stop the subagent.</span></Show>
        </div>
      </Show>
    </div>
  </Show>;
}
