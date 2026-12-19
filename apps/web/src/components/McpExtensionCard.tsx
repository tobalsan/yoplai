import { Icon } from "./ui/Icon";
import { A } from "@solidjs/router";
import { createEffect, createSignal, Match, Show, Switch } from "solid-js";
import { mcpDisplayName, type McpServer } from "../api/mcp-servers";

export function McpIcon(props: { src?: string; plug?: boolean }) {
  const [broken, setBroken] = createSignal(false);
  createEffect(() => { void props.src; setBroken(false); });
  return (
    <span class="edit-agent-ext-icon" classList={{ "mcp-ext-icon-filled": !!props.src && !broken() }}>
      <Show when={props.src && !broken()} fallback={
        props.plug ? <Icon name="plug" aria-hidden="true" /> : <svg viewBox="0 0 24 24" fill="currentColor" aria-label="Model Context Protocol" role="img">
          <path d="M13.85 0a4.16 4.16 0 0 0-2.95 1.217L1.456 10.66a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l9.442-9.442a2.49 2.49 0 0 1 3.541 0 2.49 2.49 0 0 1 0 3.541L8.59 12.97l-.1.1a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l.1-.098 7.03-7.034a2.49 2.49 0 0 1 3.542 0l.049.05a2.49 2.49 0 0 1 0 3.54l-8.54 8.54a1.96 1.96 0 0 0 0 2.755l1.753 1.753a.835.835 0 0 0 1.18 0 .835.835 0 0 0 0-1.18l-1.753-1.753a.266.266 0 0 1 0-.394l8.54-8.54a4.185 4.185 0 0 0 0-5.9l-.05-.05a4.16 4.16 0 0 0-2.95-1.218c-.2 0-.401.02-.6.048a4.17 4.17 0 0 0-1.17-3.552A4.16 4.16 0 0 0 13.85 0m0 3.333a.84.84 0 0 0-.59.245L6.275 10.56a4.186 4.186 0 0 0 0 5.902 4.186 4.186 0 0 0 5.902 0L19.16 9.48a.835.835 0 0 0 0-1.18.835.835 0 0 0-1.18 0l-6.985 6.984a2.49 2.49 0 0 1-3.54 0 2.49 2.49 0 0 1 0-3.54l6.983-6.985a.835.835 0 0 0 0-1.18.84.84 0 0 0-.59-.245" />
        </svg>
      }>
        <img src={props.src} alt="" class="edit-agent-ext-icon-img" onError={() => setBroken(true)} />
      </Show>
    </span>
  );
}

/** OAuth servers are set up when a personal or team connection exists; others when the live connection listed tools. */
function isMcpServerSetUp(server: McpServer): boolean {
  return server.auth === "oauth"
    ? server.personalState === "connected" || server.teamState === "connected"
    : server.state === "connected";
}

function mcpServerPath(agentId: string, name: string): string {
  return `/agents/${encodeURIComponent(agentId)}/mcp-servers/${encodeURIComponent(name)}`;
}

export function McpExtensionCard(props: { server: McpServer; agentId: string; system?: boolean; checking?: boolean; failed?: boolean; onRetry?: () => void }) {
  const href = () => mcpServerPath(props.agentId, props.server.name);
  const active = () => !props.server.shared || props.server.enabled;
  return (
    <li class="edit-agent-ext-item">
      <A href={href()} class="edit-agent-ext-open">
        <McpIcon src={props.server.iconUrl} />
        <div class="edit-agent-ext-body">
          <div class="edit-agent-ext-main">
            <span class="edit-agent-ext-name">{mcpDisplayName(props.server.name, props.server.title)}<Show when={props.system}><span class="edit-agent-ext-system">System</span></Show></span>
            <span class="edit-agent-ext-desc">{props.server.description ?? props.server.url ?? "Local MCP server"}</span>
          </div>
        </div>
      </A>
      <Switch fallback={<A href={href()} class="edit-agent-ext-add" aria-label={`Set up ${props.server.name}`} title={`Set up ${props.server.name}`}>+</A>}>
        <Match when={active() && props.checking}>
          <span class="mcp-ext-checking" role="status" title="Checking connection"><span class="mcp-ext-sr-only">Checking…</span></span>
        </Match>
        <Match when={active() && (props.failed || props.server.state === "unreachable")}>
          <span class="mcp-ext-status" role="status">{props.failed ? "Failed to check status." : "Unreachable"} <button type="button" class="mcp-ext-add-button" aria-label={`Retry ${props.server.name}`} onClick={props.onRetry}>Retry</button></span>
        </Match>
        <Match when={active() && props.server.state === "needs_reconnect"}>
          <A href={href()} class="mcp-ext-reconnect mcp-ext-fade" aria-label={`Reconnect ${props.server.name}`}>Reconnect</A>
        </Match>
        <Match when={active() && isMcpServerSetUp(props.server)}>
          <span class="edit-agent-ext-check mcp-ext-fade" role="img" aria-label={`${props.server.name} connected`} title="Connected">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" stroke-linecap="round" stroke-linejoin="round" /></svg>
          </span>
        </Match>
      </Switch>
    </li>
  );
}

