import { A } from "@solidjs/router";
import { For, Match, Show, Switch, createSignal, onCleanup, onMount } from "solid-js";
import { fetchModelQuota, setModelQuotaEnabled } from "../api/model-quota";
import { fetchRuntimeStatuses, type RuntimeStatus } from "../api/runtime-status";
import { Button } from "../components/ui/Button";
import "./AccountPage.css";
import "./LocalClis.css";

const states = {
  "signed-in": { label: "Signed in", icon: "fa-circle-check" },
  "signed-out": { label: "Signed out", icon: "fa-circle-exclamation" },
  installed: { label: "Installed", icon: "fa-circle-check" },
  "not-installed": { label: "Not installed", icon: "fa-circle-xmark" },
  unknown: { label: "Status unavailable", icon: "fa-circle-question" },
};

function LoginCommand(props: { command: string }) {
  const [copied, setCopied] = createSignal(false);
  let reset: ReturnType<typeof setTimeout>;
  onCleanup(() => clearTimeout(reset));

  async function copy() {
    try {
      await navigator.clipboard.writeText(props.command);
      setCopied(true);
      clearTimeout(reset);
      reset = setTimeout(() => setCopied(false), 1500);
    } catch {
      // The command remains available to select when clipboard access is denied.
    }
  }

  return (
    <div class="local-clis-command">
      <span>Run in Terminal, then Refresh:</span>
      <code>{props.command}</code>
      <Button icon={copied() ? "fa-solid fa-check" : "fa-regular fa-copy"} onClick={() => void copy()}>
        {copied() ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

function RuntimeRow(props: { runtime: RuntimeStatus }) {
  const runtime = () => props.runtime;
  const state = () => runtime().state;
  const presentation = () => states[state()];
  const present = () => state() !== "not-installed" && state() !== "unknown";
  return (
    <li class="local-clis-row" data-state={state()} aria-label={`${runtime().displayName}: ${presentation().label}`}>
      <span class="local-clis-tile" classList={{ "local-clis-tile--icon": !!runtime().iconDataUri }} aria-hidden="true">
        <Show when={runtime().iconDataUri} fallback={<i class="fa-solid fa-terminal" />}>
          {(icon) => <img src={icon()} alt="" />}
        </Show>
      </span>
      <div class="local-clis-tool">
        <div class="local-clis-name">
          <strong>{runtime().displayName}</strong>
          <Show when={present() && runtime().version}>
            <span class="local-clis-version">{runtime().version}</span>
          </Show>
        </div>
        <Show when={present() && runtime().path}>
          <div class="local-clis-path" title={runtime().path}><bdi dir="ltr">{runtime().path}</bdi></div>
        </Show>
      </div>
      <span class="local-clis-state">
        <i class={`fa-solid ${presentation().icon}`} aria-hidden="true" />
        {presentation().label}
      </span>
      <Show when={state() === "signed-out" && runtime().loginCommand}>
        {(command) => <LoginCommand command={command()} />}
      </Show>
      <Show when={state() === "installed"}>
        <p class="local-clis-note">Signs in per model provider, so Yoplai can't check it.</p>
      </Show>
      <Show when={state() === "not-installed"}>
        <p class="local-clis-note">Not found on this computer. Install {runtime().displayName}, then Refresh.</p>
      </Show>
      <Show when={state() === "unknown"}>
        <p class="local-clis-note">Yoplai could not check {runtime().displayName}. Refresh to try again.</p>
      </Show>
    </li>
  );
}

/** Gateway-wide switch for subscription usage polling and the nav-rail rings. */
function UsageLimitsSetting() {
  const [enabled, setEnabled] = createSignal<boolean>();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal(false);

  onMount(() => {
    // Hidden when the setting can't be read, e.g. for a non-superadmin.
    fetchModelQuota().then((quota) => setEnabled(quota.pollingEnabled), () => setEnabled(undefined));
  });

  async function toggle() {
    const previous = enabled();
    if (previous === undefined || saving()) return;
    setSaving(true);
    setError(false);
    setEnabled(!previous);
    try {
      setEnabled(await setModelQuotaEnabled(!previous));
    } catch {
      setEnabled(previous);
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Show when={enabled() !== undefined}>
      <div class="local-clis-setting">
        <div>
          <strong id="usage-limits-label">Usage limits</strong>
          <p id="usage-limits-description">Show subscription usage rings in the sidebar for signed-in providers and CLIs.</p>
          <Show when={error()}><p class="local-clis-setting-error" role="alert">Could not save. Try again.</p></Show>
        </div>
        <button
          class="local-clis-switch"
          type="button"
          role="switch"
          aria-labelledby="usage-limits-label"
          aria-describedby="usage-limits-description"
          aria-checked={enabled()}
          aria-busy={saving()}
          disabled={saving()}
          onClick={() => void toggle()}
        >
          <span aria-hidden="true" />
        </button>
      </div>
    </Show>
  );
}

export function LocalClis() {
  const [rows, setRows] = createSignal<RuntimeStatus[] | null>();
  const [loading, setLoading] = createSignal(true);

  async function load(refresh = false) {
    setLoading(true);
    try {
      setRows(await fetchRuntimeStatuses(refresh));
    } catch {
      setRows(null);
    } finally {
      setLoading(false);
    }
  }

  onMount(() => void load());

  return (
    <main class="account-page local-clis" aria-labelledby="local-clis-heading">
      <header class="account-page-header local-clis-header">
        <div>
          <h1 id="local-clis-heading">Local CLIs</h1>
          <p>Coding tools on this computer that your agents can run on. Yoplai checks them but never signs in for you.</p>
        </div>
        <Show when={loading() || rows()?.length}>
          <Button
            icon={loading() ? "fa-solid fa-spinner fa-spin" : "fa-solid fa-rotate-right"}
            disabled={loading()}
            loading={loading()}
            loadingLabel="Checking…"
            onClick={() => void load(true)}
          >Refresh</Button>
        </Show>
      </header>
      <UsageLimitsSetting />
      <Switch>
        <Match when={loading() && !rows()}>
          <p class="local-clis-message" role="status">Checking local CLIs…</p>
        </Match>
        <Match when={rows() === null}>
          <div class="local-clis-message local-clis-error" role="alert">
            Could not check local CLIs. <Button onClick={() => void load()}>Retry</Button>
          </div>
        </Match>
        <Match when={rows()?.length === 0}>
          <p class="local-clis-message">No local CLI runtimes. Install one from the <A href="/admin/extensions">extension catalog</A>.</p>
        </Match>
        <Match when={rows()}>
          {(statuses) => (
            <ul class="local-clis-list" role="list" aria-busy={loading()}>
              <For each={statuses()}>{(runtime) => <RuntimeRow runtime={runtime} />}</For>
            </ul>
          )}
        </Match>
      </Switch>
    </main>
  );
}
