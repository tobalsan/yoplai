import { A, useNavigate } from "@solidjs/router";
import { createComputed, createEffect, createSignal, For, Show, onCleanup } from "solid-js";
import { MODES } from "../../lib/schedule-actions";
import { describeSchedule, elapsedTime, jobSummary, scheduleDeleteDescription } from "../../lib/schedule-format";
import { ActionMenu } from "../ui/ActionMenu";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Icon } from "../ui/Icon";
import { Switch } from "../ui/Switch";
import { formatNextRun, formatRunStart, type createAgentJobs } from "./agent-jobs";
import { Button } from "../ui/Button";
import { NewJobForm } from "./NewJobForm";
import "./JobsPanel.css";

const runStatuses = { ok: "Done", error: "Failed", interrupted: "Interrupted", running: "Running" };

export function JobsPanel(props: { agentName: string; state: ReturnType<typeof createAgentJobs> }) {
  const actions = props.state.actions;
  const navigate = useNavigate();
  const [now, setNow] = createSignal(Date.now());
  const [formOpen, setFormOpen] = createSignal(false);
  let panel!: HTMLDivElement;
  const closeForm = (jobId?: string) => {
    const identity = props.state.identity();
    setFormOpen(false);
    requestAnimationFrame(() => {
      if (!panel.isConnected || formOpen() || identity !== props.state.identity()) return;
      const title = jobId && Array.from(panel.querySelectorAll<HTMLElement>("[data-job-id]"))
        .find((element) => element.dataset.jobId === jobId);
      (title || panel.querySelector<HTMLElement>(".jobs-panel-new"))?.focus();
    });
  };
  createComputed(() => {
    void props.state.identity();
    setFormOpen(false);
  });
  createEffect(() => {
    if (!props.state.jobs().some((job) => props.state.runs(job.id)?.some((run) => run.status === "running"))) return;
    setNow(Date.now());
    const clock = setInterval(() => setNow(Date.now()), 1_000);
    onCleanup(() => clearInterval(clock));
  });
  onCleanup(actions.closeDelete);
  const list = () => <>
    <Show when={actions.error()}>{(error) => <p role="alert">{error()}</p>}</Show>
    <div aria-live="polite" role={props.state.runNotice() ? "status" : undefined}>{props.state.runNotice()}</div>
    <Show when={props.state.loading()}><p role="status">Loading scheduled jobs…</p></Show>
    <Show when={props.state.error()}>{(error) => <div role="alert">
      <p>{error()}</p><Button variant="secondary" onClick={props.state.refresh}>Try again</Button>
    </div>}</Show>
    <Show when={props.state.canCreate() || props.state.jobs().length}>
      <div class="jobs-panel-count">
        <Show when={props.state.jobs().length}>
          <h3>{props.state.jobs().length} {props.state.jobs().length === 1 ? "job" : "jobs"}</h3>
        </Show>
        <Show when={props.state.canCreate()}>
          <Button size="sm" icon="plus"
            classList={{ "jobs-panel-new": true }} onClick={() => setFormOpen(true)}>New job</Button>
        </Show>
      </div>
    </Show>
    <Show when={!props.state.loading() && !props.state.error() && !props.state.jobs().length}>
      <p>No scheduled jobs yet. {props.state.canCreate() ? `Create one, or ask ${props.agentName} in chat.` : `Ask ${props.agentName} in chat to create one.`}</p>
    </Show>
    <Show when={props.state.jobs().length}>
      <For each={props.state.jobs()}>{(job) => {
        const historyHref = () => `/agents/${encodeURIComponent(props.state.agentId()!)}/schedules/${encodeURIComponent(job.id)}/runs`;
        const { mode, attribution, enabled, toggling, canToggle, toggleTitle, deleteTitle, modeTitle, canChangeMode } = actions.forJob(job);
        return <section class="jobs-panel-job" classList={{ "jobs-panel-paused": !enabled() }}>
          <div class="jobs-panel-heading">
            <strong data-job-id={job.id} tabIndex={-1} title={jobSummary(job)}>{job.name}</strong>
            <div class="jobs-panel-actions">
              <Show when={props.state.canRun(job)}>
                <span title={props.state.starting[job.id] || props.state.isRunning(job) ? `${job.name} is running` : "Run now"}>
                  <button type="button" class="chat-toolbar-button jobs-panel-play"
                    aria-label={`Run ${job.name} now`} aria-busy={!!props.state.starting[job.id]}
                    disabled={props.state.starting[job.id] || props.state.isRunning(job)}
                    onClick={() => void props.state.runNow(job)}>
                    <Icon name="play" aria-hidden="true" />
                  </button>
                </span>
              </Show>
              <span title={toggleTitle()}><Switch aria-label={`Run ${job.name} on schedule`} checked={enabled()} busy={toggling()} title={toggleTitle()}
                disabled={!canToggle()} onChange={(next) => void actions.toggleEnabled(job, next)} /></span>
              <ActionMenu label={`More for ${job.name}`} class="chat-toolbar-button jobs-panel-more" fitViewport selection
                trigger={<Icon name="ellipsis" aria-hidden="true" />} items={[
                  ...(props.state.monitoring() ? [{ label: "Run history", onSelect: () => navigate(historyHref()) }] : []),
                  ...(actions.singleUser() ? [] : MODES.map((option) => ({
                    label: `Runs with ${option.label}`, checked: mode() === option.mode,
                    disabled: !canChangeMode(option.mode), reason: modeTitle(option.mode, option.title),
                    title: option.title, onSelect: () => void actions.changeMode(job, option.mode),
                  }))),
                  {
                    label: "Delete", danger: true, disabled: !canToggle(), reason: deleteTitle(),
                    onSelect: () => actions.openDelete(job),
                  },
                ]} />
            </div>
          </div>
          <div class="jobs-panel-when">
            {describeSchedule(job.schedule)}
            <Show when={job.schedule.tz && job.schedule.tz !== Intl.DateTimeFormat().resolvedOptions().timeZone}>
              {" ("}{job.schedule.tz}{")"}
            </Show>
            <Show when={enabled() ? job.state?.nextRunAtMs : undefined}>{(at) => <>{" · next "}{formatNextRun(at())}</>}</Show>
            <Show when={!actions.singleUser()}>{" · "}{mode() === "owner" ? "Mine" : "Team"}</Show>
            <Show when={!enabled()}>
              {" · "}<span classList={{ "jobs-panel-credentials": job.pausedReason?.kind === "credentials" }}>
                {job.pausedReason?.kind === "credentials" ? `Paused: reconnect ${job.pausedReason.integration}` : "Paused"}
              </span>
            </Show>
          </div>
          <Show when={attribution()}>{(name) => <div class="jobs-panel-attribution">{name()}</div>}</Show>
          <Show when={props.state.monitoring()}>
            <div class="jobs-panel-runs" aria-label={`Last runs of ${job.name}`} role="group">
              <For each={props.state.runs(job.id)} fallback={<Show when={props.state.runs(job.id)}><div class="jobs-panel-no-runs">No runs yet.</div></Show>}>{(run) => {
                const when = formatRunStart(run.startedAt);
                const status = runStatuses[run.status];
                const error = run.status === "error" || run.status === "interrupted" ? run.error : undefined;
                const outcome = () => run.status === "ok" ? props.state.outcome(job.id, run.id) : error?.split(/\r?\n/, 1)[0];
                return <A class="jobs-panel-run" href={`${historyHref()}/${encodeURIComponent(run.id)}`}
                  aria-label={`${status} run of ${job.name}, ${when}`}>
                  <time datetime={run.startedAt}>{when}</time>
                  <span class="jobs-panel-result">
                    <Show when={outcome()}>{(line) =>
                      <span class="jobs-panel-outcome" title={error ?? line()}>{line()}</span>
                    }</Show>
                    <span class="jobs-panel-status" data-status={run.status}>
                      <Show when={run.status !== "running"} fallback={<i aria-hidden="true" />}>
                        <Icon name={run.status === "ok" ? "check" : "circle-alert"} aria-hidden="true" />
                      </Show>
                      {status}
                    </span>
                  </span>
                  <span class="jobs-panel-duration">
                    {run.finishedAt ? elapsedTime(Date.parse(run.finishedAt) - Date.parse(run.startedAt))
                      : run.status === "running" ? elapsedTime(now() - Date.parse(run.startedAt)) : "—"}
                  </span>
                </A>;
              }}</For>
            </div>
          </Show>
        </section>;
      }}</For>
    </Show>
    <Show when={actions.confirming()}>{(job) => <ConfirmDialog danger title={`Delete “${job().name}”?`}
      description={scheduleDeleteDescription(job(), props.agentName, actions.singleUser())} confirmLabel="Delete job"
      onCancel={actions.closeDelete} onConfirm={actions.confirmDelete} error={actions.deleteError() ?? undefined} />}</Show>
  </>;

  return <div class="jobs-panel" ref={panel}>
    <Show when={formOpen()} fallback={list()}>
      <NewJobForm agentName={props.agentName} state={props.state} onCancel={() => closeForm()} onCreated={closeForm} />
    </Show>
  </div>;
}
