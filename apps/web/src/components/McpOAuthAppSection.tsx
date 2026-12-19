import { createMemo, createResource, createSignal, createUniqueId, onCleanup, Show } from "solid-js";
import { fetchMcpServerConfig, saveMcpServerConfig } from "../api/mcp-servers";
import { CopyRedirectButton } from "./McpOAuthApp";

type OAuthEntry = Record<string, unknown> & { clientId?: unknown; clientSecret?: unknown };
type SecretMode = "keep" | "replace" | "remove";

const Chevron = (props: { open: boolean }) => (
  <svg aria-hidden="true" class="mcp-oauth-chevron" classList={{ "mcp-oauth-chevron-open": props.open }} width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4" /></svg>
);

/**
 * "Configure OAuth app" on the page of an agent-local HTTP server. Renders nothing
 * unless the saved entry has a client ID and the extension reports its redirect URL.
 * The page mounts one section per gateway, agent and server.
 */
export function McpOAuthAppSection(props: { agentId: string; gateway?: string; name: string; displayName: string; singleUser: boolean; onSaved: () => void }) {
  const bound = { agent: props.agentId, name: props.name, gateway: props.gateway };
  const panelId = createUniqueId();
  let disposed = false;
  onCleanup(() => { disposed = true; });
  const [view, { refetch }] = createResource(() => bound, (key) => fetchMcpServerConfig(key.agent, key.name, key.gateway));
  const loaded = () => (["ready", "refreshing"].includes(view.state) ? view.latest : undefined);
  const savedOAuth = createMemo<OAuthEntry | undefined>(() => {
    const oauth = loaded()?.config?.oauth;
    return typeof oauth === "object" && oauth !== null && !Array.isArray(oauth) ? oauth as OAuthEntry : undefined;
  });
  const savedClientId = () => (typeof savedOAuth()?.clientId === "string" ? savedOAuth()!.clientId as string : "");
  const hasSecret = () => typeof savedOAuth()?.clientSecret === "string" && savedOAuth()!.clientSecret !== "";
  const redirectUri = () => loaded()?.oauthRedirectUri;
  const visible = () => loaded()?.type === "http" && loaded()?.editable !== false && savedClientId() !== "" && typeof redirectUri() === "string" && redirectUri() !== "";

  const [open, setOpen] = createSignal(false);
  // Edits live here, not in the open panel, so collapsing keeps them.
  const [clientEdit, setClientEdit] = createSignal<string>();
  const [mode, setMode] = createSignal<SecretMode>("keep");
  const [secretText, setSecretText] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [justSaved, setJustSaved] = createSignal(false);
  const [error, setError] = createSignal<string>();

  const clientId = () => clientEdit() ?? savedClientId();
  const replacing = () => mode() === "replace";
  const secretChanged = () => mode() === "remove" || (mode() === "replace" && secretText() !== "");
  const clientChanged = () => clientId().trim() !== savedClientId();
  const dirty = () => clientChanged() || secretChanged();
  const canSave = () => dirty() && clientId().trim() !== "" && !saving();
  const secretShown = () => (mode() === "keep" ? hasSecret() : mode() === "replace" ? undefined : false);

  const discard = () => { setClientEdit(undefined); setMode("keep"); setSecretText(""); setError(undefined); setJustSaved(false); };
  const save = async () => {
    const current = loaded();
    if (!current || !canSave()) return;
    const oauth: OAuthEntry = { ...savedOAuth(), clientId: clientId().trim() };
    if (mode() === "replace" && secretText() !== "") oauth.clientSecret = secretText();
    else if (mode() === "remove") delete oauth.clientSecret;
    setSaving(true);
    setError(undefined);
    setJustSaved(false);
    try {
      await saveMcpServerConfig(bound.agent, bound.name, { ...current.config, oauth }, bound.gateway);
      if (disposed) return;
      await refetch();
      if (disposed) return;
      discard();
      setJustSaved(true);
      props.onSaved();
    } catch (cause) {
      if (!disposed) setError(cause instanceof Error && cause.message ? cause.message : "Failed to save the OAuth app.");
    } finally {
      if (!disposed) setSaving(false);
    }
  };

  return (
    <Show when={visible()}>
      <section class="mcp-oauth-section">
        <button type="button" class="mcp-oauth-toggle" aria-expanded={open()} aria-controls={panelId} onClick={() => setOpen(!open())}>
          <span>Configure OAuth app</span>
          <Chevron open={open()} />
        </button>
        <div id={panelId} class="mcp-oauth-section-body" hidden={!open()}>
          <p class="mcp-oauth-muted">{props.singleUser ? `This agent signs in to ${props.displayName} through this app.` : `${props.displayName} signs people in through this app. Changes apply to everyone on this agent.`}</p>
          <div class="mcp-oauth-row">
            <span class="mcp-oauth-label">Redirect URL</span>
            <div class="mcp-oauth-value"><code>{redirectUri()}</code><CopyRedirectButton text={redirectUri()!} onCopied={() => setJustSaved(false)} /></div>
          </div>
          <div class="mcp-oauth-row">
            <label class="mcp-oauth-label" for={`${panelId}-client`}>Client ID</label>
            <div class="mcp-oauth-value"><input id={`${panelId}-client`} type="text" autocomplete="off" spellcheck={false} value={clientId()} onInput={(event) => { setClientEdit(event.currentTarget.value); setJustSaved(false); }} /></div>
          </div>
          <div class="mcp-oauth-row">
            <label class="mcp-oauth-label" for={`${panelId}-secret`}>Client secret</label>
            <div class="mcp-oauth-value">
              <Show when={replacing()} fallback={<>
                <span id={`${panelId}-secret`} class="mcp-oauth-dots">{secretShown() ? "••••••••" : "Not set"}</span>
                <button type="button" class="oauth-btn" onClick={() => { setMode("replace"); setJustSaved(false); }}>{secretShown() ? "Replace" : "Add"}</button>
                <Show when={secretShown()}><button type="button" class="oauth-btn oauth-btn-danger" onClick={() => { setMode("remove"); setJustSaved(false); }}>Remove</button></Show>
                <Show when={mode() === "remove"}><button type="button" class="oauth-btn" onClick={() => setMode("keep")}>Keep current</button></Show>
              </>}>
                <input id={`${panelId}-secret`} type="password" autocomplete="new-password" placeholder="Paste the new secret" value={secretText()} onInput={(event) => { setSecretText(event.currentTarget.value); setJustSaved(false); }} />
                <button type="button" class="oauth-btn" onClick={() => { setMode("keep"); setSecretText(""); }}>Keep current</button>
              </Show>
            </div>
          </div>
          <Show when={clientChanged()}>
            <p class="mcp-oauth-info" role="note"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="6.2" /><path d="M8 7.2v3.6M8 5.2v.01" /></svg>{props.singleUser ? `A new client ID disconnects ${props.displayName} on this agent. Reconnect after saving.` : `A new client ID signs everyone out of ${props.displayName} on this agent. Each person reconnects once.`}</p>
          </Show>
          <Show when={error()}>{(message) => <p class="oauth-error" role="alert">{message()}</p>}</Show>
          <div class="mcp-oauth-actions">
            <Show when={justSaved()}><span class="mcp-oauth-saved" role="status"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3.2L13 4.8" /></svg> Saved</span></Show>
            <button type="button" class="oauth-btn" disabled={!dirty() || saving()} onClick={discard}>Discard</button>
            <button type="button" class="oauth-btn oauth-btn-primary" disabled={!canSave()} onClick={() => void save()}>
              <Show when={saving()} fallback="Save"><span class="mcp-oauth-spinner" aria-hidden="true" /> Saving…</Show>
            </button>
          </div>
        </div>
      </section>
    </Show>
  );
}

