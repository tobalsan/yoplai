import { For, Match, Show, Switch, createResource, createSignal, onMount } from "solid-js";
import { getDurableMode, saveDurableMode } from "../api/durable-mode";
import { fetchModelQuota, saveModelQuotaSettings, type ModelQuotaSettings, type QuotaDisplay } from "../api/model-quota";
import { canUseFullView, detailLevel, setDetailLevel } from "../lib/detail-level";
import { showToast } from "../lib/toast";
import { Button } from "../components/ui/Button";
import { ArchivedRooms } from "../components/ArchivedRooms";
import "./AccountPage.css";

const detailOptions = [{ level: "simple", label: "Simple" }, { level: "full", label: "Full" }] as const;
const displayOptions = [{ display: "used", label: "Used" }, { display: "left", label: "Left" }] as const;

/** Gateway-wide usage rings: on/off, and whether rings and bars show the share used or left. */
function UsageLimitsSetting() {
  const [setting, setSetting] = createSignal<ModelQuotaSettings>();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal(false);
  const displayButtons: HTMLButtonElement[] = [];
  // A change made while a save is in flight is sent once it finishes, not dropped.
  let queued: { enabled?: boolean; display?: QuotaDisplay } | undefined;
  // What the gateway last confirmed; a failed save rolls back to this, not to the optimistic state.
  let confirmed: ModelQuotaSettings | undefined;

  onMount(() => {
    // Hidden when the setting can't be read, e.g. for a non-superadmin.
    fetchModelQuota().then(
      (quota) => {
        confirmed = { pollingEnabled: quota.pollingEnabled, display: quota.display ?? "used" };
        setSetting(confirmed);
      },
      () => setSetting(undefined),
    );
  });

  async function save(change: { enabled?: boolean; display?: QuotaDisplay }) {
    const previous = setting();
    if (!previous) return;
    setSetting({ pollingEnabled: change.enabled ?? previous.pollingEnabled, display: change.display ?? previous.display });
    if (saving()) { queued = { ...queued, ...change }; return; }
    setSaving(true);
    setError(false);
    try {
      confirmed = await saveModelQuotaSettings(change);
      if (!queued) setSetting(confirmed);
    } catch {
      if (!queued) setSetting(confirmed ?? previous);
      setError(true);
    } finally {
      setSaving(false);
    }
    const next = queued;
    queued = undefined;
    if (next) await save(next);
  }

  function moveDisplaySelection(event: KeyboardEvent, index: number) {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const next = 1 - index;
    void save({ display: displayOptions[next].display });
    displayButtons[next]?.focus();
  }

  return (
    <Show when={setting()}>
      {(current) => (
        <>
          <div class="account-settings-row">
            <div>
              <strong id="usage-limits-label">Usage limits</strong>
              <p id="usage-limits-description">Show subscription usage rings in the sidebar for signed-in providers and CLIs.</p>
              <Show when={error()}><p class="account-settings-error" role="alert">Could not save. Try again.</p></Show>
            </div>
            <button
              class="account-settings-switch"
              type="button"
              role="switch"
              aria-labelledby="usage-limits-label"
              aria-describedby="usage-limits-description"
              aria-checked={current().pollingEnabled}
              aria-busy={saving()}
              disabled={saving()}
              onClick={() => void save({ enabled: !current().pollingEnabled })}
            >
              <span aria-hidden="true" />
            </button>
          </div>
          <Show when={current().pollingEnabled}>
            <div class="account-settings-row account-settings-row--nested">
              <div>
                <strong id="usage-display-label">Show usage as</strong>
                <p id="usage-display-description">Whether rings and bars fill with the share of each limit used, or the share left.</p>
              </div>
              <div class="account-detail-options" role="radiogroup" aria-labelledby="usage-display-label" aria-describedby="usage-display-description">
                <For each={displayOptions}>{({ display, label }, index) => (
                  <button
                    ref={(button) => { displayButtons[index()] = button; }}
                    type="button"
                    role="radio"
                    aria-checked={current().display === display}
                    tabIndex={current().display === display ? 0 : -1}
                    onClick={() => { if (current().display !== display) void save({ display }); }}
                    onKeyDown={(event) => moveDisplaySelection(event, index())}
                  >{label}</button>
                )}</For>
              </div>
            </div>
          </Show>
        </>
      )}
    </Show>
  );
}

