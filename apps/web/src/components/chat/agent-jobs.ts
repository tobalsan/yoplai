import { fetchRunWindow, fetchTeamRunWindow } from "../../api/feed";
import { createComputed, createEffect, createMemo, createResource, createSignal, mapArray, onCleanup, type Accessor } from "solid-js";
import { gatewayKey, type GatewayName } from "../../api/gateway";
import { createStore, reconcile } from "solid-js/store";
import type { ScheduleRun } from "@mage/shared/types";
import { createSchedule, fetchScheduleRuns, fetchScheduleRunTrace, fetchSchedules, runScheduleNow, ScheduleAlreadyRunningError, type NewSchedule, type ScheduleJob } from "../../api/schedules";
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
  const [loaded, { refetch: refetchList }] = createResource(target, async ({ key, agentId, gateway }, { value }): Promise<{
    key: string; jobs: ScheduleJob[]; error?: string;
  }> => {
    try {
      return { key, jobs: await fetchSchedules(agentId, gateway) };
    } catch (cause) {
      return { key, jobs: value?.key === key ? value.jobs : [], error: cause instanceof Error ? cause.message : "Failed to load scheduled jobs." };
    }
  });
  const current = () => loaded.latest?.key === identity() ? loaded.latest : undefined;
  let latestListRefresh: Promise<unknown>;
  async function refreshList() {
    const key = identity();
    if (!key) return;
    let response: Promise<unknown> = Promise.resolve(refetchList(false));
    latestListRefresh = response;
    // Solid discards superseded resource responses. Wait for the read that supplies the visible list.
    while (true) {
      await response;
      if (identity() !== key || response === latestListRefresh) return;
      response = latestListRefresh;
    }
  }
  const [rows, setRows] = createStore<ScheduleJob[]>([]);
  createComputed(() => setRows(reconcile(current()?.jobs ?? [])));
  const actions = createScheduleActions(identity, () => ({ agentId: agentId()!, gateway: gateway() }), requester, refreshList);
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
    void refreshList();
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
    const read = () => {
      // The first history read for a new job must not suspend the panel as focus moves to its name.
      if (result.state === "unresolved" || result.state === "pending") return;
      return result.latest?.key === identity() ? result.latest : undefined;
    };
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
  const refresh = () => { if (!loaded.loading) void refreshList(); };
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
  const [starting, setStarting] = createStore<Record<string, boolean>>({});
  const [runNotice, setRunNotice] = createSignal<string>();
  const [creating, setCreating] = createSignal(false);
  const [dirty, setDirty] = createSignal(false);
  let actionGeneration = 0;
  createComputed(() => {
    void identity();
    actionGeneration++;
    setStarting(reconcile({}));
    setRunNotice(undefined);
    setCreating(false);
    setDirty(false);
  });
  onCleanup(() => { actionGeneration++; });
  const canCreate = () => !!target();
  const canRun = (job: ScheduleJob) => canCreate() &&
    (isSingleUser(requester()) || !job.ownerUserId || job.ownerUserId === requester().user?.id);
  const isRunning = (job: ScheduleJob) => job.state?.runningForMs !== undefined || runs(job.id)?.[0]?.status === "running";
  async function runNow(job: ScheduleJob) {
    const scope = target();
    if (!scope || !canRun(job) || starting[job.id] || isRunning(job)) return;
    const generation = actionGeneration;
    const live = () => generation === actionGeneration && identity() === scope.key;
    setStarting(job.id, true);
    actions.setError(null);
    setRunNotice(undefined);
    try {
      await runScheduleNow(scope.agentId, job.id, scope.gateway);
      if (live() && !monitoring()) setRunNotice(`Started ${job.name}.`);
      if (live()) await refreshList();
    } catch (error) {
      if (!live()) return;
      const conflict = error instanceof ScheduleAlreadyRunningError;
      actions.setError(conflict ? `${job.name} is already running.` : error instanceof Error ? error.message : "Failed to start the job.");
      if (conflict || (error instanceof Error && "status" in error && error.status === 403)) await refreshList();
    } finally {
      if (live()) setStarting(job.id, false);
    }
  }
  async function create(input: NewSchedule): Promise<{ job: ScheduleJob } | { error: string } | undefined> {
    const scope = target();
    if (!scope || creating()) return;
    const generation = actionGeneration;
    const live = () => generation === actionGeneration && identity() === scope.key;
    setCreating(true);
    actions.setError(null);
    try {
      let result: { job: ScheduleJob } | { error: string };
      try {
        result = { job: await createSchedule(scope.agentId, input, scope.gateway) };
      } catch (error) {
        result = { error: error instanceof Error ? error.message : "Failed to create scheduled job." };
      }
      if (!live()) return;
      await refreshList();
      if (live()) return result;
    } finally {
      if (live()) setCreating(false);
    }
  }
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
    canCreate, canRun, isRunning, runNow, starting, runNotice, create, creating, identity, dirty, setDirty,
    loading: () => !!agentId() && (!identity() || (loaded.loading && !current())), error: () => current()?.error };
}
