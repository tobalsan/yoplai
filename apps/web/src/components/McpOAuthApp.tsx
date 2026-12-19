import { configuredPlatformName } from "../lib/capabilities";
import { createSignal, onCleanup, Show, type JSX } from "solid-js";
import { McpIcon } from "./McpExtensionCard";

const COPIED_MS = 1500;

const Check = () => <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3.2L13 4.8" /></svg>;
const CopyIcon = () => <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" /></svg>;
const Lock = () => <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg>;
const Eye = (props: { off: boolean }) => (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
    <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" />
    <Show when={props.off}><path d="M2 14L14 2" /></Show>
  </svg>
);

/** Copy button that reads "Copied" for a moment. `ref` lets a page move focus to it. */
export function CopyRedirectButton(props: { text: string; onCopied?: () => void; ref?: (element: HTMLButtonElement) => void }) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const copy = async () => {
    try { await navigator.clipboard.writeText(props.text); } catch { return; }
    setCopied(true);
    props.onCopied?.();
    clearTimeout(timer);
    timer = setTimeout(() => setCopied(false), COPIED_MS);
  };
  return (
    <button type="button" class="mcp-oauth-copy" ref={props.ref} onClick={() => void copy()}>
      <Show when={copied()} fallback={<><CopyIcon /> Copy</>}><Check /> Copied</Show>
    </button>
  );
}

export type McpOAuthStepProps = {
  singleUser: boolean;
  displayName: string;
  iconUrl?: string;
  url: string;
  redirectUri: string;
  clientId: string;
  onClientId: (value: string) => void;
  secret: string;
  onSecret: (value: string) => void;
  /** Sign-in in progress: fields and Cancel are off. */
  waiting: boolean;
  clientError: boolean;
  redirectError: boolean;
  /** Any other failure text, shown above the buttons. */
  message?: string;
  onChange: () => void;
  onCancel: () => void;
  clientRef?: (element: HTMLInputElement) => void;
  copyRef?: (element: HTMLButtonElement) => void;
};

/** Dialog body for a server that has no dynamic client registration: the user supplies an OAuth app. */
export function McpOAuthStep(props: McpOAuthStepProps): JSX.Element {
  const [reveal, setReveal] = createSignal(false);
  return (
    <div class="mcp-oauth-step">
      <div class="mcp-oauth-url">
        <McpIcon src={props.iconUrl} />
        <code>{props.url}</code>
        <button type="button" class="mcp-oauth-link" disabled={props.waiting} onClick={props.onChange}>Change</button>
      </div>
      <hr />
      <p class="mcp-oauth-lead"><strong>{props.displayName} needs its own OAuth app.</strong> <span>It doesn't let {configuredPlatformName()} register one by itself, so create one in {props.displayName} and paste its details here.</span></p>
      <div class="mcp-oauth-step-row">
        <span class="mcp-oauth-num" aria-hidden="true">1</span>
        <div>
          <p>In {props.displayName}, create an OAuth app and add this redirect URL to it.</p>
          <div class="mcp-oauth-redirect-row">
            <div class="mcp-oauth-redirect" classList={{ "mcp-oauth-invalid": props.redirectError }}>
              <code>{props.redirectUri}</code>
            </div>
            <CopyRedirectButton text={props.redirectUri} ref={props.copyRef} />
          </div>
          <Show when={props.redirectError}>
            <p class="mcp-ext-error" role="alert">{props.displayName} refused this redirect URL. Add it to the app's redirect URLs exactly as shown, then try again.</p>
          </Show>
        </div>
      </div>
      <div class="mcp-oauth-step-row">
        <span class="mcp-oauth-num" aria-hidden="true">2</span>
        <div class="mcp-oauth-fields">
          <p>Paste the app's credentials.</p>
          <label>
            Client ID
            <input type="text" ref={props.clientRef} value={props.clientId} disabled={props.waiting} autocomplete="off" spellcheck={false}
              aria-invalid={props.clientError} onInput={(event) => props.onClientId(event.currentTarget.value)}
              classList={{ "mcp-oauth-invalid": props.clientError }} />
          </label>
          <Show when={props.clientError}>
            <p class="mcp-ext-error" role="alert">{props.displayName} doesn't recognise this client ID or secret. Copy both again from the app's settings.</p>
          </Show>
          <label>
            <span>Client secret · <span class="mcp-oauth-muted">optional</span></span>
            <span class="mcp-oauth-secret">
              <input type={reveal() ? "text" : "password"} value={props.secret} disabled={props.waiting} autocomplete="new-password" spellcheck={false}
                onInput={(event) => props.onSecret(event.currentTarget.value)} />
              <button type="button" class="mcp-oauth-eye" aria-label={reveal() ? "Hide client secret" : "Show client secret"} aria-pressed={reveal()} onClick={() => setReveal(!reveal())}><Eye off={reveal()} /></button>
            </span>
          </label>
          <p class="mcp-oauth-hint">Leave it empty if {props.displayName} didn't give you one.</p>
        </div>
      </div>
      <p class="mcp-oauth-note"><Lock /><span>Saved on this agent. The secret can't be read back. {props.singleUser ? `This agent signs in to ${props.displayName} through this app.` : `Everyone who connects ${props.displayName} on this agent signs in through this app.`} You can change it later on the extension's page.</span></p>
      <Show when={props.message}>{(message) => <p role="alert" class="mcp-ext-error">{message()}</p>}</Show>
      <div class="mcp-ext-dialog-actions">
        <button type="button" disabled={props.waiting} onClick={props.onCancel}>Cancel</button>
        <button type="submit" class="mcp-oauth-primary" disabled={props.waiting || props.clientId.trim() === ""}>
          <Show when={props.waiting} fallback="Save and connect"><span class="mcp-oauth-spinner" aria-hidden="true" /> Waiting for sign-in…</Show>
        </button>
      </div>
      <Show when={props.waiting}><p class="mcp-oauth-hint mcp-oauth-wait">Finish the sign-in in the new window.</p></Show>
    </div>
  );
}