export function AccountSettings() {
  const [mode, { mutate, refetch }] = createResource(getDurableMode);
  const [saving, setSaving] = createSignal(false);
  const detailButtons: HTMLButtonElement[] = [];

  function moveDetailSelection(event: KeyboardEvent, index: number) {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const next = 1 - index;
    setDetailLevel(detailOptions[next].level);
    detailButtons[next]?.focus();
  }

  async function toggle() {
    const previous = mode();
    if (!previous || saving()) return;
    const enabled = !previous.enabled;
    setSaving(true);
    mutate({ ...previous, enabled });
    try {
      mutate(await saveDurableMode(enabled));
    } catch {
      mutate(previous);
      showToast("Could not save Natural conversations. Try again.", "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main class="account-page account-settings">
      <style>{styles}</style>
      <header class="account-page-header">
        <h1>General</h1>
      </header>
      <div class="account-settings-list">
        <Switch>
          <Match when={mode.loading}><p role="status">Loading settings…</p></Match>
          <Match when={mode.error}>
            <p role="alert">Could not load account settings.</p>
            <Button onClick={() => void refetch()}>Retry</Button>
          </Match>
          <Match when={mode()}>
            {(setting) => (
              <div class="account-settings-row">
                <div>
                  <strong id="durable-mode-label">Natural conversations</strong>
                  <p id="durable-mode-description">Use one ongoing conversation per agent on this gateway and linked gateways. Context and memory are managed automatically by the platform.</p>
                  <Show when={setting().unsynced?.length}>
                    <p id="durable-mode-sync-status" role="status">Not updated on {setting().unsynced?.join(", ")}. Syncs on reconnect.</p>
                  </Show>
                </div>
                <button
                  class="account-settings-switch"
                  type="button"
                  role="switch"
                  aria-labelledby="durable-mode-label"
                  aria-describedby={setting().unsynced?.length
                    ? "durable-mode-description durable-mode-sync-status"
                    : "durable-mode-description"}
                  aria-checked={setting().enabled}
                  aria-busy={saving()}
                  disabled={saving()}
                  onClick={() => void toggle()}
                >
                  <span aria-hidden="true" />
                </button>
              </div>
            )}
          </Match>
        </Switch>
        <Show when={canUseFullView()}>
          <div class="account-settings-row">
            <div>
              <strong id="conversation-detail-label">Conversation detail</strong>
              <p id="conversation-detail-description">How much of an agent's work shows in chat. Simple folds tool calls into one line under the reply. Full shows every tool call and its result.</p>
            </div>
            <div class="account-detail-options" role="radiogroup" aria-labelledby="conversation-detail-label" aria-describedby="conversation-detail-description">
              <For each={detailOptions}>{({ level, label }, index) => (
                <button
                  ref={(button) => { detailButtons[index()] = button; }}
                  type="button"
                  role="radio"
                  aria-checked={detailLevel() === level}
                  tabIndex={detailLevel() === level ? 0 : -1}
                  onClick={() => setDetailLevel(level)}
                  onKeyDown={(event) => moveDetailSelection(event, index())}
                >{label}</button>
              )}</For>
            </div>
          </div>
        </Show>
        <UsageLimitsSetting />
      </div>
      <Show when={!mode.loading && !mode.error && mode()?.enabled}><ArchivedRooms /></Show>
    </main>
  );
}

const styles = `
  .account-settings p { margin: 4px 0 0; color: var(--text-secondary); font-size: 14px; }
  .account-settings [role="alert"] { margin-bottom: 8px; }
  #durable-mode-sync-status { overflow-wrap: anywhere; }
  .account-settings-list { border-top: 1px solid var(--border-default); }
  .account-settings-row {
    display: flex; flex-wrap: wrap; align-items: center; gap: 24px;
    padding: 18px 0; border-bottom: 1px solid var(--border-default);
    color: var(--text-primary);
  }
  .account-settings-row > div:first-child { flex: 1 1 260px; }
  .account-settings-row strong { display: block; font-weight: 600; }
  .account-settings-row--nested { padding-left: 24px; }
  .account-settings .account-settings-error { color: var(--danger); }
  .account-settings-row p { margin-top: 3px; max-width: 54ch; font-size: 13.5px; }
  .account-detail-options {
    display: inline-flex; flex: none; padding: 3px;
    border-radius: 9px; background: var(--bg-raised);
  }
  .account-detail-options button {
    min-width: 64px; min-height: 32px; padding: 0 14px; border: 1px solid transparent;
    border-radius: 6px; background: transparent; color: var(--text-secondary);
    font: inherit; font-size: 13px; font-weight: 500; cursor: pointer;
  }
  .account-detail-options button:hover { color: var(--text-primary); }
  .account-detail-options button[aria-checked="true"] {
    border-color: var(--border-default); background: var(--bg-surface);
    color: var(--text-primary); box-shadow: 0 1px 2px var(--shadow-md);
  }
  .account-detail-options button:focus-visible { outline: 2px solid var(--text-secondary); outline-offset: -2px; }
  .account-settings-switch {
    display: grid; place-items: center; flex: 0 0 48px; height: 44px;
    padding: 0; border: 0; border-radius: 8px; background: transparent; cursor: pointer;
  }
  .account-settings-switch span {
    display: flex; align-items: center; width: 36px; height: 22px; padding: 3px;
    border-radius: 999px; background: color-mix(in srgb, var(--text-secondary) 48%, var(--bg-base));
  }
  .account-settings-switch span::before {
    content: ""; width: 16px; height: 16px; border-radius: 50%; background: var(--text-primary);
    transition: transform 150ms ease-out;
  }
  .account-settings-switch[aria-checked="true"] span { background: var(--tone-live); }
  .account-settings-switch[aria-checked="true"] span::before { background: var(--bg-base); transform: translateX(14px); }
  .account-settings-switch:hover:not(:disabled) { background: var(--bg-raised); }
  .account-settings-switch:focus-visible { outline: 2px solid var(--tone-live); outline-offset: 2px; }
  .account-settings-switch:disabled { cursor: progress; opacity: .65; }
  @media (max-width: 768px) {
    .account-settings-row { gap: 12px; }
    .account-settings-row strong, .account-settings-row p { font-size: 16px; }
    .account-detail-options button { min-height: 44px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .account-settings-switch span::before { transition: none; }
  }
`;
