import { createComputed, createEffect, createMemo, createSignal, createUniqueId, on, onCleanup, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { normalizeMcpServerUrl } from "@mage/shared/mcp-url";
import { fetchMcpStatus, type McpServerStatus } from "../api/connections";
import { gatewayKey, type GatewayName } from "../api/gateway";
import { OAuthClientRequiredError, fetchMcpOAuthStatus, type McpOAuthStatus } from "../api/mcp-oauth-client";
import { addMcpServer, mcpDisplayName, type McpScope, type McpServerList } from "../api/mcp-servers";
import { createOAuthPopupFlow, type OAuthVerdict } from "../lib/oauth-popup-flow";
import { readOAuthResult } from "../lib/oauth-return";
import { McpOAuthStep, MCP_OAUTH_APP_STYLES } from "./McpOAuthApp";
import { Button } from "./ui/Button";
import { ToastNotification, type ToastVariant } from "./ui/Toast";
import "./AddCustomExtension.css";

const DUPLICATE_MCP_MESSAGE = "This MCP server has already been added.";

export function AddCustomExtension(props: {
  agentId: string | undefined;
  gateway: GatewayName;
  singleUser: boolean;
  user?: { id: string };
  list?: McpServerList;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reload: () => Promise<boolean>;
  onConnected?: (name: string) => void;
  popup?: boolean;
  visible?: boolean;
  mount?: HTMLElement;
}) {
  const titleId = createUniqueId();
  const addOpen = () => props.open;
  const setAddOpen = props.onOpenChange;
  const [mcpUrl, setMcpUrl] = createSignal("");
  const [pickedScope, setMcpScope] = createSignal<McpScope>();
  const mcpScope = (): McpScope => !props.user || (props.popup && props.singleUser) ? "team" : pickedScope() ?? "personal";
  const [mcpError, setMcpError] = createSignal<string>();
  const oauthResult = props.popup ? undefined : readOAuthResult();
  const [mcpAddedToast, setMcpAddedToast] = createSignal<{ message: string; variant: ToastVariant } | undefined>(oauthResult
    ? { message: oauthResult.status === "connected" ? "Connected" : oauthResult.error ?? "Connection failed.", variant: oauthResult.status === "connected" ? "success" : "error" }
    : undefined);
  const [mcpBusy, setMcpBusy] = createSignal(false);
  // After an uncertain add error the list read failed too. Another add stays off until a read works.
  const [mcpListUnknown, setMcpListUnknown] = createSignal(false);
  // The identity of the add dialog: gateway and runnable agent. Each change starts a new generation, so a late
  // answer of an older add changes no dialog, toast, or list, and refreshes no other target.
  const addIdentity = createMemo(() => {
    const id = props.agentId;
    return id === undefined ? undefined : gatewayKey(props.gateway, id);
  });
  let addGeneration = 0;
  createComputed(() => {
    void addIdentity();
    addGeneration++;
    setMcpBusy(false);
    setMcpListUnknown(false);
    setMcpScope(undefined);
    setMcpError(undefined);
    setAddOpen(false);
    setMcpUrl("");
  });
  createEffect(on(addOpen, (open) => { if (open) setMcpError(undefined); }));

  const addFlow = createOAuthPopupFlow();
  // A new agent or gateway ends the sign-in of the old one.
  createEffect(() => {
    void addIdentity();
    addFlow.cancel();
  });
  const addFlowBusy = () => addFlow.state().phase === "preparing" || addFlow.state().phase === "waiting";
  const addFlowFailure = () => {
    const current = addFlow.state();
    // A failed add already shows its own error in the dialog, and so does the OAuth app step.
    return current.phase === "failed" && current.reason !== "start_failed" && !oauthStep() ? current.message : undefined;
  };

  // A server without dynamic client registration: the dialog asks for the OAuth app of the user.
  type OAuthStepState = { displayName: string; iconUrl?: string; url: string; redirectUri: string };
  const [oauthStep, setOauthStep] = createSignal<OAuthStepState>();
  const [oauthClientId, setOauthClientId] = createSignal("");
  const [oauthSecret, setOauthSecret] = createSignal("");
  let oauthAppUrl: string | undefined;
  let clientInput: HTMLInputElement | undefined;
  let copyButton: HTMLButtonElement | undefined;
  // The typed app lives only while the dialog is open.
  createComputed(() => {
    if (addOpen()) return;
    setOauthStep(undefined);
    setOauthClientId("");
    setOauthSecret("");
    oauthAppUrl = undefined;
  });
  const oauthFailure = () => {
    const current = addFlow.state();
    return current.phase === "failed" ? current : undefined;
  };
  const oauthFieldError = (kind: "client" | "redirect") => {
    const failure = oauthFailure();
    return failure?.reason === "attempt_failed" && failure.detail === kind;
  };
  const oauthMessage = () => {
    const failure = oauthFailure();
    if (!failure) return undefined;
    if (failure.reason !== "attempt_failed") return failure.message;
    return failure.detail === "client" || failure.detail === "redirect" ? undefined : "Sign-in failed. Check the client ID, secret and redirect URL, then try again.";
  };
  createEffect(() => {
    const failure = oauthFailure();
    if (failure?.reason !== "attempt_failed") return;
    queueMicrotask(() => (failure.detail === "client" ? clientInput : failure.detail === "redirect" ? copyButton : undefined)?.focus());
  });

  // One add attempt has its own record. It ends on Cancel, on replacement by a newer attempt, on a new target,
  // and when the page closes. Every effect of the attempt checks the record first. A cancelled fetch or popup
  // does not prove that the server stopped, so a cancelled submitted add needs a list read before another add.
  type AddAttempt = { gen: number; key: string; submitted: boolean; state: "pending" | "added" | "failed" };
  let activeAttempt: AddAttempt | undefined;
  const attemptLive = (attempt: AddAttempt) => activeAttempt === attempt && attempt.gen === addGeneration && addIdentity() === attempt.key;
  const targetLive = (attempt: AddAttempt) => attempt.gen === addGeneration && addIdentity() === attempt.key;
  // The busy state belongs to the newest attempt. An older attempt never frees it.
  const release = (attempt: AddAttempt) => { if (targetLive(attempt) && (activeAttempt === attempt || activeAttempt === undefined)) setMcpBusy(false); };

  // Reads the list of the exact target again and keeps another add off while the state is unknown.
  const settleList = async (live: () => boolean) => {
    if (!live()) return;
    const read = await props.reload().catch(() => false);
    if (live()) setMcpListUnknown(!read);
  };
  const retryListRead = async () => {
    const mine = addGeneration;
    const key = addIdentity();
    setMcpBusy(true);
    const live = () => addGeneration === mine && addIdentity() === key;
    await settleList(live);
    if (live()) setMcpBusy(false);
  };

  /** Ends the active attempt. A submitted add that has no answer yet is uncertain, so the list of its target is read first. */
  const endAttempt = (recover: boolean) => {
    const attempt = activeAttempt;
    if (!attempt) return;
    activeAttempt = undefined;
    addFlow.cancel();
    if (!targetLive(attempt)) return;
    if (attempt.state !== "pending") return;
    if (recover && attempt.submitted) {
      void settleList(() => targetLive(attempt)).then(() => { if (targetLive(attempt) && activeAttempt === undefined) setMcpBusy(false); });
    } else if (!attempt.submitted) {
      setMcpBusy(false);
    }
  };
  const cancelAdd = () => endAttempt(true);
  /** The answer of an ended attempt changes no dialog. The add may still have changed the server, so the list of its target is read again. */
  const lateAnswer = (attempt: AddAttempt) => {
    if (targetLive(attempt)) void settleList(() => targetLive(attempt));
  };
  onCleanup(() => { addGeneration++; activeAttempt = undefined; });

  /**
   * The click opens the popup first. The add result can already hold the
   * authorization URL, and the page opens it directly: no second grant starts.
   */
  const addWithPopup = (attempt: AddAttempt, targetId: string, host: GatewayName, href: string, run: { onAdded: (result: Awaited<ReturnType<typeof addMcpServer>>) => void; onFailed: (cause: unknown) => void; done: () => Promise<void> }) => {
    const scope = mcpScope();
    let addedName: string | undefined;
    let firstRead = true;
    const stateOf = (statuses: McpServerStatus[]) => statuses.find((item) => item.name === addedName)?.state;
    void addFlow.begin<McpServerStatus[]>({
      // The server does not exist before the add, so the first snapshot is empty and needs no request.
      read: async (signal) => {
        if (firstRead) { firstRead = false; return []; }
        return fetchMcpStatus(targetId, scope, host, signal);
      },
      start: async () => {
        attempt.submitted = true;
        try {
          const result = await addMcpServer(targetId, href, scope, undefined, host);
          if (!attemptLive(attempt)) { lateAnswer(attempt); return undefined; }
          addedName = result.server.name;
          run.onAdded(result);
          return result.authorizationUrl;
        } catch (cause) {
          if (!attemptLive(attempt)) lateAnswer(attempt);
          run.onFailed(cause);
          throw cause;
        }
      },
      // The add call can run longer than the default deadline: the remote discovers the server first.
      startTimeoutMs: 50_000,
      verdict: (_before, now): OAuthVerdict => (stateOf(now) === "connected" ? "connected" : "pending"),
      canProve: () => true,
      onConnected: async () => {
        if (!attemptLive(attempt)) return;
        await props.reload();
        if (attemptLive(attempt) && addedName) props.onConnected?.(addedName);
      },
    }).then(run.done);
  };

  /** Sign in with the OAuth app the user typed. Nothing is saved before the sign-in succeeds. */
  const connectOAuthApp = (event: SubmitEvent) => {
    event.preventDefault();
    const step = oauthStep();
    const targetId = props.agentId;
    const key = addIdentity();
    const clientId = oauthClientId().trim();
    if (!step || props.list?.canConfigureTeam === false || addFlowBusy() || mcpListUnknown() || !targetId || !key || clientId === "") return;
    if (activeAttempt) { activeAttempt = undefined; addFlow.cancel(); }
    const attempt: AddAttempt = { gen: addGeneration, key, submitted: false, state: "pending" };
    activeAttempt = attempt;
    setMcpBusy(true);
    setMcpError(undefined);
    const scope = mcpScope();
    const host = props.gateway;
    const secret = oauthSecret();
    const wanted = normalizeMcpServerUrl(step.url);
    const sameServer = (url: string) => normalizeMcpServerUrl(url) === wanted;
    const failureAt = (status: McpOAuthStatus) => status.failedAttempts.find((item) => sameServer(item.url));
    let addedName: string | undefined;
    void addFlow.begin<McpOAuthStatus>({
      read: (signal) => fetchMcpOAuthStatus(targetId, scope, host, signal),
      start: async () => {
        attempt.submitted = true;
        try {
          const result = await addMcpServer(targetId, step.url, scope, undefined, host, { clientId, ...(secret === "" ? {} : { clientSecret: secret }) });
          if (!attemptLive(attempt)) { lateAnswer(attempt); return undefined; }
          addedName = result.server.name;
          return result.authorizationUrl;
        } catch (cause) {
          if (!attemptLive(attempt)) lateAnswer(attempt);
          throw cause;
        }
      },
      startTimeoutMs: 50_000,
      // A newer failure of this URL wins over a connected status: an older grant can survive a failed attempt.
      verdict: (before, now): OAuthVerdict => {
        const failed = failureAt(now);
        if (failed && failed.at !== failureAt(before)?.at) return { failed: failed.kind };
        return now.servers.some((server) => server.name === addedName && server.url !== undefined && sameServer(server.url) && server.state === "connected") ? "connected" : "pending";
      },
      canProve: () => true,
      onConnected: async () => {
        if (!attemptLive(attempt)) return;
        attempt.state = "added";
        setAddOpen(false);
        setMcpAddedToast({ message: `Added ${step.displayName}.`, variant: "success" });
        release(attempt);
        await props.reload();
      },
    }).then(async () => {
      if (!attemptLive(attempt)) return;
      if (attempt.state !== "added") release(attempt);
    });
  };

  const addCustomExtension = async (event: SubmitEvent) => {
    event.preventDefault();
    const targetId = props.agentId;
    const key = addIdentity();
    // No resolved target means no add: a lookup that failed must not fall back to a local call.
    if (props.list?.canConfigureTeam === false || mcpBusy() || mcpListUnknown() || !targetId || !key) return;
    let url: URL;
    try {
      url = new URL(mcpUrl().trim());
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
    } catch {
      setMcpError("Enter an HTTP or HTTPS server URL.");
      return;
    }
    const sameUrl = (candidate: string) => candidate.replace(/\/+$/, "") === url.href.replace(/\/+$/, "");
    if (props.list?.servers.some((server) => {
      if (!server.url) return false;
      try { return sameUrl(new URL(server.url).href); } catch { return false; }
    })) {
      setMcpAddedToast({ message: DUPLICATE_MCP_MESSAGE, variant: "warning" });
      return;
    }
    // A newer attempt replaces the older one. The older one is certain here: its add already answered.
    if (activeAttempt) { activeAttempt = undefined; addFlow.cancel(); }
    const attempt: AddAttempt = { gen: addGeneration, key, submitted: false, state: "pending" };
    activeAttempt = attempt;
    setMcpBusy(true);
    setMcpError(undefined);
    const host = props.gateway;
    const run = {
      onAdded: (result: Awaited<ReturnType<typeof addMcpServer>>) => {
        attempt.state = "added";
        setAddOpen(false);
        setMcpUrl("");
        setMcpAddedToast({ message: `Added ${mcpDisplayName(result.server.name, result.server.title)}.`, variant: "success" });
        void props.reload();
        // The add answered, so the dialog is free again. A remote sign-in may still wait.
        release(attempt);
      },
      onFailed: (cause: unknown) => {
        if (!attemptLive(attempt)) return;
        if (cause instanceof OAuthClientRequiredError) {
          // Nothing was added: the same dialog asks for the OAuth app.
          if (oauthAppUrl !== undefined && !sameUrl(oauthAppUrl)) { setOauthClientId(""); setOauthSecret(""); }
          oauthAppUrl = url.href;
          setOauthStep({ displayName: cause.displayName ?? mcpDisplayName(cause.name), iconUrl: cause.iconUrl, url: url.href, redirectUri: cause.redirectUri });
          return;
        }
        attempt.state = "failed";
        const message = cause instanceof Error ? cause.message : "Failed to add MCP server.";
        if (message === DUPLICATE_MCP_MESSAGE) setMcpAddedToast({ message, variant: "warning" });
        else setMcpError(message);
      },
      // The remote can add before its answer fails, so the list of this target must settle before another add.
      done: async () => {
        // An ended attempt frees nothing: its recovery read owns the busy state.
        if (!attemptLive(attempt)) return;
        if (attempt.state === "failed" || (attempt.submitted && attempt.state === "pending" && !oauthStep())) await settleList(() => targetLive(attempt));
        if (attempt.state !== "added") release(attempt);
      },
    };
    if (props.popup || host !== undefined) {
      addWithPopup(attempt, targetId, host, url.href, run);
      return;
    }
    try {
      attempt.submitted = true;
      const result = await addMcpServer(targetId, url.href, mcpScope(), window.location.pathname + window.location.search + window.location.hash);
      if (attemptLive(attempt)) {
        run.onAdded(result);
        if (result.authorizationUrl) window.location.assign(result.authorizationUrl);
      } else lateAnswer(attempt);
    } catch (cause) {
      if (attemptLive(attempt)) run.onFailed(cause);
      else lateAnswer(attempt);
    }
    await run.done();
  };

  const dialog = () => (
    <div class="mcp-ext-dialog-backdrop" onClick={(event) => { if (event.target === event.currentTarget && !mcpBusy() && !addFlowBusy()) setAddOpen(false); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} class="mcp-ext-dialog" classList={{ "mcp-ext-dialog-wide": !!oauthStep() }}>
        <form onSubmit={(event) => { if (oauthStep()) connectOAuthApp(event); else void addCustomExtension(event); }}>
          <h2 id={titleId}>Add custom extension</h2>
          <Show when={oauthStep()} fallback={<>
            <label>MCP server URL<input type="url" required placeholder="https://example.com/mcp" value={mcpUrl()} onInput={(event) => setMcpUrl(event.currentTarget.value)} /></label>
            <Show when={!props.singleUser}>
              <fieldset>
                <legend>Connection</legend>
                <label><input type="radio" name="mcp-scope" checked={mcpScope() === "personal"} disabled={!props.user} onChange={() => setMcpScope("personal")} /> Just me</label>
                <label><input type="radio" name="mcp-scope" checked={mcpScope() === "team"} onChange={() => setMcpScope("team")} /> Whole team</label>
              </fieldset>
            </Show>
            <Show when={mcpError()}>{(message) => <p role="alert" class="mcp-ext-error">{message()}</p>}</Show>
            <Show when={addFlowFailure()}>{(message) => <p role="alert" class="mcp-ext-error">{message()}</p>}</Show>
            <Show when={mcpListUnknown()}>
              <p role="alert" class="mcp-ext-error">The server list could not be read after the error, and the server may exist. Read the list before you add again. <button type="button" disabled={mcpBusy()} onClick={() => void retryListRead()}>Read list</button></p>
            </Show>
            <div class="mcp-ext-dialog-actions">
              <button type="button" disabled={mcpBusy()} onClick={() => setAddOpen(false)}>Cancel</button>
              <button type="submit" disabled={mcpBusy() || mcpListUnknown()}>{mcpBusy() ? "Adding…" : "Add and connect"}</button>
            </div>
          </>}>
            {(step) => (
              <McpOAuthStep
                singleUser={props.singleUser}
                displayName={step().displayName} iconUrl={step().iconUrl} url={step().url} redirectUri={step().redirectUri}
                clientId={oauthClientId()} onClientId={setOauthClientId} secret={oauthSecret()} onSecret={setOauthSecret}
                waiting={addFlowBusy()} clientError={oauthFieldError("client")} redirectError={oauthFieldError("redirect")}
                message={oauthMessage() ?? mcpError()}
                onChange={() => { addFlow.cancel(); setOauthStep(undefined); }} onCancel={() => setAddOpen(false)}
                clientRef={(element) => { clientInput = element; }} copyRef={(element) => { copyButton = element; }}
              />
            )}
          </Show>
        </form>
      </div>
    </div>
  );

  const view = () => <>
    <style>{MCP_OAUTH_APP_STYLES}</style>
    <Show when={!addOpen() ? mcpError() : undefined}>{(message) => <p role="alert" class="mcp-ext-error">{message()}</p>}</Show>
    <Show when={addFlowBusy() && !oauthStep()}>
      <p role="status" class="mcp-ext-status">Finish the sign-in in the new window. This page confirms the connection. <Button size="sm" variant="ghost" onClick={cancelAdd}>Cancel</Button></p>
    </Show>
    <Show when={!addOpen() ? addFlowFailure() : undefined}>{(message) => <p role="alert" class="mcp-ext-error">{message()}</p>}</Show>
    <Show when={mcpAddedToast()}>
      {(toast) => <ToastNotification message={toast().message} variant={toast().variant} onClose={() => setMcpAddedToast(undefined)} />}
    </Show>
    <Show when={addOpen() && props.agentId && props.list?.canConfigureTeam !== false}>
      <Show when={props.popup} fallback={dialog()}>
        <Portal>{dialog()}</Portal>
      </Show>
    </Show>
  </>;

  return <Show when={props.visible !== false}>
    <Show when={props.mount} keyed fallback={view()}>
      {(mount) => <Portal mount={mount}>{view()}</Portal>}
    </Show>
  </Show>;
}