export const MCP_OAUTH_SECTION_STYLES = `
.mcp-oauth-section { margin-top: 20px; border-top: 1px solid var(--border-default); }
.mcp-oauth-toggle { display: flex; align-items: center; justify-content: space-between; width: 100%; padding: 12px 0; border: 0; background: none; color: var(--text-primary); font: inherit; font-size: 14px; cursor: pointer; border-radius: 6px; }
.mcp-oauth-toggle:focus-visible, .mcp-oauth-section .oauth-btn:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.mcp-oauth-chevron { color: var(--text-secondary); transition: transform .15s ease; }
.mcp-oauth-chevron-open { transform: rotate(180deg); }
.mcp-oauth-section-body { display: grid; gap: 12px; padding-bottom: 8px; animation: mcp-oauth-in .2s ease-out both; }
.mcp-oauth-section-body[hidden] { display: none; }
.mcp-oauth-section-body p { margin: 0; font-size: 13px; }
.mcp-oauth-muted { color: var(--text-secondary); }
.mcp-oauth-row { display: grid; grid-template-columns: 120px 1fr; gap: 12px; align-items: center; }
.mcp-oauth-label { font-size: 13px; color: var(--text-secondary); }
.mcp-oauth-value { display: flex; align-items: center; gap: 8px; min-width: 0; }
.mcp-oauth-value code { flex: 1; min-width: 0; font-family: var(--mono); font-size: 12px; overflow-wrap: anywhere; }
.mcp-oauth-value input { flex: 1; min-width: 0; box-sizing: border-box; border: 1px solid var(--border-default); border-radius: 7px; padding: 8px 9px; color: var(--text-primary); background: var(--bg-base); font: inherit; font-size: 13px; }
.mcp-oauth-dots { flex: 1; color: var(--text-secondary); letter-spacing: 1px; }
.mcp-oauth-copy { display: inline-flex; align-items: center; gap: 4px; flex: none; border: 1px solid var(--border-default); border-radius: 8px; padding: 8px 14px; background: var(--bg-base); color: var(--text-primary); font: inherit; font-size: 13px; cursor: pointer; }
.mcp-oauth-info { display: grid !important; grid-template-columns: 14px 1fr; gap: 8px; padding: 8px 10px; border-radius: 8px; background: rgba(128, 128, 128, .12); color: var(--text-primary); }
.mcp-oauth-info svg { margin-top: 2px; color: var(--text-secondary); }
.mcp-oauth-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.mcp-oauth-saved { display: inline-flex; align-items: center; gap: 4px; margin-right: auto; color: #188038; font-size: 13px; }
.mcp-oauth-section .oauth-btn-primary { display: inline-flex; align-items: center; gap: 6px; }
.mcp-oauth-section .oauth-btn:disabled { opacity: .5; cursor: not-allowed; }
.mcp-oauth-section .mcp-oauth-spinner { width: 12px; height: 12px; border-radius: 50%; border: 2px solid color-mix(in srgb, currentColor 40%, transparent); border-top-color: currentColor; animation: mcp-oauth-spin .9s linear infinite; }
@keyframes mcp-oauth-in { from { opacity: 0; } }
@keyframes mcp-oauth-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .mcp-oauth-section-body, .mcp-oauth-section .mcp-oauth-spinner, .mcp-oauth-chevron { animation: none; transition: none; } }
@media (max-width: 480px) {
  .mcp-oauth-row { grid-template-columns: 1fr; gap: 6px; }
  .mcp-oauth-toggle, .mcp-oauth-section .oauth-btn, .mcp-oauth-copy { min-height: 44px; }
  .mcp-oauth-value input { font-size: 16px; min-height: 44px; }
  .mcp-oauth-value { flex-wrap: wrap; }
}
`;
