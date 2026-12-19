import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { SubagentRun, WsSubagentChangedEvent } from "@mage/shared/types";
import { fetchChatSubagents, interruptChatSubagent } from "../../api/subagents";

export const subagentIsRunning = (run: SubagentRun) => run.status === "starting" || run.status === "running";

export function subagentElapsed(started: number, ended: number, format: "duration" | "timer" = "duration") {
  const seconds = Math.max(0, Math.floor((ended - started) / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = String(seconds % 60).padStart(2, "0");
  return format === "timer" ? `${minutes}:${remainder}` : `${minutes}m ${remainder}s`;
}

export function createChatSubagents(agentId: string, conversation: string, showReport: (run: SubagentRun) => void, beforeOpen?: (open: () => void) => void) {
  const [runs, setRuns] = createSignal<SubagentRun[]>([]);
  const [disabled, setDisabled] = createSignal(false);
  const [calls, setCalls] = createSignal<{ id: string; running: boolean }[]>([]);
  const [now, setNow] = createSignal(Date.now());
  const [log, setLog] = createSignal<SubagentRun>();
  const openLog = (run: SubagentRun | undefined) => {
    if (run && beforeOpen) beforeOpen(() => setLog(run));
    else setLog(run);
  };
  const [logRevision, setLogRevision] = createSignal(0);
  const firstSeen = new Map<string, number>();
  const lifetime = new AbortController();
  const byCall = createMemo(() => new Map(runs().flatMap((run) => run.toolCallId ? [[run.toolCallId, run] as const] : [])));
  const byId = createMemo(() => new Map(runs().map((run) => [run.id, run])));
  const background = createMemo(() => runs()
    .filter((run) => run.mode === "async" && !!run.toolCallId && subagentIsRunning(run))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt)));
  const active = createMemo(() => !disabled() && (background().length > 0 || calls().some((call) => {
    const run = byCall().get(call.id);
    return run ? subagentIsRunning(run) : call.running;
  })));
  let fetching = false;
  let queued = false;

  async function refresh() {
    if (lifetime.signal.aborted || disabled()) return;
    if (fetching) {
      queued = true;
      return;
    }
    fetching = true;
    try {
      const result = await fetchChatSubagents(agentId, conversation, AbortSignal.any([
        lifetime.signal, AbortSignal.timeout(4500),
      ]));
      if (lifetime.signal.aborted) return;
      setDisabled(result === null);
      setRuns(result?.items ?? []);
    } catch {
      // Keep the last snapshot while the gateway reconnects.
    } finally {
      fetching = false;
      if (queued) {
        queued = false;
        void refresh();
      }
    }
  }

  void refresh();
  createEffect(() => {
    if (!active()) return;
    setNow(Date.now());
    const clock = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(() => { void refresh(); }, 5000);
    onCleanup(() => { clearInterval(clock); clearInterval(poll); });
  });
  onCleanup(() => lifetime.abort());

  return {
    agentId, byCall, byId, disabled, background, now, log, openLog, logRevision, showReport, refresh,
    firstSeen(id: string) {
      const at = firstSeen.get(id) ?? Date.now();
      firstSeen.set(id, at);
      return at;
    },
    observeCall(id: string, running: boolean) {
      const call = { id, running };
      setCalls((current) => [...current, call]);
      onCleanup(() => setCalls((current) => current.filter((entry) => entry !== call)));
    },
    changed(event: WsSubagentChangedEvent) {
      if (event.agentId && event.agentId !== agentId) return;
      void refresh();
      if (log()?.id === event.runId) setLogRevision((value) => value + 1);
    },
    async stop(id: string) {
      await interruptChatSubagent(agentId, id);
      void refresh();
    },
  };
}

export type ChatSubagents = ReturnType<typeof createChatSubagents>;
