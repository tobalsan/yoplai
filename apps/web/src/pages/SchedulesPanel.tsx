import { A } from "@solidjs/router";
import { createEffect, createMemo, createResource, For, onCleanup, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { fetchSchedules, type ScheduleJob } from "../api/schedules";
import { ScopeIcon } from "../components/CredentialScopeTabs";
import { isSingleUser, useRequester } from "../lib/requester";
import { usePrivateItemsVisibility, visibleJobs } from "../lib/private-items";
import { gatewayKey } from "../api/gateway";

import { createScheduleActions, MODES } from "../lib/schedule-actions";
import { describeSchedule, elapsedTime, jobSummary, scheduleDeleteDescription } from "../lib/schedule-format";

export { MODES } from "../lib/schedule-actions";
export { describeSchedule } from "../lib/schedule-format";

export function SchedulesPanel(props: { agentId: string; agentName: string; gateway?: string }) {
  const requester = useRequester(() => props.gateway);
  const singleUser = () => isSingleUser(requester());
  const { showPrivateItems } = usePrivateItemsVisibility();
  // The identity of the list: the gateway and the agent. Jobs, actions, and dialogs belong to one identity.
  const identity = createMemo(() => gatewayKey(props.gateway, props.agentId));
  const [loaded, { refetch }] = createResource(
    () => ({ agentId: props.agentId, gateway: props.gateway }),
    async ({ agentId, gateway }, { value }): Promise<{ key: string; jobs: ScheduleJob[]; error?: string }> => {
      const key = gatewayKey(gateway, agentId);
      try {
        return { key, jobs: await fetchSchedules(agentId, gateway) };
      } catch (cause) {
        // Keep earlier jobs only for the same gateway and agent.
        return { key, jobs: value?.key === key ? value.jobs : [], error: cause instanceof Error ? cause.message : "Failed to load scheduled jobs." };
      }
    }
  );
  // Data of another gateway or agent is never current data.
  const current = () => { const latest = loaded.latest; return latest?.key === identity() ? latest : undefined; };
  const result = { get loading() { return loaded.loading; }, get latest() { return current(); } };
  const [jobs, setJobs] = createStore<ScheduleJob[]>([]);
  const visible = createMemo(() => visibleJobs(jobs, requester().user?.id,
    !requester().isSuperadmin || showPrivateItems()));
  createEffect(() => setJobs(reconcile(result.latest?.jobs ?? [])));
  createEffect(() => {
    if (!requester().enableCronMonitoring) return;
    const poll = setInterval(() => { if (!result.loading) void refetch(); }, 2_000);
    onCleanup(() => clearInterval(poll));
  });
  const actions = createScheduleActions(identity, () => ({ agentId: props.agentId, gateway: props.gateway }), requester, refetch);
  const { error, changeMode, toggleEnabled, openDelete, closeDelete, confirmDelete, confirming, deleting, deleteError } = actions;
  createEffect(() => {
    if (!confirming()) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") closeDelete(); };
    document.addEventListener("keydown", onKey);
    onCleanup(() => document.removeEventListener("keydown", onKey));
  });

  return (
    <section class="schedules" role="tabpanel">
      <style>{SCHEDULES_STYLES}</style>
      <header class="schedules-head">
        <h2>Scheduled jobs</h2>
        <p>Jobs this agent runs on its own. Ask it in chat to change or remove one.</p>
      </header>
      <Show when={error()}>{(text) => <p class="schedules-error" role="alert">{text()}</p>}</Show>
      <Show when={result.loading && !result.latest}><p class="schedules-note">Loading scheduled jobs…</p></Show>
      <Show when={result.latest?.error}>{(text) => <p class="schedules-error" role="alert">{text()}</p>}</Show>
      <Show when={result.latest !== undefined && !result.latest.error && visible().length === 0}>
        <p class="schedules-note">No scheduled jobs yet.</p>
      </Show>
      <Show when={visible().length > 0}>
        <ul class="schedule-list">
          <For each={visible()}>{(job) => {
            const { mode, foreignMine, attribution, enabled, toggling, canToggle, deleteTitle, toggleTitle, modeTitle, canChangeMode } = actions.forJob(job);
            return (
              <li class="schedule" data-paused={enabled() ? undefined : ""} data-read-only={foreignMine() ? "" : undefined}>
                <span class="schedule-mark" aria-hidden="true">
                  <svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="7" /><path d="M10 6v4l2.5 1.75" /></svg>
                </span>
                <div class="schedule-main">
                  <div class="schedule-title">
                    <Show when={requester().enableCronMonitoring} fallback={<strong>{job.name}</strong>}>
                      <A href={`/agents/${encodeURIComponent(props.agentId)}/schedules/${encodeURIComponent(job.id)}/runs`}><strong>{job.name}</strong></A>
                    </Show>
                    <Show when={!enabled()}><span class="schedule-paused">{job.pausedReason?.kind === "credentials" ? "Paused: credentials" : "Paused"}</span></Show>
                    <Show when={requester().enableCronMonitoring && job.state?.runningForMs !== undefined}>
                      <span class="schedule-running">Running {elapsedTime(job.state?.runningForMs ?? 0)}</span>
                    </Show>
                  </div>
                  <div class="schedule-when">
                    <span>{describeSchedule(job.schedule)}</span>
                    <Show when={job.schedule.tz}><span class="schedule-tz">{job.schedule.tz}</span></Show>
                  </div>
                  <Show when={jobSummary(job)}>
                    {(summary) => <p class="schedule-prompt" title={summary()}>{summary()}</p>}
                  </Show>
                  <Show when={attribution()}>{(name) => <p class="schedule-prompt">{name()}</p>}</Show>
                </div>
                <Show when={!singleUser()}>
                  <div class="schedule-mode">
                    <span class="schedule-mode-label">Runs with</span>
                    <div class="schedule-mode-switch" role="radiogroup" aria-label={`Credentials for ${job.name}`}>
                      <For each={MODES}>{(option) => (
                        <button
                          type="button"
                          role="radio"
                          aria-checked={mode() === option.mode}
                          title={modeTitle(option.mode, option.title)}
                          disabled={!canChangeMode(option.mode)}
                          onClick={() => void changeMode(job, option.mode)}
                        >
                          <ScopeIcon scope={option.mode === "owner" ? "personal" : "team"} class="schedule-mode-icon" />
                          {option.label}
                        </button>
                      )}</For>
                    </div>
                  </div>
                </Show>
                <div class="schedule-toggle">
                  <span class="schedule-mode-label" aria-hidden="true">{enabled() ? "On" : "Off"}</span>
                  <button
                    type="button"
                    role="switch"
                    class="schedule-switch"
                    aria-checked={enabled()}
                    aria-label={`Run ${job.name} on schedule`}
                    title={toggleTitle()}
                    disabled={!canToggle()}
                    aria-busy={toggling()}
                    onClick={() => void toggleEnabled(job, !enabled())}
                  >
                    <span class="schedule-switch-thumb" aria-hidden="true">
                      <Show when={!canToggle()}>
                        <svg viewBox="0 0 12 12"><rect x="3" y="5.5" width="6" height="4.5" rx="1" /><path d="M4.25 5.5V4a1.75 1.75 0 0 1 3.5 0v1.5" /></svg>
                      </Show>
                    </span>
                  </button>
                </div>
                <button
                  type="button"
                  class="schedule-delete"
                  aria-label={`Delete ${job.name}`}
                  title={deleteTitle()}
                  disabled={!canToggle()}
                  onClick={(event) => openDelete(job, event.currentTarget)}
                >
                  <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 6h12M8 6V4.5h4V6M6 6l.7 9.5h6.6L14 6M8.75 9v4M11.25 9v4" /></svg>
                </button>
              </li>
            );
          }}</For>
        </ul>
      </Show>
      <Show when={confirming()}>{(job) => (
        <div class="schedule-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) closeDelete(); }}>
          <div class="schedule-dialog" role="alertdialog" aria-modal="true" aria-labelledby="schedule-delete-title" aria-describedby="schedule-delete-desc">
            <h3 id="schedule-delete-title">Delete “{job().name}”?</h3>
            <p id="schedule-delete-desc">
              {scheduleDeleteDescription(job(), props.agentName, singleUser())}
            </p>
            <Show when={deleteError()}>{(text) => <p class="schedules-error" role="alert">{text()}</p>}</Show>
            <div class="schedule-dialog-actions">
              <button type="button" class="schedule-dialog-cancel" ref={(el) => queueMicrotask(() => el.focus())} disabled={deleting()} onClick={closeDelete}>Cancel</button>
              <button type="button" class="schedule-dialog-danger" disabled={deleting()} onClick={() => void confirmDelete()}>
                {deleting() ? "Deleting…" : "Delete job"}
              </button>
            </div>
          </div>
        </div>
      )}</Show>
      <Show when={result.latest !== undefined && !result.latest.error}>
        <p class="schedules-hint">If you want to add a new job, just ask {props.agentName}!</p>
      </Show>
    </section>
  );
}

export const SCHEDULES_STYLES = `
.schedules { max-width: 860px; margin-top: 28px; }
.schedules-head h2 { margin: 0 0 4px; color: var(--ink); font-size: 18px; font-weight: 650; letter-spacing: -0.01em; }
.schedules-head p { margin: 0 0 18px; color: var(--ink-muted); font-size: 13px; line-height: 1.5; }
.schedules-note { margin: 0 0 12px; color: var(--ink-muted); font-size: 13px; }
.schedules-hint { margin: 14px 2px 0; color: var(--ink-muted); font-size: 13px; }
.schedules-error { margin: 0 0 12px; color: var(--danger); font-size: 13px; }
.schedule-list {
  margin: 0; padding: 0; list-style: none; overflow: hidden;
  border: 1px solid var(--line-control); border-radius: 14px; background: var(--surface);
}
.schedule { display: flex; align-items: center; gap: 14px; padding: 14px 18px; transition: background-color .15s ease; }
.schedule + .schedule { border-top: 1px solid var(--line); }
.schedule:hover { background: color-mix(in srgb, var(--ink) 2.5%, transparent); }
.schedule-mark {
  flex: 0 0 auto; display: grid; place-items: center; width: 34px; height: 34px; border-radius: 10px;
  color: var(--ink); background: color-mix(in srgb, var(--ink) 10%, transparent);
}
.schedule[data-paused] .schedule-mark { color: var(--ink-muted); background: color-mix(in srgb, var(--ink-muted) 10%, transparent); }
.schedule-mark svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.schedule-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.schedule-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.schedule-title strong { color: var(--ink); font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.schedule-title a { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: inherit; text-decoration: none; }
.schedule-title a:hover { text-decoration: underline; }
.schedule[data-paused] .schedule-title strong { color: var(--ink-muted); }
.schedule-paused {
  flex: 0 0 auto; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600;
  color: var(--ink-muted); background: color-mix(in srgb, var(--ink-muted) 12%, transparent);
}
.schedule-running {
  flex: 0 0 auto; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums;
  color: var(--ink); background: color-mix(in srgb, var(--ink) 12%, transparent);
}
.schedule-running::before { content: ""; display: inline-block; width: 6px; height: 6px; margin-right: 5px; border-radius: 50%; background: currentColor; animation: schedule-running-pulse 1.5s ease-in-out infinite; }
@keyframes schedule-running-pulse { 50% { opacity: .3; } }
@media (prefers-reduced-motion: reduce) { .schedule-running::before { animation: none; } }
.schedule-when { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; color: var(--ink); font-size: 13px; }
.schedule-tz {
  padding: 1px 7px; border-radius: 6px; font-size: 11px; font-variant-numeric: tabular-nums;
  color: var(--ink-muted); background: var(--field);
}
.schedule-prompt {
  margin: 1px 0 0; color: var(--ink-faint); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.schedule-mode { flex: 0 0 auto; display: flex; flex-direction: column; align-items: flex-end; gap: 5px; }
.schedule-mode-label { color: var(--ink-muted); font-size: 11px; font-weight: 600; letter-spacing: .02em; text-transform: uppercase; }
.schedule-mode-switch {
  display: inline-flex; padding: 2px; gap: 2px; border-radius: 9px;
  background: var(--field);
  border: 1px solid var(--line);
}
.schedule-mode-switch button {
  display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px 4px 7px; border: 0; border-radius: 7px;
  background: transparent; color: var(--ink-muted); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer;
  transition: background-color .15s ease, color .15s ease, box-shadow .15s ease;
}
.schedule-mode-switch button:hover:not(:disabled):not([aria-checked="true"]) { color: var(--ink); }
.schedule-mode-switch button[aria-checked="true"] {
  background: var(--surface); color: var(--ink); font-weight: 600;
  box-shadow: 0 1px 2px color-mix(in srgb, var(--scrim) 30%, transparent);
}
.schedule-mode-switch button:focus-visible { outline: 2px solid color-mix(in srgb, var(--focus-ring) 55%, transparent); outline-offset: 1px; }
.schedule-mode-switch button:disabled { cursor: progress; }
.schedule[data-read-only] .schedule-mode-switch button:disabled { cursor: not-allowed; opacity: .55; }
.schedule-mode-icon { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; }
.schedule-mode-switch button[aria-checked="true"] .schedule-mode-icon { color: var(--ink); }
.schedule[data-paused] .schedule-when, .schedule[data-paused] .schedule-prompt { opacity: .6; }
.schedule-toggle {
  flex: 0 0 auto; display: flex; flex-direction: column; align-items: center; gap: 5px;
  padding-left: 14px; border-left: 1px solid var(--line);
}
.schedule-toggle .schedule-mode-label { min-width: 3ch; text-align: center; }
.schedule-switch {
  position: relative; width: 36px; height: 22px; padding: 0; border: 0; border-radius: 999px; cursor: pointer;
  background: color-mix(in srgb, var(--ink-muted) 28%, transparent);
  transition: background-color .2s ease;
}
.schedule-switch[aria-checked="true"] { background: var(--ink); }
.schedule-switch-thumb {
  position: absolute; top: 3px; left: 3px; width: 16px; height: 16px; border-radius: 50%;
  display: grid; place-items: center; background: var(--surface); color: var(--ink-muted);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--scrim) 55%, transparent);
  transition: transform .2s cubic-bezier(.3, .7, .4, 1);
}
.schedule-switch[aria-checked="true"] .schedule-switch-thumb { background: var(--on-ink); color: var(--ink); transform: translateX(14px); }
.schedule-switch-thumb svg { width: 10px; height: 10px; fill: none; stroke: currentColor; stroke-width: 1.3; stroke-linecap: round; }
.schedule-switch:focus-visible { outline: 2px solid color-mix(in srgb, var(--focus-ring) 55%, transparent); outline-offset: 2px; }
.schedule-switch[aria-busy="true"] { cursor: progress; }
.schedule-switch:disabled { cursor: not-allowed; opacity: .55; }
.schedule-delete {
  flex: 0 0 auto; display: grid; place-items: center; width: 30px; height: 30px; margin-left: -4px; padding: 0;
  border: 0; border-radius: 8px; background: transparent; color: var(--ink-muted); cursor: pointer;
  transition: background-color .15s ease, color .15s ease;
}
.schedule-delete svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.schedule-delete:hover:not(:disabled) { color: var(--danger); background: color-mix(in srgb, var(--danger) 10%, transparent); }
.schedule-delete:focus-visible { outline: 2px solid color-mix(in srgb, var(--focus-ring) 55%, transparent); outline-offset: 1px; }
.schedule-delete:disabled { cursor: not-allowed; opacity: .35; }
.schedule-dialog-backdrop {
  position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; padding: 20px;
  background: var(--scrim); animation: schedule-fade .15s ease;
}
.schedule-dialog {
  width: min(420px, 100%); padding: 22px 22px 18px; border-radius: 14px;
  background: var(--surface); border: 1px solid var(--line-control);
  box-shadow: 0 18px 48px color-mix(in srgb, var(--scrim) 70%, transparent); animation: schedule-pop .18s cubic-bezier(.3, .7, .4, 1);
}
.schedule-dialog h3 { margin: 0 0 8px; color: var(--ink); font-size: 16px; font-weight: 650; overflow-wrap: anywhere; }
.schedule-dialog p { margin: 0 0 14px; color: var(--ink-muted); font-size: 13px; line-height: 1.55; }
.schedule-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 6px; }
.schedule-dialog-actions button {
  padding: 7px 14px; border-radius: 8px; font: inherit; font-size: 13px; font-weight: 600; cursor: pointer;
  transition: background-color .15s ease, filter .15s ease;
}
.schedule-dialog-actions button:focus-visible { outline: 2px solid color-mix(in srgb, var(--focus-ring) 55%, transparent); outline-offset: 2px; }
.schedule-dialog-actions button:disabled { cursor: progress; opacity: .7; }
.schedule-dialog-cancel { border: 1px solid var(--line-control); background: transparent; color: var(--ink); }
.schedule-dialog-cancel:hover:not(:disabled) { background: color-mix(in srgb, var(--ink) 5%, transparent); }
.schedule-dialog-danger { border: 1px solid transparent; background: var(--danger); color: var(--on-danger); }
.schedule-dialog-danger:hover:not(:disabled) { filter: brightness(.92); }
@keyframes schedule-fade { from { opacity: 0; } }
@keyframes schedule-pop { from { opacity: 0; transform: translateY(6px) scale(.98); } }
@media (max-width: 640px) {
  .schedule { flex-wrap: wrap; }
  .schedule-main { flex-basis: calc(100% - 48px); }
  .schedule-mode { flex-direction: row; align-items: center; margin-left: 48px; }
  .schedule-toggle { flex-direction: row; padding-left: 0; border-left: 0; margin-left: auto; }
  .schedule-delete { margin-left: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .schedule, .schedule-mode-switch button, .schedule-switch, .schedule-switch-thumb, .schedule-delete { transition: none; }
  .schedule-dialog-backdrop, .schedule-dialog { animation: none; }
}
`;
