import { configuredPlatformName } from "../lib/capabilities";
import { A } from "@solidjs/router";
import { For, Match, Show, Switch, createEffect, createSignal, on, onCleanup } from "solid-js";
import type { GatewayName } from "../api/gateway";
import { fetchRuntimeStatuses, type RuntimeStatus } from "../api/runtime-status";
import { Button } from "../components/ui/Button";
import { adminHref } from "../lib/settings-nav";
import "./AccountPage.css";
import "./LocalClis.css";

const states = {
  "signed-in": { label: "Signed in", icon: "fa-circle-check" },
  "signed-out": { label: "Signed out", icon: "fa-circle-exclamation" },
  installed: { label: "Installed", icon: "fa-circle-check" },
  "not-installed": { label: "Not installed", icon: "fa-circle-xmark" },
  unknown: { label: "Status unavailable", icon: "fa-circle-question" },
};

function LoginCommand(props: { command: string; where: string }) {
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
      <span>Run in Terminal{props.where === "this computer" ? "" : ` on ${props.where}`}, then Refresh:</span>
      <code>{props.command}</code>
      <Button icon={copied() ? "fa-solid fa-check" : "fa-regular fa-copy"} onClick={() => void copy()}>
        {copied() ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

function RuntimeRow(props: { runtime: RuntimeStatus; where: string }) {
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
        {(command) => <LoginCommand command={command()} where={props.where} />}
      </Show>
      <Show when={state() === "installed"}>
        <p class="local-clis-note">Signs in per model provider, so {configuredPlatformName()} can't check it.</p>
      </Show>
      <Show when={state() === "not-installed"}>
        <p class="local-clis-note">Not found on {props.where}. Install {runtime().displayName}, then Refresh.</p>
      </Show>
      <Show when={state() === "unknown"}>
        <p class="local-clis-note">{configuredPlatformName()} could not check {runtime().displayName}. Refresh to try again.</p>
      </Show>
    </li>
  );
}

/**
 * The CLI runtimes of one machine. Under Configuration it is this computer ("Local CLIs"). Under Administration
 * it is the server of the gateway that `?gateway` names, or this server on a direct multi-user gateway ("Server CLIs").
 */
export function LocalClis(props: { scope?: "config" | "admin"; gateway?: GatewayName }) {
  const admin = () => props.scope === "admin";
  const gateway = () => props.gateway;
  const title = () => admin() ? "Server CLIs" : "Local CLIs";
  const where = () => admin() ? "the gateway's server" : "this computer";
  const [rows, setRows] = createSignal<RuntimeStatus[] | null>();
  const [loading, setLoading] = createSignal(true);

  async function load(refresh = false) {
    setLoading(true);
    try {
      setRows(await fetchRuntimeStatuses(refresh, gateway()));
    } catch {
      setRows(null);
    } finally {
      setLoading(false);
    }
  }

  createEffect(on(gateway, () => void load()));

  return (
    <main class="account-page local-clis" aria-labelledby="local-clis-heading">
      <header class="account-page-header local-clis-header">
        <div>
          <h1 id="local-clis-heading">{title()}</h1>
          <p>Coding tools on {where()} that your agents can run on. {configuredPlatformName()} checks them but never signs in for you.</p>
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
      <Switch>
        <Match when={loading() && !rows()}>
          <p class="local-clis-message" role="status">Checking {title()}…</p>
        </Match>
        <Match when={rows() === null}>
          <div class="local-clis-message local-clis-error" role="alert">
            Could not check {title()}. <Button onClick={() => void load()}>Retry</Button>
          </div>
        </Match>
        <Match when={rows()?.length === 0}>
          <p class="local-clis-message">No CLI runtimes. Install one from the <A href={admin() ? adminHref("extensions", gateway()) : "/settings/extensions"}>extension catalog</A>.</p>
        </Match>
        <Match when={rows()}>
          {(statuses) => (
            <ul class="local-clis-list" role="list" aria-busy={loading()}>
              <For each={statuses()}>{(runtime) => <RuntimeRow runtime={runtime} where={where()} />}</For>
            </ul>
          )}
        </Match>
      </Switch>
    </main>
  );
}