export const MCP_EXTENSION_STYLES = `
.mcp-ext-status { align-self: center; flex: none; font-size: 12px; color: var(--text-secondary); }
.mcp-ext-reconnect { align-self: center; flex: none; font-size: 12px; color: var(--text-secondary); }
.mcp-ext-checking { align-self: center; flex: none; width: 32px; height: 32px; display: grid; place-items: center; animation: mcp-ext-fade-in .2s ease .15s both; }
.mcp-ext-checking::before { content: ""; width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--border-default); border-top-color: var(--text-secondary); animation: mcp-ext-spin .9s cubic-bezier(.5,.15,.5,.85) infinite; }
.mcp-ext-fade { animation: mcp-ext-fade-in .25s ease both; }
.mcp-ext-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
@keyframes mcp-ext-spin { to { transform: rotate(360deg); } }
@keyframes mcp-ext-fade-in { from { opacity: 0; transform: scale(.85); } }
@media (prefers-reduced-motion: reduce) { .mcp-ext-checking::before { animation-duration: 2s; } .mcp-ext-fade, .mcp-ext-checking { animation: none; } }
.edit-agent-ext-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.edit-agent-ext-head h2 { margin: 0; }
.edit-agent-ext-actions { display: flex; flex-wrap: wrap; justify-content: end; gap: 8px; }
.edit-agent-ext-action { display: inline-flex; align-items: center; gap: 6px; line-height: 16px; text-decoration: none; white-space: nowrap; }
.edit-agent-ext-action:hover { border-color: var(--text-tertiary); }
.edit-agent-ext-action:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.edit-agent-ext-action svg { width: 14px; height: 14px; flex: none; color: var(--text-secondary); }
.edit-agent-ext-icon.mcp-ext-icon-filled { padding: 0; }
.mcp-ext-icon-filled .edit-agent-ext-icon-img { object-fit: cover; }
.mcp-ext-add-button, .mcp-ext-dialog button { border: 1px solid var(--border-default); border-radius: 7px; padding: 6px 9px; color: var(--text-primary); background: var(--bg-raised); cursor: pointer; font: inherit; font-size: 12px; }
.mcp-ext-dialog button:disabled { opacity: .5; cursor: default; }
.mcp-ext-dialog-backdrop { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; background: rgba(0,0,0,.45); }
.mcp-ext-dialog { width: min(440px, calc(100vw - 32px)); border: 1px solid var(--border-default); border-radius: 12px; padding: 20px; color: var(--text-primary); background: var(--bg-raised); }
.mcp-ext-dialog::backdrop { background: rgba(0,0,0,.45); }
.mcp-ext-dialog form { display: grid; gap: 14px; }
.mcp-ext-dialog h2 { margin: 0; font-size: 18px; }
.mcp-ext-dialog label { display: grid; gap: 5px; font-size: 13px; }
.mcp-ext-dialog input[type=url] { width: 100%; box-sizing: border-box; border: 1px solid var(--border-default); border-radius: 7px; padding: 9px; color: var(--text-primary); background: var(--bg-base); }
.mcp-ext-dialog fieldset { border: 0; padding: 0; margin: 0; display: flex; gap: 16px; }
.mcp-ext-dialog fieldset label { display: flex; align-items: center; gap: 5px; }
.mcp-ext-dialog-actions { display: flex; justify-content: end; gap: 8px; }
.mcp-ext-error { color: #c5221f; font-size: 12px; margin: 0; }
`;
