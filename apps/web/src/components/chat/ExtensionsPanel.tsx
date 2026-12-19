import { A, useLocation } from "@solidjs/router";
import { createSignal, For, Match, Show, Switch as Choose } from "solid-js";
import { McpIcon } from "../McpExtensionCard";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Switch } from "../ui/Switch";
import { Tooltip } from "../ui/Tooltip";
import { extensionRowKey, type createAgentExtensions, type ExtensionRow } from "./agent-extensions";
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
  const location = useLocation();
  const backState = () => ({ backTo: location.pathname + location.search });
  const control = (row: ExtensionRow) => row.panel ? `Open ${row.name}` : `Configure ${row.name}`;
  return <div class="extensions-panel">
    <Choose>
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
            <For each={props.extensions.notices()}>{(notice) =>
              <div class="extensions-notice">
                <ExtensionLogo logo={notice.logo} />
                <div><strong>{notice.message}</strong><br />{props.agentName} can use it once you connect.</div>
                <A class="extensions-connect" href={notice.href} state={backState()}>{notice.label}</A>
              </div>
            }</For>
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
      </Match>
    </Choose>
  </div>;
}
