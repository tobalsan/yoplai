import { A, useLocation } from "@solidjs/router";
import { createSignal, For, Match, onCleanup, Show, Switch as Choose } from "solid-js";
import { AddCustomExtension } from "../AddCustomExtension";
import { McpIcon } from "../McpExtensionCard";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Switch } from "../ui/Switch";
import { Tooltip } from "../ui/Tooltip";
import { extensionRowKey, type createAgentExtensions, type AddableExtension, type ExtensionRow } from "./agent-extensions";
import { ExtensionDetails } from "../../pages/ExtensionDetails";
import { isSingleUser } from "../../lib/requester";
import "./ExtensionsPanel.css";

function ExtensionLogo(props: { logo: ExtensionRow["logo"] }) {
  const [broken, setBroken] = createSignal<string>();
  const image = () => props.logo.src !== broken() && props.logo.src;
  return <span class="extensions-logo" aria-hidden="true">
    <Show when={image()} keyed fallback={props.logo.glyph === "mcp"
      ? <McpIcon /> : <Icon name={props.logo.glyph} />}>
      {(src) => <img src={src} alt="" onError={() => setBroken(src)} />}
    </Show>
  </span>;
}

export function ExtensionsPanel(props: {
  agentName: string;
  extensions: ReturnType<typeof createAgentExtensions>;
  hasPanel?: (id: string) => boolean;
  openPanel: (id: string) => void;
}) {
  onCleanup(props.extensions.cancelConnect);
  const location = useLocation();
  const backState = () => ({ backTo: location.pathname + location.search });
  const requester = props.extensions.requester;
  const gateway = () => props.extensions.target()?.gateway;
  const target = props.extensions.target;
  const [customTarget, setCustomTarget] = createSignal<ReturnType<typeof target>>();
  const canAddCustom = () => requester().isExtensionEnabled("mcp") && props.extensions.mcp()?.canConfigureTeam !== false;

  const [picked, setPicked] = createSignal<{ target: ReturnType<typeof target>; item: AddableExtension }>();
  const setup = () => {
    const current = picked();
    return current?.target === target() ? current?.item : undefined;
  };
  const [leaving, setLeaving] = createSignal<ReturnType<typeof picked>>();
  const returning = () => !!picked() && leaving() === picked();
  const closeSetup = async () => {
    const current = picked();
    if (!current || returning()) return;
    setLeaving(current);
    await props.extensions.refresh();
    if (picked() === current) setPicked(undefined);
    if (leaving() === current) setLeaving(undefined);
  };
  const control = (row: ExtensionRow) => row.panel ? `Open ${row.name}` : `Configure ${row.name}`;
  return <div class="extensions-panel">
    <Show when={setup()} keyed fallback={<Choose>
      <Match when={props.extensions.state() === "loading"}>
        <p role="status">Loading extensions…</p>
      </Match>
      <Match when={props.extensions.state() === "error"}>
        <p role="alert">Could not load extensions.</p>
        <Button size="sm" onClick={() => void props.extensions.refresh()}>Try again</Button>
      </Match>
      <Match when={props.extensions.state() === "ready"}>
        <Show when={props.extensions.notices().length}>
          <div class="extensions-notices">
            <For each={props.extensions.notices().map((notice) => notice.key)}>{(key) => {
              const notice = () => props.extensions.notices().find((item) => item.key === key);
              return <Show when={notice()}>{(entry) => {
                const state = () => props.extensions.connectStatus(entry());
                const waiting = () => state()?.phase === "preparing" || state()?.phase === "waiting";
                const error = () => {
                  const value = state();
                  return value?.phase === "failed" ? value.message : undefined;
                };
                return <div class="extensions-notice">
                  <ExtensionLogo logo={entry().logo} />
                  <div class="extensions-notice-copy">
                    <strong>{entry().message}</strong><br />{props.agentName} can use it once you connect.
                    <Show when={error()}>{(message) => <div class="extensions-error" role="alert">{message()}</div>}</Show>
                  </div>
                  <div class="extensions-notice-actions">
                    <Button size="sm" variant="primary" classList={{ "extensions-connect": true }}
                      aria-busy={waiting()} disabled={!props.extensions.canConnect() || props.extensions.connecting()}
                      onClick={() => props.extensions.connect(entry())}>
                      {waiting() ? "Waiting for sign-in…" : entry().label}
                    </Button>
                    <Show when={waiting()}>
                      <Button size="sm" variant="ghost" onClick={props.extensions.cancelConnect}>Cancel</Button>
                    </Show>
                  </div>
                </div>;
              }}</Show>;
            }}</For>
          </div>
        </Show>
        <h3>On for {props.agentName}</h3>
        <Show when={props.extensions.rows().length} fallback={<p>No extensions are on for {props.agentName} yet.</p>}>
          <ul class="extensions-rows">
            <For each={props.extensions.rows().map(extensionRowKey)}>{(key) => {
              const row = () => props.extensions.rows().find((item) => extensionRowKey(item) === key);
              return <Show when={row()}>{(entry) => {
                const tab = () => entry().panel;
                const glyph = () => tab() ? "chevron-right" : "settings-2";
                const label = () => control(entry());
                return <li class="extensions-row">
                  <ExtensionLogo logo={entry().logo} />
                  <div class="extensions-row-copy">
                    <div class="extensions-name">{entry().name}</div>
                    <div class="extensions-status">{entry().status}</div>
                  </div>
                  <div class="extensions-actions">
                    <Show when={tab() && props.hasPanel?.(tab()!)} fallback={
                      <Tooltip label={tab() ? label() : "Configure"}>
                        <A class="extensions-icon-button" href={entry().href} state={backState()} aria-label={label()}>
                          <Icon name={glyph()} aria-hidden="true" />
                        </A>
                      </Tooltip>
                    }>
                      <Tooltip label={label()}>
                        <button type="button" class="chat-toolbar-button extensions-icon-button" aria-label={label()}
                          onClick={() => props.openPanel(tab()!)}>
                          <Icon name={glyph()} aria-hidden="true" />
                        </button>
                      </Tooltip>
                    </Show>
                    <Show when={entry().toggle}>{(toggle) =>
                      <Tooltip label={toggle().disabled ?? ""} disabled={() => !toggle().disabled}>
                        <span class="extensions-switch" tabIndex={toggle().disabled ? 0 : undefined}
                          aria-label={toggle().disabled}>
                          <Switch aria-label={entry().name} checked={entry().on} disabled={!!toggle().disabled}
                            busy={toggle().busy} onChange={(next) => props.extensions.toggle(entry(), next)} />
                        </span>
                      </Tooltip>
                    }</Show>
                  </div>
                  <Show when={entry().toggle?.error}>{(error) =>
                    <div class="extensions-error" role="alert">{error()}</div>
                  }</Show>
                </li>;
              }}</Show>;
            }}</For>
          </ul>
        </Show>
        <section class="extensions-add">
          <div class="extensions-add-heading">
            <h3>Add to {props.agentName}</h3>
            <div class="extensions-heading-actions">
              <Show when={isSingleUser(requester()) || requester().isSuperadmin}>
                <A class="extensions-heading-button" href={gateway() === undefined ? "/settings/extensions" : `/settings/admin/extensions?gateway=${encodeURIComponent(gateway()!)}`}>
                  <Icon name="layout-grid" aria-hidden="true" />Browse the catalog
                </A>
              </Show>
              <Show when={canAddCustom()}>
                <button type="button" class="extensions-heading-button" onClick={() => setCustomTarget(target())}>
                  <Icon name="plus" aria-hidden="true" />Add custom extension
                </button>
              </Show>
            </div>
          </div>
          <Show when={props.extensions.addable().length} fallback={<p>Nothing else to add to {props.agentName}.</p>}>
            <ul class="extensions-rows">
              <For each={props.extensions.addable().map(extensionRowKey)}>{(key) => {
                const item = () => props.extensions.addable().find((entry) => extensionRowKey(entry) === key);
                return <Show when={item()}>{(entry) => <li class="extensions-row">
                  <ExtensionLogo logo={entry().logo} />
                  <div class="extensions-row-copy">
                    <div class="extensions-name">{entry().name}</div>
                    <div class="extensions-status">{entry().description}</div>
                  </div>
                  <Show when={entry().mode === "bespoke"} fallback={
                    <Tooltip label={entry().disabled ?? ""} disabled={() => !entry().disabled}>
                      <span tabIndex={entry().disabled ? 0 : undefined} aria-label={entry().disabled}>
                        <Button size="sm" classList={{ "extensions-add-button": true }} disabled={!!entry().disabled || entry().busy}
                          aria-busy={entry().busy} aria-label={entry().busy ? `Adding ${entry().name}…` : `Add ${entry().name}`}
                          onClick={() => {
                            const item = entry();
                            if (item.mode === "setup") setPicked({ target: target(), item });
                            else props.extensions.add(item);
                          }}>{entry().busy ? "Adding…" : "Add"}</Button>
                      </span>
                    </Tooltip>
                  }>
                    <A class="extensions-add-button" href={entry().href!} state={backState()} aria-label={`Add ${entry().name}`}>Add</A>
                  </Show>
                  <Show when={entry().error}>{(error) => <div class="extensions-error" role="alert">{error()}</div>}</Show>
                </li>}</Show>;
              }}</For>
            </ul>
          </Show>
        </section>
      </Match>
    </Choose>}>
      {(item) => <section>
        <div class="extensions-setup-header">
          <button type="button" class="extensions-icon-button" aria-label="Back to extensions" disabled={returning()} onClick={() => void closeSetup()}>
            <Icon name="chevron-left" aria-hidden="true" />
          </button>
          <h3>Add {item.name}</h3>
        </div>
        <div class="extensions-setup-item">
          <ExtensionLogo logo={item.logo} />
          <div>
            <div class="extensions-name">{item.name}</div>
            <p>{item.description}</p>
          </div>
        </div>
        <ExtensionDetails extensionId={item.id} requester={requester}
          panel={{ id: target()!.id, gateway: gateway(), pending: returning, onDone: () => void closeSetup() }} />
      </section>}
    </Show>
    <AddCustomExtension popup agentId={canAddCustom() ? target()?.id : undefined}
      gateway={gateway()} singleUser={isSingleUser(requester())} user={requester().user}
      list={props.extensions.mcp()} open={!!customTarget() && customTarget() === target()}
      onOpenChange={(open) => setCustomTarget(open ? target() : undefined)}
      reload={props.extensions.refresh} />
  </div>;
}