export const MCP_OAUTH_APP_STYLES = `
.mcp-ext-dialog.mcp-ext-dialog-wide { width: min(480px, calc(100vw - 24px)); max-height: calc(100vh - 24px); overflow-y: auto; box-sizing: border-box; }
.mcp-oauth-step { display: grid; gap: 14px; animation: mcp-oauth-in .2s ease-out both; }
.mcp-oauth-step hr { border: 0; border-top: 1px solid var(--border-default); margin: 0; }
.mcp-oauth-step p { margin: 0; font-size: 13px; }
.mcp-oauth-url { display: flex; align-items: center; gap: 10px; min-width: 0; border: 1px solid var(--border-default); border-radius: 8px; padding: 8px 10px; background: var(--bg-base); }
.mcp-oauth-url .edit-agent-ext-icon { flex: none; }
.mcp-oauth-url code, .mcp-oauth-redirect code { font-family: var(--mono); font-size: 12px; overflow-wrap: anywhere; }
.mcp-oauth-url code { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mcp-ext-dialog button.mcp-oauth-link { border: 0; background: none; padding: 0; color: var(--primary-text); }
.mcp-oauth-lead span, .mcp-oauth-muted, .mcp-oauth-hint, .mcp-oauth-note { color: var(--text-secondary); }
.mcp-oauth-hint, .mcp-oauth-note { font-size: 12px !important; }
.mcp-oauth-step-row { display: grid; grid-template-columns: 22px 1fr; gap: 10px; align-items: start; }
.mcp-oauth-step-row > div { display: grid; gap: 8px; min-width: 0; }
.mcp-oauth-num { width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; font-size: 12px; background: var(--bg-base); border: 1px solid var(--border-default); color: var(--text-secondary); }
.mcp-oauth-redirect-row { display: flex; align-items: center; gap: 8px; }
.mcp-oauth-redirect { flex: 1; min-width: 0; border: 1px solid var(--border-default); border-radius: 8px; padding: 8px 10px; background: var(--bg-base); }
.mcp-oauth-redirect code { flex: 1; min-width: 0; }
.mcp-ext-dialog button.mcp-oauth-copy { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.mcp-oauth-fields label { display: grid; gap: 5px; }
.mcp-ext-dialog .mcp-oauth-fields input[type=text], .mcp-ext-dialog .mcp-oauth-fields input[type=password] { width: 100%; box-sizing: border-box; border: 1px solid var(--border-default); border-radius: 7px; padding: 9px; color: var(--text-primary); background: var(--bg-base); font: inherit; }
.mcp-oauth-secret { position: relative; display: block; }
.mcp-oauth-secret input { padding-right: 40px !important; }
.mcp-ext-dialog button.mcp-oauth-eye { position: absolute; right: 2px; top: 50%; transform: translateY(-50%); border: 0; background: none; padding: 6px; display: grid; place-items: center; }
.mcp-oauth-invalid { border-color: #c5221f !important; }
.mcp-oauth-note { display: grid !important; grid-template-columns: 14px 1fr; gap: 8px; align-items: start; }
.mcp-oauth-note svg { margin-top: 2px; }
.mcp-ext-dialog button.mcp-oauth-primary { background: var(--primary); border-color: var(--primary); color: var(--on-ink); display: inline-flex; align-items: center; gap: 6px; }
.mcp-oauth-spinner { width: 12px; height: 12px; border-radius: 50%; border: 2px solid color-mix(in srgb, currentColor 40%, transparent); border-top-color: currentColor; animation: mcp-oauth-spin .9s linear infinite; }
.mcp-oauth-wait { text-align: right; }
.mcp-oauth-step .mcp-ext-error { color: #c5221f; }
@keyframes mcp-oauth-in { from { opacity: 0; } }
@keyframes mcp-oauth-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .mcp-oauth-step, .mcp-oauth-section-body, .mcp-oauth-spinner { animation: none; } }
@media (max-width: 480px) {
  .mcp-ext-dialog .mcp-oauth-fields input[type=text], .mcp-ext-dialog .mcp-oauth-fields input[type=password] { font-size: 16px; min-height: 44px; }
  .mcp-ext-dialog button { min-height: 44px; }
  .mcp-ext-dialog button.mcp-oauth-eye { min-width: 44px; min-height: 44px; }
  .mcp-ext-dialog-wide .mcp-ext-dialog-actions { flex-direction: column-reverse; }
}
`;
