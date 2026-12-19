import { fetchRunWindow, fetchTeamRunWindow } from "../../api/feed";
import { createComputed, createEffect, createMemo, createResource, mapArray, onCleanup, type Accessor } from "solid-js";
import { gatewayKey, type GatewayName } from "../../api/gateway";
import { createStore, reconcile } from "solid-js/store";
import type { ScheduleRun } from "@mage/shared/types";
import { fetchScheduleRuns, fetchScheduleRunTrace, fetchSchedules, type ScheduleJob } from "../../api/schedules";
import { usePrivateItemsVisibility, visibleJobs } from "../../lib/private-items";
import { createScheduleActions } from "../../lib/schedule-actions";
import { isSingleUser, type Requester } from "../../lib/requester";

const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const month = new Intl.DateTimeFormat(undefined, { month: "short" });
const day = new Intl.DateTimeFormat(undefined, { day: "numeric" });
const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

export function formatNextRun(at: number) {
  const rest = at - Date.now() <= 6 * 86_400_000 ? time.format(at) : `${day.format(at)} ${month.format(at)}`;
  return `${weekday.format(at)} ${rest}`;
}

export function formatRunStart(start: string) {
  const at = Date.parse(start);
  return `${weekday.format(at)} ${day.format(at)} ${month.format(at)}, ${time.format(at)}`;
}

type JobRuns = { key: string; latest: ScheduleRun[]; lastFinished?: ScheduleRun };

function firstLine(text: string | undefined) {
  return text?.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
}

function isDurableRun(run: ScheduleRun) {
  return run.pinnedSession !== true && run.sessionId?.startsWith("job:");
}

async function readLegacyOutcome(agent: string, jobId: string, run: ScheduleRun, gateway: GatewayName) {
  const { messages } = await fetchScheduleRunTrace(agent, jobId, run.id, gateway);
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant" || !message.content.some((block) => block.type === "text" && block.text.trim())) continue;
    const final = message.content.findLast((block) => block.type === "text");
    if (final?.type === "text") return firstLine(final.text);
  }
}

async function readOutcome(agent: string, jobId: string, run: ScheduleRun, requester: Requester, isAdmin: boolean) {
  if (!run.sessionId) return;
  if (!isDurableRun(run)) return readLegacyOutcome(agent, jobId, run, requester.gateway);
  if (requester.gateway !== undefined || !requester.ready || requester.unknown) return;

  const signal = AbortSignal.timeout(15_000);
  const ownRun = isSingleUser(requester) || (typeof run.storageOwnerId === "string" && run.storageOwnerId === requester.user?.id);
  const teamRun = requester.multiUser && run.storageOwnerId === null && !!requester.user && requester.isStaff && isAdmin;
  const feed = ownRun ? await fetchRunWindow(agent, run.sessionId, {}, 50, signal)
    : teamRun ? await fetchTeamRunWindow(agent, run.sessionId, 50, signal) : undefined;
  for (const item of [...(feed?.items ?? [])].reverse()) {
    if (item.role === "assistant" && (item.text.trim() || item.reply?.trim())) {
      return firstLine(item.reply ?? item.text);
    }
  }
}

export function createAgentJobs(agentId: Accessor<string | undefined>, gateway: Accessor<GatewayName>, requester: Accessor<Requester>, open: Accessor<boolean> = () => false) {
  const { showPrivateItems } = usePrivateItemsVisibility();
  const target = createMemo(() => {
    const id = agentId();
    const current = requester();
    if (!id || !current.ready || current.unknown) return false as const;
    const viewer = JSON.stringify([current.multiUser, current.user?.id, current.user?.role, current.isStaff, current.isSuperadmin]);
    const host = gateway();
    return { key: gatewayKey(host, id, viewer), agentId: id, gateway: host };
  }, false, { equals: (before, after) => before === false || after === false ? before === after : before.key === after.key });
  const identity = () => {
    const scope = target();
    return scope && scope.key;
  };
  const [loaded, { refetch }] = createResource(target, async ({ key, agentId, gateway }, { value }): Promise<{
    key: string; jobs: ScheduleJob[]; error?: string;
  }> => {
    try {
      return { key, jobs: await fetchSchedules(agentId, gateway) };
    } catch (cause) {
      return { key, jobs: value?.key === key ? value.jobs : [], error: cause instanceof Error ? cause.message : "Failed to load scheduled jobs." };
    }
  });
  const current = () => loaded.latest?.key === identity() ? loaded.latest : undefined;
  const [rows, setRows] = createStore<ScheduleJob[]>([]);
  createComputed(() => setRows(reconcile(current()?.jobs ?? [])));
  const actions = createScheduleActions(identity, () => ({ agentId: agentId()!, gateway: gateway() }), requester, refetch);
  const jobs = createMemo(() => visibleJobs(current() ? rows : [], requester().user?.id,
    !requester().isSuperadmin || showPrivateItems()));
  const seenEvents = new Set<string>();
  const [jobEvents, setJobEvent] = createStore<Record<string, string>>({});
  createComputed(() => {
    void identity();
    seenEvents.clear();
    setJobEvent(reconcile({}));
  });
  const noteJobEvent = (run: string) => {
    if (!identity() || seenEvents.has(run)) return;
    seenEvents.add(run);
    const job = jobs().find((candidate) => run.startsWith(`job:${candidate.id}:`));
    if (job) setJobEvent(job.id, run);
    // A feed event can arrive while a list read is in flight. Start a fresh read.
    void refetch();
  };
  const monitoring = () => requester().enableCronMonitoring;
  const histories = createMemo(mapArray(() => monitoring() ? jobs() : [], (job) => {
    const running = createMemo(() => job.state?.runningForMs !== undefined);
    const [result, { refetch: refreshRuns }] = createResource(
      () => {
        const scope = target();
        if (!scope) return false as const;
        return { ...scope, jobId: job.id, lastRunAt: job.state?.lastRunAtMs, running: running(), event: jobEvents[job.id] };
      },
      async ({ key, agentId, gateway, jobId }, { value }): Promise<JobRuns | undefined> => {
        try {
          const runs = await fetchScheduleRuns(agentId, jobId, gateway);
          runs.sort((a, b) => Number(b.status === "running") - Number(a.status === "running")
            || Date.parse(b.startedAt) - Date.parse(a.startedAt));
          return { key, latest: runs.slice(0, 3), lastFinished: runs.find((run) => run.status !== "running") };
        } catch {
          return value?.key === key ? value : undefined;
        }
      },
    );
    const read = () => result.latest?.key === identity() ? result.latest : undefined;
    const [outcomes, setOutcome] = createStore<Record<string, string>>({});
    const attempted = new Set<string>();
    let generation = 0;
    createComputed(() => {
      void identity();
      generation++;
      attempted.clear();
      setOutcome(reconcile({}));
    });
    onCleanup(() => { generation++; });
    createEffect(() => {
      const agent = agentId();
      const viewer = requester();
      const isAdmin = actions.isAdmin();
      const mine = generation;
      if (agent === undefined || !open()) return;
      for (const run of read()?.latest ?? []) {
        if (run.status !== "ok" || !run.finishedAt || run.runKind !== "woke_agent" || !run.sessionId || attempted.has(run.id)) continue;
        attempted.add(run.id);
        void readOutcome(agent, job.id, run, viewer, isAdmin).then((text) => {
          if (text && generation === mine) setOutcome(run.id, text);
        }).catch(() => undefined);
      }
    });
    return {
      id: job.id,
      read,
      outcome: (runId: string) => outcomes[runId],
      refreshIfRunning: () => {
        if (!result.loading && read()?.latest[0]?.status === "running") void refreshRuns();
      },
    };
  }));
  const refresh = () => { if (!loaded.loading) void refetch(); };
  createEffect(() => {
    const listRunning = jobs().some((job) => job.state?.runningForMs !== undefined);
    const ledgerRunning = histories().some((entry) => entry.read()?.latest[0]?.status === "running");
    if (!identity() || !(listRunning || ledgerRunning || (monitoring() && open()))) return;
    const poll = setInterval(() => {
      refresh();
      for (const entry of histories()) entry.refreshIfRunning();
    }, 2_000);
    onCleanup(() => clearInterval(poll));
  });
  const historyByJob = createMemo(() => new Map(histories().map((entry) => [entry.id, entry])));
  const history = (id: string) => historyByJob().get(id)?.read();
  const runs = (id: string) => history(id)?.latest;
  const outcome = (jobId: string, runId: string) => historyByJob().get(jobId)?.outcome(runId);
  const attention = () => {
    const failed = jobs().filter((job) => (job.state?.lastStatus ?? history(job.id)?.lastFinished?.status) === "error");
    if (failed.length === 1) return `Last ${failed[0].name} run failed`;
    if (failed.length > 1) return `${failed.length} jobs failed on their last run`;
  };
  const nextHint = () => {
    let next: { name: string; at: number } | undefined;
    for (const job of jobs()) {
      const at = job.state?.nextRunAtMs;
      if (job.enabled !== false && at !== undefined && (!next || at < next.at)) next = { name: job.name, at };
    }
    if (next) return `Next: ${next.name}, ${formatNextRun(next.at)}`;
  };
  return { jobs, runs, outcome, monitoring, agentId, actions, attention, nextHint, refresh, noteJobEvent,
    loading: () => !!agentId() && (!identity() || (loaded.loading && !current())), error: () => current()?.error };
}
