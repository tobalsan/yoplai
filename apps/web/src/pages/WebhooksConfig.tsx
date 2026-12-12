import { A, useParams } from "@solidjs/router";
import { createComputed, createEffect, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import {
  createWebhook,
  deleteWebhook,
  fetchWebhooks,
  rotateWebhook,
  updateWebhook,
  type WebhookCredentials,
  type WebhookField,
  type WebhookPatch,
} from "../api/webhooks";
import { fetchAgents } from "../api/agents";
import { ScopeIcon } from "../components/CredentialScopeTabs";
import { MODES, SCHEDULES_STYLES } from "./SchedulesPanel";
import { decodeRouteParam } from "../lib/path";
import { useAgentTarget } from "../lib/agent-target";
import { isSingleUser, useRequester } from "../lib/requester";
import { fetchAgentExtensions } from "../api/extensions";
import { gatewayKey, rawAgentId } from "../api/gateway";

function WebhookUrl(props: { name: string; url: string }) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.url);
      setCopied(true);
      clearTimeout(timer);
      timer = setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div class="webhook-url">
      <input
        type="text"
        readonly
        value={props.url}
        aria-label={`Webhook URL for ${props.name}`}
        onFocus={(event) => event.currentTarget.select()}
      />
      <button
        type="button"
        aria-label={`Copy URL for ${props.name}`}
        onClick={() => void copy()}
      >
        {copied() ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

type Dialog =
  | { kind: "form"; webhook?: WebhookCredentials }
  | { kind: "created"; webhook: WebhookCredentials; regenerated: boolean }
  | { kind: "regenerate"; webhook: WebhookCredentials }
  | { kind: "delete"; webhook: WebhookCredentials };
type FieldErrors = Partial<Record<WebhookField, string>>;
type SecretAction = "keep" | "replace" | "remove";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DEFAULT_MAX_PAYLOAD_KB = 1024;
const OWNER_ONLY_TITLE = "Only the owner can change this webhook";
const TEAM_ONLY_TITLE = "Only agent managers can change team webhooks";

const Icon = (props: { path: string; viewBox?: string }) => (
  <svg viewBox={props.viewBox ?? "0 0 20 20"} aria-hidden="true"><path d={props.path} /></svg>
);
const HOOK_PATH = "M8 6h4M4 10h12M8 14h4M6 4L4 6l2 2M14 12l2 2-2 2";
const LOCK = (
  <svg viewBox="0 0 12 12"><rect x="3" y="5.5" width="6" height="4.5" rx="1" /><path d="M4.25 5.5V4a1.75 1.75 0 0 1 3.5 0v1.5" /></svg>
);

/** Copy field of the created and regenerated views. */
function BigUrl(props: { name: string; url: string }) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.url);
      setCopied(true);
      clearTimeout(timer);
      timer = setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div class="wh-big-url">
      <input type="text" readonly value={props.url} aria-label={`Webhook URL for ${props.name}`} onFocus={(event) => event.currentTarget.select()} />
      <button type="button" class="wh-btn wh-btn-primary" aria-label={`Copy URL for ${props.name}`} onClick={() => void copy()}>
        {copied() ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export default function WebhooksConfigPage() {
  const routeParams = useParams<{ agentId: string }>();
  const params = { get agentId() { return decodeRouteParam(routeParams.agentId); } };
  const { target, retry } = useAgentTarget(() => params.agentId);
  const gateway = () => { const current = target(); return current.state === "ready" ? current.gateway : undefined; };
  const requester = useRequester(gateway);
  const multi = () => target().state === "ready" && requester().multiUser;
  const [teamPermission, { refetch: refetchTeamPermission }] = createResource(
    () => {
      const current = target();
      const user = requester().user;
      return current.state === "ready" && multi() && user
        ? { agentId: current.agentId, gateway: current.gateway, userId: user.id }
        : false;
    },
    async ({ agentId, gateway: host }) => {
      const entries = await fetchAgentExtensions(agentId, host).catch(() => undefined);
      return entries?.find((entry) => entry.id === "webhooks")?.canConfigureTeam;
    }
  );
  const canManageTeam = () => isSingleUser(requester()) || (multi() && teamPermission.state === "ready" && teamPermission() === true);
  const canCreate = () => canManageTeam() || (multi() && !!requester().user && teamPermission.state === "ready" && teamPermission() === false);
  const langfuseEnabled = () => requester().isExtensionEnabled("langfuse");
  // The page names the gateway and the agent of each request. A late answer of another one changes nothing.
  // Each visit has its own number. Returning to the same gateway and agent is a new visit, so an answer
  // that started in an older visit changes nothing. The page closing ends the visit too.
  let visit = 0;
  createComputed(() => { void gatewayKey(gateway(), params.agentId); visit++; });
  onCleanup(() => { visit++; });
  const scopeOf = (host: string | undefined, agentId: string) => `${visit}|${gatewayKey(host, agentId)}`;
  const sameScope = (key: string) => key === scopeOf(gateway(), params.agentId);
  const [error, setError] = createSignal<string>();
  const [busy, setBusy] = createSignal<string[]>([]);
  // Optimistic on/off state while a toggle request is in flight.
  const [pending, setPending] = createSignal<Record<string, boolean>>({});
  const [loadError, setLoadError] = createSignal<string>();
  const [dialog, setDialog] = createSignal<Dialog>();
  const [menuFor, setMenuFor] = createSignal<string>();
  const [flash, setFlash] = createSignal<string>();
  const [saving, setSaving] = createSignal(false);
  const [dialogError, setDialogError] = createSignal<string>();
  const [webhooks, { mutate, refetch }] = createResource(
    () => { const current = target(); return current.state === "ready" ? { agentId: current.agentId, gateway: current.gateway } : null; },
    async ({ agentId, gateway: host }) => {
      setLoadError(undefined);
      setError(undefined);
      setBusy([]);
      setPending({});
      setDialog(undefined);
      setMenuFor(undefined);
      setSaving(false);
      const startedIn = scopeOf(host, agentId);
      try {
        return await fetchWebhooks(agentId, host);
      } catch (cause) {
        if (sameScope(startedIn))
          setLoadError(
            cause instanceof Error
              ? cause.message
              : "Failed to load webhooks. Try again."
          );
        return [];
      }
    }
  );
  // A list from another agent or gateway never survives a move to a new target.
  createEffect(on(() => gatewayKey(gateway(), params.agentId), () => {
    setDialog(undefined);
    setMenuFor(undefined);
    setSaving(false);
  }, { defer: true }));
  const [agents] = createResource(async () => {
    try { return await fetchAgents(); } catch { return []; }
  });
  const rawId = () => rawAgentId(params.agentId, gateway());
  const agentName = () => agents()?.find((agent) => agent.id === params.agentId)?.name || rawId();

  const isReadOnly = (webhook: WebhookCredentials) =>
    !webhook.url || (webhook.credentialMode === "owner"
      ? !isSingleUser(requester()) && (!webhook.ownerUserId || webhook.ownerUserId !== requester().user?.id)
      : !canManageTeam());
  const readOnlyTitle = (webhook: WebhookCredentials) =>
    webhook.credentialMode === "owner" ? OWNER_ONLY_TITLE : TEAM_ONLY_TITLE;

  const replaceWebhook = (updated: WebhookCredentials) =>
    mutate((current) => current?.map((item) => (item.name === updated.name ? updated : item)));

  const changeMode = async (
    webhook: WebhookCredentials,
    credentialMode: WebhookCredentials["credentialMode"]
  ) => {
    if (
      busy().includes(webhook.name) ||
      (credentialMode === "owner" ? !requester().user : !canManageTeam()) ||
      isReadOnly(webhook) ||
      webhook.credentialMode === credentialMode
    )
      return;
    const agentId = params.agentId;
    const host = gateway();
    const scopeKey = scopeOf(host, agentId);
    setError(undefined);
    setBusy((current) => [...current, webhook.name]);
    try {
      const updated = await updateWebhook(agentId, webhook.name, {
        credentialMode,
      }, host);
      if (!sameScope(scopeKey)) return;
      replaceWebhook(updated);
    } catch (cause) {
      if (!sameScope(scopeKey)) return;
      setError(
        cause instanceof Error
          ? cause.message
          : "Failed to update webhook. Try again."
      );
      mutate((current) =>
        current?.map((item) =>
          item.name === webhook.name ? { ...item } : item
        )
      );
    } finally {
      if (sameScope(scopeKey))
        setBusy((current) => current.filter((name) => name !== webhook.name));
    }
  };

  const toggleEnabled = async (
    webhook: WebhookCredentials,
    enabled: boolean
  ) => {
    if (
      busy().includes(webhook.name) ||
      Object.hasOwn(pending(), webhook.name) ||
      isReadOnly(webhook)
    )
      return;
    const agentId = params.agentId;
    const host = gateway();
    const scopeKey = scopeOf(host, agentId);
    setError(undefined);
    setBusy((current) => [...current, webhook.name]);
    setPending((current) => ({ ...current, [webhook.name]: enabled }));
    try {
      const updated = await updateWebhook(agentId, webhook.name, { enabled }, host);
      if (!sameScope(scopeKey)) return;
      replaceWebhook(updated);
    } catch (cause) {
      if (!sameScope(scopeKey)) return;
      setError(
        cause instanceof Error
          ? cause.message
          : "Failed to update webhook. Try again."
      );
    } finally {
      if (sameScope(scopeKey)) {
        setPending(({ [webhook.name]: _done, ...rest }) => rest);
        setBusy((current) => current.filter((name) => name !== webhook.name));
      }
    }
  };

  // ---- Add / Edit form ----
  const [formName, setFormName] = createSignal("");
  const [formPrompt, setFormPrompt] = createSignal("");
  const [formMode, setFormMode] = createSignal<WebhookCredentials["credentialMode"]>("team");
  const [formTrace, setFormTrace] = createSignal(true);
  const [advancedOpen, setAdvancedOpen] = createSignal(false);
  const [secretText, setSecretText] = createSignal("");
  const [secretShown, setSecretShown] = createSignal(false);
  const [secretAction, setSecretAction] = createSignal<SecretAction>("keep");
  const [checkLocation, setCheckLocation] = createSignal<"none" | "header" | "payload">("none");
  const [checkField, setCheckField] = createSignal("");
  const [sizeKb, setSizeKb] = createSignal(String(DEFAULT_MAX_PAYLOAD_KB));
  const [fieldErrors, setFieldErrors] = createSignal<FieldErrors>({});
  const editing = () => { const open = dialog(); return open?.kind === "form" ? open.webhook : undefined; };
  const hasSecret = () => editing()?.hasSigningSecret === true;
  const focusOnOpen = (element: HTMLElement) => queueMicrotask(() => element.focus());

  const openForm = (webhook?: WebhookCredentials) => {
    if (webhook ? isReadOnly(webhook) : !canCreate()) return;
    setMenuFor(undefined);
    setDialogError(undefined);
    setFieldErrors({});
    setSecretText("");
    setSecretShown(false);
    setSecretAction("keep");
    setFormName(webhook?.name ?? "");
    setFormPrompt(webhook?.prompt ?? "");
    setFormMode(webhook?.credentialMode ?? (canManageTeam() ? "team" : "owner"));
    setFormTrace(webhook ? webhook.langfuseTracing === true : true);
    setCheckLocation(webhook?.verification?.location ?? "none");
    setCheckField(webhook?.verification?.fieldName ?? "");
    setSizeKb(String(webhook?.maxPayloadSize ? webhook.maxPayloadSize / 1024 : DEFAULT_MAX_PAYLOAD_KB));
    setAdvancedOpen(false);
    setDialog({ kind: "form", webhook });
  };
  const openConfirm = (kind: "regenerate" | "delete", webhook: WebhookCredentials) => {
    if (isReadOnly(webhook)) return;
    setMenuFor(undefined);
    setDialogError(undefined);
    setDialog({ kind, webhook });
  };
  // Keep Tab inside the open dialog so the page behind it can't be reached.
  const trapTab = (event: KeyboardEvent) => {
    if (event.key !== "Tab") return;
    const box = (event.currentTarget as HTMLElement).querySelector<HTMLElement>("[role=dialog],[role=alertdialog]");
    const items = box ? [...box.querySelectorAll<HTMLElement>("button,input,select,textarea,a[href],[tabindex]:not([tabindex='-1'])")].filter((el) => !el.hasAttribute("disabled")) : [];
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (event.shiftKey ? active === first || !box!.contains(active) : active === last || !box!.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };
  const closeDialog = () => {
    if (saving()) return;
    const open = dialog();
    if (open?.kind === "created" && !open.regenerated) setFlash(open.webhook.name);
    setDialog(undefined);
  };

  const validate = (): FieldErrors => {
    const errors: FieldErrors = {};
    if (!editing() && !NAME_PATTERN.test(formName())) errors.name = "Use letters, digits, - and _ only. No “:”.";
    if (!formPrompt().trim()) errors.prompt = "Write a prompt.";
    const kb = Number(sizeKb());
    if (!(kb > 0)) errors.maxPayloadSize = "Enter a size above 0 KB.";
    if (checkLocation() !== "none" && !checkField().trim()) errors.verification = "Enter the field name.";
    return errors;
  };

  const submitForm = async () => {
    if (saving()) return;
    const errors = validate();
    setFieldErrors(errors);
    setDialogError(undefined);
    if (Object.keys(errors).length > 0) {
      if (errors.maxPayloadSize || errors.verification) setAdvancedOpen(true);
      return;
    }
    const existing = editing();
    const patch: WebhookPatch = { prompt: formPrompt() };
    if (multi()) patch.credentialMode = formMode();
    if (langfuseEnabled()) patch.langfuseTracing = formTrace();
    const bytes = Math.round(Number(sizeKb()) * 1024);
    if (existing || bytes !== DEFAULT_MAX_PAYLOAD_KB * 1024) patch.maxPayloadSize = bytes;
    if (checkLocation() !== "none") patch.verification = { location: checkLocation() as "header" | "payload", fieldName: checkField().trim() };
    else if (existing?.verification) patch.verification = null;
    if (existing) {
      if ((!hasSecret() || secretAction() === "replace") && secretText()) patch.signingSecret = secretText();
      if (secretAction() === "remove") patch.signingSecret = "";
    } else if (secretText()) {
      patch.signingSecret = secretText();
    }
    const agentId = params.agentId;
    const host = gateway();
    const scopeKey = scopeOf(host, agentId);
    setSaving(true);
    try {
      if (existing) {
        const updated = await updateWebhook(agentId, existing.name, patch, host);
        if (!sameScope(scopeKey)) return;
        replaceWebhook(updated);
        setDialog(undefined);
      } else {
        const created = await createWebhook(agentId, { ...patch, name: formName(), prompt: formPrompt() }, host);
        if (!sameScope(scopeKey)) return;
        mutate((current) => [...(current ?? []), created]);
        setDialog({ kind: "created", webhook: created, regenerated: false });
      }
    } catch (cause) {
      if (!sameScope(scopeKey)) return;
      const field = (cause as { field?: WebhookField }).field;
      const message = cause instanceof Error ? cause.message : "Failed to save webhook. Try again.";
      if (field) {
        setFieldErrors({ [field]: message });
        if (field === "signingSecret" || field === "verification" || field === "maxPayloadSize") setAdvancedOpen(true);
      } else {
        setDialogError(message);
      }
    } finally {
      if (sameScope(scopeKey)) setSaving(false);
    }
  };

  const regenerate = async (webhook: WebhookCredentials) => {
    if (saving()) return;
    const agentId = params.agentId;
    const host = gateway();
    const scopeKey = scopeOf(host, agentId);
    setSaving(true);
    setDialogError(undefined);
    try {
      const updated = await rotateWebhook(agentId, webhook.name, host);
      if (!sameScope(scopeKey)) return;
      replaceWebhook(updated);
      setDialog({ kind: "created", webhook: updated, regenerated: true });
    } catch (cause) {
      if (sameScope(scopeKey)) setDialogError(cause instanceof Error ? cause.message : "Failed to regenerate the URL. Try again.");
    } finally {
      if (sameScope(scopeKey)) setSaving(false);
    }
  };

  const remove = async (webhook: WebhookCredentials) => {
    if (saving()) return;
    const agentId = params.agentId;
    const host = gateway();
    const scopeKey = scopeOf(host, agentId);
    setSaving(true);
    setDialogError(undefined);
    try {
      await deleteWebhook(agentId, webhook.name, host);
      if (!sameScope(scopeKey)) return;
      mutate((current) => current?.filter((item) => item.name !== webhook.name));
      setDialog(undefined);
    } catch (cause) {
      if (sameScope(scopeKey)) setDialogError(cause instanceof Error ? cause.message : "Failed to delete webhook. Try again.");
    } finally {
      if (sameScope(scopeKey)) setSaving(false);
    }
  };

  createEffect(() => {
    if (!dialog() && !menuFor()) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (dialog()) closeDialog();
      else setMenuFor(undefined);
    };
    const onClick = (event: MouseEvent) => {
      if (!(event.target as Element | null)?.closest?.(".wh-more-wrap")) setMenuFor(undefined);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("click", onClick);
    onCleanup(() => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onClick);
    });
  });

  const ready = () => target().state === "ready" && !webhooks.loading && !loadError();
  const isEmpty = () => ready() && webhooks()?.length === 0;
  const hasRows = () => !webhooks.loading && (webhooks()?.length ?? 0) > 0;

  const modeHint = () =>
    formMode() === "owner"
      ? "Uses your personal connections first, then the team's. Only you can change it."
      : "Uses the team's connections. Only agent managers can change it.";

  // A component, not one shared element: the header and the empty box each need their own button node.
  const AddButton = () => (
    <button type="button" class="wh-btn wh-btn-primary" onClick={() => openForm()}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
      Add webhook
    </button>
  );

  return (
    <>
      <main class="webhooks-config">
        <style>{SCHEDULES_STYLES}</style>
        <style>{STYLES}</style>
        <A
          class="webhooks-back"
          href={`/agents/${encodeURIComponent(params.agentId)}/edit`}
        >
          Back to agent
        </A>
        <div class="wh-head">
          <div>
            <h1>Webhooks</h1>
            <p class="webhooks-description">
              A webhook gives a service a private URL. Each call to it starts a run of {agentName()} with the prompt you set.
            </p>
          </div>
          <Show when={ready() && !isEmpty() && canCreate()}><AddButton /></Show>
        </div>
        <Show when={error()}>
          {(message) => (
            <p class="webhooks-error" role="alert">
              {message()}
            </p>
          )}
        </Show>
        <Show when={multi() && !requester().user}>
          <p class="webhooks-note">
            Mine requires an authenticated user in multi-user mode.
          </p>
        </Show>
        <Show when={multi() && requester().user && teamPermission.state === "ready" && teamPermission() === undefined}>
          <p class="webhooks-note">
            Unable to check Team permissions. <button type="button" class="webhooks-retry" onClick={() => void refetchTeamPermission()}>Retry</button>
          </p>
        </Show>
        <Show when={target().state === "missing"}>
          <div class="webhooks-error" role="alert">
            This agent is unavailable. Check that its gateway is online.{" "}
            <button type="button" class="webhooks-retry" onClick={retry}>Retry</button>
          </div>
        </Show>
        <Show when={target().state === "loading" || webhooks.loading}>
          <p class="webhooks-note" role="status">
            Loading webhooks…
          </p>
        </Show>
        <Show when={loadError()}>
          {(message) => (
            <div class="webhooks-error" role="alert">
              {message()}{" "}
              <button
                type="button"
                class="webhooks-retry"
                onClick={() => void refetch()}
              >
                Retry
              </button>
            </div>
          )}
        </Show>
        <Show when={isEmpty()}>
          <div class="wh-empty">
            <h2>No webhooks yet</h2>
            <p>
              Add one to let a service like GitHub, Notion or Stripe start {agentName()} when something happens.
              You can also ask {agentName()} to set one up in chat; you'll approve it here.
            </p>
            <Show when={canCreate()}><AddButton /></Show>
          </div>
        </Show>
        <Show when={hasRows()}>
          <ul class="schedule-list">
            <For each={webhooks()}>
              {(webhook) => {
                const readOnly = () => isReadOnly(webhook);
                const enabled = () =>
                  (Object.hasOwn(pending(), webhook.name) ? pending()[webhook.name] : webhook.enabled);
                const awaiting = () => webhook.pendingApproval === true && !enabled();
                const ownerLine = () =>
                  multi() && webhook.credentialMode === "owner"
                    ? webhook.ownerUserId
                      ? `Owned by ${webhook.ownerUserId === requester().user?.id ? "you" : webhook.ownerDisplayName || "another user"}`
                      : "Owner missing"
                    : undefined;
                return (
                  <li
                    class="schedule"
                    data-paused={enabled() ? undefined : ""}
                    data-pending={awaiting() ? "" : undefined}
                    data-read-only={readOnly() ? "" : undefined}
                    data-new={flash() === webhook.name ? "" : undefined}
                    aria-busy={busy().includes(webhook.name)}
                  >
                    <span class="schedule-mark" aria-hidden="true">
                      <Icon path={HOOK_PATH} />
                    </span>
                    <div class="schedule-main">
                      <div class="schedule-title">
                        <Show when={!readOnly()} fallback={<strong>{webhook.name}</strong>}>
                          <button type="button" class="wh-name" title={`Edit ${webhook.name}`} onClick={() => openForm(webhook)}>
                            <strong>{webhook.name}</strong>
                          </button>
                        </Show>
                        <Show
                          when={awaiting()}
                          fallback={
                            <Show when={!enabled()}>
                              <span class="schedule-paused">Disabled</span>
                            </Show>
                          }
                        >
                          <span class="wh-pending">Waiting for approval</span>
                        </Show>
                      </div>
                      <Show when={!readOnly() && webhook.url}>
                        {(url) => <WebhookUrl name={webhook.name} url={url()} />}
                      </Show>
                      <Show
                        when={awaiting() && !readOnly()}
                        fallback={
                          <Show when={ownerLine()}>
                            {(line) => <p class="schedule-prompt">{line()}</p>}
                          </Show>
                        }
                      >
                        <p class="wh-pending-note">
                          {agentName()} created this in chat. It does nothing until you turn it on.{" "}
                          <button type="button" onClick={() => openForm(webhook)}>Review</button>
                        </p>
                      </Show>
                    </div>
                    <Show when={multi()}>
                      <div class="schedule-mode">
                        <span class="schedule-mode-label">Runs with</span>
                        <div
                          class="schedule-mode-switch"
                          role="radiogroup"
                          aria-label={`Credentials for ${webhook.name}`}
                        >
                          <For each={MODES}>
                            {(option) => (
                              <button
                                type="button"
                                role="radio"
                                aria-checked={
                                  webhook.credentialMode === option.mode
                                }
                                title={readOnly() ? readOnlyTitle(webhook) : option.title}
                                disabled={
                                  busy().includes(webhook.name) ||
                                  readOnly() ||
                                  (option.mode === "owner" ? !requester().user : !canManageTeam())
                                }
                                onClick={() =>
                                  void changeMode(webhook, option.mode)
                                }
                              >
                                <ScopeIcon
                                  scope={
                                    option.mode === "owner" ? "personal" : "team"
                                  }
                                  class="schedule-mode-icon"
                                />
                                {option.label}
                              </button>
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>
                    <div class="schedule-toggle">
                      <span class="schedule-mode-label" aria-hidden="true">
                        {enabled() ? "On" : "Off"}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        class="schedule-switch"
                        aria-checked={enabled()}
                        aria-label={`Enable ${webhook.name} webhook`}
                        title={
                          readOnly()
                            ? readOnlyTitle(webhook)
                            : enabled()
                              ? "Disable this webhook"
                              : "Enable this webhook"
                        }
                        disabled={readOnly() || busy().includes(webhook.name)}
                        aria-busy={Object.hasOwn(pending(), webhook.name)}
                        onClick={() => void toggleEnabled(webhook, !enabled())}
                      >
                        <span class="schedule-switch-thumb" aria-hidden="true">
                          <Show when={readOnly()}>{LOCK}</Show>
                        </span>
                      </button>
                    </div>
                    <Show when={!readOnly()}>
                    <div class="wh-more-wrap">
                      <button
                        type="button"
                        class="wh-more"
                        aria-label={`More actions for ${webhook.name}`}
                        aria-haspopup="menu"
                        aria-expanded={menuFor() === webhook.name}
                        onClick={() => setMenuFor((current) => (current === webhook.name ? undefined : webhook.name))}
                      >
                        <svg viewBox="0 0 20 20" aria-hidden="true">
                          <circle cx="4.5" cy="10" r="1.6" /><circle cx="10" cy="10" r="1.6" /><circle cx="15.5" cy="10" r="1.6" />
                        </svg>
                      </button>
                      <Show when={menuFor() === webhook.name}>
                        <ul class="wh-menu" role="menu">
                          <li>
                            <button type="button" role="menuitem" onClick={() => openForm(webhook)}>
                              <Icon path="M12.5 4.5l3 3L7 16H4v-3zM11 6l3 3" />
                              Edit…
                            </button>
                          </li>
                          <li>
                            <button type="button" role="menuitem" onClick={() => openConfirm("regenerate", webhook)}>
                              <Icon path="M15.5 8A6 6 0 0 0 4.7 6.5M4.5 12a6 6 0 0 0 10.8 1.5M15.5 3.5V8H11M4.5 16.5V12H9" />
                              Regenerate URL…
                            </button>
                          </li>
                          <li role="separator"><hr /></li>
                          <li>
                            <button type="button" role="menuitem" class="wh-danger" onClick={() => openConfirm("delete", webhook)}>
                              <Icon path="M4 6h12M8 6V4.5h4V6M6 6l.7 9.5h6.6L14 6M8.75 9v4M11.25 9v4" />
                              Delete…
                            </button>
                          </li>
                        </ul>
                      </Show>
                    </div>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
        <Show when={dialog()}>
          {(open) => (
            <div
              class="schedule-dialog-backdrop"
              onKeyDown={trapTab}
              onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog(); }}
            >
              <Show when={open().kind === "form"}>
                <div class="schedule-dialog wh-dialog" role="dialog" aria-modal="true" aria-labelledby="wh-title">
                  <h3 id="wh-title">{editing() ? `Edit “${editing()!.name}”` : "Add webhook"}</h3>
                  <p class="wh-sub">
                    {editing()
                      ? "Changes apply to the next call. The URL stays the same."
                      : "You'll get its URL as soon as it's saved."}
                  </p>
                  <Show when={editing()?.pendingApproval && !editing()?.enabled}>
                    <div class="wh-banner">
                      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3l8 14H2z" /><path d="M10 8.5v3.5M10 14.6v.1" /></svg>
                      <div><b>Waiting for approval.</b> {agentName()} created this in chat. Check the prompt, then turn it on from the list.</div>
                    </div>
                  </Show>
                  <div class="wh-field">
                    <label for="wh-name">Name</label>
                    <input
                      class="wh-input"
                      id="wh-name"
                      value={formName()}
                      readonly={!!editing()}
                      placeholder={editing() ? undefined : "github-push"}
                      aria-invalid={fieldErrors().name ? "true" : undefined}
                      aria-describedby="wh-name-note"
                      spellcheck={false}
                      autocomplete="off"
                      ref={(el) => { if (!editing()) focusOnOpen(el); }}
                      onInput={(event) => setFormName(event.currentTarget.value)}
                    />
                    <Show
                      when={fieldErrors().name}
                      fallback={
                        <p class="wh-hint" id="wh-name-note">
                          <Show
                            when={editing()}
                            fallback={
                              <>
                                Letters, digits, - and _. It becomes part of the URL:{" "}
                                <span class="wh-preview">…/hooks/{rawId()}/<b>{formName() || "name"}</b>/…</span>
                              </>
                            }
                          >
                            A webhook can’t be renamed.
                          </Show>
                        </p>
                      }
                    >
                      {(message) => <p class="wh-err" id="wh-name-note" role="alert">{message()}</p>}
                    </Show>
                  </div>
                  <div class="wh-field">
                    <label for="wh-prompt">Prompt</label>
                    <textarea
                      class="wh-textarea"
                      id="wh-prompt"
                      ref={(el) => { if (editing()) focusOnOpen(el); }}
                      placeholder={`What should ${agentName()} do with each call? Use $WEBHOOK_PAYLOAD for the request body.`}
                      aria-invalid={fieldErrors().prompt ? "true" : undefined}
                      aria-describedby="wh-prompt-note"
                      value={formPrompt()}
                      onInput={(event) => setFormPrompt(event.currentTarget.value)}
                    />
                    <Show
                      when={fieldErrors().prompt}
                      fallback={
                        <p class="wh-hint" id="wh-prompt-note">
                          <code>$WEBHOOK_PAYLOAD</code> inserts the request body. You can also give a path to a <code>.md</code> or{" "}
                          <code>.txt</code> file in {agentName()}'s workspace.
                        </p>
                      }
                    >
                      {(message) => <p class="wh-err" id="wh-prompt-note" role="alert">{message()}</p>}
                    </Show>
                  </div>
                  <Show when={multi()}>
                    <div class="wh-field">
                      <span class="wh-label" id="wh-mode-label">Runs with</span>
                      <div class="schedule-mode-switch" role="radiogroup" aria-labelledby="wh-mode-label" style={{ "align-self": "flex-start" }}>
                        <For each={MODES}>
                          {(option) => (
                            <button
                              type="button"
                              role="radio"
                              aria-checked={formMode() === option.mode}
                              disabled={option.mode === "owner" ? !requester().user : !canManageTeam()}
                              onClick={() => setFormMode(option.mode)}
                            >
                              <ScopeIcon scope={option.mode === "owner" ? "personal" : "team"} class="schedule-mode-icon" />
                              {option.label}
                            </button>
                          )}
                        </For>
                      </div>
                      <Show
                        when={fieldErrors().credentialMode}
                        fallback={<p class="wh-hint">{modeHint()}</p>}
                      >
                        {(message) => <p class="wh-err" role="alert">{message()}</p>}
                      </Show>
                    </div>
                  </Show>
                  <Show when={langfuseEnabled()}>
                    <label class="wh-check">
                      <input type="checkbox" checked={formTrace()} onChange={(event) => setFormTrace(event.currentTarget.checked)} />
                      <span>Trace runs in Langfuse<small>Record each run for debugging.</small></span>
                    </label>
                  </Show>
                  <div class="wh-adv">
                    <button
                      type="button"
                      class="wh-adv-toggle"
                      aria-expanded={advancedOpen()}
                      onClick={() => setAdvancedOpen((current) => !current)}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5" /></svg>
                      Advanced{" "}
                      <small>
                        {(hasSecret() && secretAction() !== "remove") || secretText()
                          ? "Signing secret set"
                          : "Signing secret, setup check, size limit"}
                      </small>
                    </button>
                    <Show when={advancedOpen()}>
                      <div class="wh-adv-body">
                        <div class="wh-field">
                          <div class="wh-label-row">
                            <label for="wh-secret">Signing secret</label>
                            <span class="wh-opt">Optional</span>
                          </div>
                          <Show
                            when={hasSecret() && secretAction() === "keep"}
                            fallback={
                              <Show
                                when={secretAction() !== "remove"}
                                fallback={
                                  <div class="wh-secret-set">
                                    <span class="wh-dots">Will be removed when you save.</span>
                                    <button type="button" class="wh-btn" onClick={() => setSecretAction("keep")}>Keep it</button>
                                  </div>
                                }
                              >
                                <div class="wh-pw">
                                  <input
                                    class="wh-input"
                                    id="wh-secret"
                                    type={secretShown() ? "text" : "password"}
                                    placeholder="Paste the secret from the sending service"
                                    autocomplete="off"
                                    aria-invalid={fieldErrors().signingSecret ? "true" : undefined}
                                    value={secretText()}
                                    onInput={(event) => setSecretText(event.currentTarget.value)}
                                  />
                                  <button
                                    type="button"
                                    aria-label={secretShown() ? "Hide secret" : "Show secret"}
                                    aria-pressed={secretShown()}
                                    onClick={() => setSecretShown((current) => !current)}
                                  >
                                    <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10z" /><circle cx="10" cy="10" r="2.5" /></svg>
                                  </button>
                                </div>
                              </Show>
                            }
                          >
                            <div class="wh-secret-set">
                              <span class="wh-dots">
                                <span class="wh-ok">
                                  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg>
                                  Set
                                </span>
                              </span>
                              <button type="button" class="wh-btn" onClick={() => setSecretAction("replace")}>Replace</button>
                              <button type="button" class="wh-btn wh-btn-ghost" onClick={() => setSecretAction("remove")}>Remove</button>
                            </div>
                          </Show>
                          <Show
                            when={fieldErrors().signingSecret}
                            fallback={
                              <p class="wh-hint">
                                {hasSecret()
                                  ? "The secret can't be shown again. Replace it to change it."
                                  : "Requires a valid GitHub, Notion or Zendesk signature. Stored on the gateway; it can't be shown again."}
                              </p>
                            }
                          >
                            {(message) => <p class="wh-err" role="alert">{message()}</p>}
                          </Show>
                        </div>
                        <div class="wh-field">
                          <div class="wh-label-row">
                            <span class="wh-label">Setup check</span>
                            <span class="wh-opt">Optional</span>
                          </div>
                          <div class="wh-row2">
                            <select
                              class="wh-select"
                              aria-label="Where the check field is"
                              value={checkLocation()}
                              onChange={(event) => setCheckLocation(event.currentTarget.value as "none" | "header" | "payload")}
                            >
                              <option value="none" selected={checkLocation() === "none"}>None</option>
                              <option value="header" selected={checkLocation() === "header"}>Header</option>
                              <option value="payload" selected={checkLocation() === "payload"}>Payload</option>
                            </select>
                            <input
                              class="wh-input"
                              aria-label="Field name"
                              placeholder="Field name, e.g. verification_token"
                              value={checkField()}
                              disabled={checkLocation() === "none"}
                              aria-invalid={fieldErrors().verification ? "true" : undefined}
                              onInput={(event) => setCheckField(event.currentTarget.value)}
                            />
                          </div>
                          <Show
                            when={fieldErrors().verification}
                            fallback={
                              <p class="wh-hint">
                                Some services (Notion, Zendesk) send a setup request first. A request with this field gets the setup answer and doesn't start a run.
                              </p>
                            }
                          >
                            {(message) => <p class="wh-err" role="alert">{message()}</p>}
                          </Show>
                        </div>
                        <div class="wh-field" style={{ "margin-bottom": "6px" }}>
                          <label for="wh-size">Max payload size</label>
                          <div class="wh-suffix" style={{ "max-width": "180px" }}>
                            <input
                              class="wh-input"
                              id="wh-size"
                              type="number"
                              min="1"
                              step="any"
                              value={sizeKb()}
                              aria-invalid={fieldErrors().maxPayloadSize ? "true" : undefined}
                              onInput={(event) => setSizeKb(event.currentTarget.value)}
                            />
                            <span>KB</span>
                          </div>
                          <Show
                            when={fieldErrors().maxPayloadSize}
                            fallback={<p class="wh-hint">Larger requests are refused. Default 1024 KB.</p>}
                          >
                            {(message) => <p class="wh-err" role="alert">{message()}</p>}
                          </Show>
                        </div>
                      </div>
                    </Show>
                  </div>
                  <Show when={dialogError()}>
                    {(message) => <p class="wh-err" role="alert">{message()}</p>}
                  </Show>
                  <div class="wh-dialog-actions">
                    <button type="button" class="wh-btn" disabled={saving()} onClick={closeDialog}>Cancel</button>
                    <button type="button" class="wh-btn wh-btn-primary" disabled={saving()} onClick={() => void submitForm()}>
                      {editing() ? "Save" : "Add webhook"}
                    </button>
                  </div>
                </div>
              </Show>
              <Show when={open().kind === "created" ? (open() as Extract<Dialog, { kind: "created" }>) : undefined}>
                {(done) => (
                  <div class="schedule-dialog wh-dialog" role="dialog" aria-modal="true" aria-labelledby="wh-title">
                    <span class="wh-done-icon">
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg>
                    </span>
                    <h3 id="wh-title">{done().regenerated ? `New URL for “${done().webhook.name}”` : `“${done().webhook.name}” is on`}</h3>
                    <p class="wh-sub">
                      {done().regenerated
                        ? "The old URL no longer works. Paste this one into the sending service."
                        : "Paste this URL into the sending service. It's private: anyone with it can start a run."}
                    </p>
                    <Show when={!isReadOnly(done().webhook) && done().webhook.url}>
                      {(url) => <BigUrl name={done().webhook.name} url={url()} />}
                    </Show>
                    <Show when={!done().regenerated}>
                      <p class="wh-hint">You can copy it again from the list at any time.</p>
                    </Show>
                    <div class="wh-dialog-actions">
                      <button type="button" class="wh-btn" ref={focusOnOpen} onClick={closeDialog}>Done</button>
                    </div>
                  </div>
                )}
              </Show>
              <Show when={open().kind === "regenerate" ? (open() as Extract<Dialog, { kind: "regenerate" }>) : undefined}>
                {(confirm) => (
                  <div class="schedule-dialog" role="alertdialog" aria-modal="true" aria-labelledby="wh-c-title" aria-describedby="wh-c-desc">
                    <h3 id="wh-c-title">Regenerate the URL of “{confirm().webhook.name}”?</h3>
                    <p id="wh-c-desc">
                      The current URL stops working right away. You'll need to paste the new one into the sending service. Use this if the URL was shared by mistake.
                    </p>
                    <Show when={dialogError()}>{(message) => <p class="schedules-error" role="alert">{message()}</p>}</Show>
                    <div class="schedule-dialog-actions">
                      <button type="button" class="schedule-dialog-cancel" ref={focusOnOpen} disabled={saving()} onClick={closeDialog}>Cancel</button>
                      <button type="button" class="wh-btn wh-btn-primary" disabled={saving()} onClick={() => void regenerate(confirm().webhook)}>
                        {saving() ? "Regenerating…" : "Regenerate URL"}
                      </button>
                    </div>
                  </div>
                )}
              </Show>
              <Show when={open().kind === "delete" ? (open() as Extract<Dialog, { kind: "delete" }>) : undefined}>
                {(confirm) => (
                  <div class="schedule-dialog" role="alertdialog" aria-modal="true" aria-labelledby="wh-c-title" aria-describedby="wh-c-desc">
                    <h3 id="wh-c-title">Delete “{confirm().webhook.name}”?</h3>
                    <p id="wh-c-desc">
                      Calls to its URL will fail, and {agentName()} stops getting these events.
                      {multi() && confirm().webhook.credentialMode === "team" ? " It's a Team webhook, so this removes it for everyone." : ""}
                      {" "}This can't be undone. To stop it for a while, switch it off instead.
                    </p>
                    <Show when={dialogError()}>{(message) => <p class="schedules-error" role="alert">{message()}</p>}</Show>
                    <div class="schedule-dialog-actions">
                      <button type="button" class="schedule-dialog-cancel" ref={focusOnOpen} disabled={saving()} onClick={closeDialog}>Cancel</button>
                      <button type="button" class="schedule-dialog-danger" disabled={saving()} onClick={() => void remove(confirm().webhook)}>
                        {saving() ? "Deleting…" : "Delete webhook"}
                      </button>
                    </div>
                  </div>
                )}
              </Show>
            </div>
          )}
        </Show>
      </main>
    </>
  );
}


const STYLES = `
.webhooks-config { max-width: 860px; margin: 0 auto; padding: 32px 24px; }
.webhooks-back { color: var(--text-secondary); font-size: 13px; text-decoration: none; }
.webhooks-back:hover { color: var(--text-primary); text-decoration: underline; }
.webhooks-config h1 { margin: 24px 0 8px; color: var(--text-primary); font-size: 22px; font-weight: 650; letter-spacing: -0.01em; }
.webhooks-description { max-width: 70ch; margin: 0 0 24px; color: var(--text-secondary); font-size: 13px; line-height: 1.5; }
.webhooks-error { margin: 0 0 16px; color: var(--tone-error); font-size: 13px; }
.webhooks-retry { margin-left: 8px; padding: 8px 12px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-surface); color: var(--text-primary); font: inherit; cursor: pointer; }
.webhooks-retry:hover { background: var(--bg-inset); }
.webhooks-retry:focus-visible, .webhooks-back:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.webhooks-note { margin: 0 0 16px; color: var(--text-secondary); font-size: 13px; line-height: 1.5; }
.webhook-url { display: flex; align-items: center; gap: 6px; min-width: 0; }
.webhook-url input { flex: 1; min-width: 0; padding: 3px 8px; border: 1px solid var(--border-subtle, var(--border-default)); border-radius: 6px; background: var(--bg-inset); color: var(--text-secondary); font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; text-overflow: ellipsis; }
.webhook-url button { flex: 0 0 auto; min-width: 56px; padding: 3px 10px; border: 1px solid var(--border-default); border-radius: 6px; background: var(--bg-surface); color: var(--text-primary); font: inherit; font-size: 12px; cursor: pointer; }
.webhook-url button:hover { background: var(--bg-inset); }
.webhook-url button:focus-visible, .webhook-url input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.schedule[data-paused] .webhook-url { opacity: .6; }
@media (max-width: 768px) {
  .webhooks-config { padding: 72px 16px 24px; }
}
.wh-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin: 24px 0 20px; }
.wh-head h1 { margin: 0 0 6px !important; }
.wh-head .webhooks-description { margin: 0; }
.wh-btn {
  display: inline-flex; align-items: center; gap: 6px; min-height: 34px; padding: 7px 14px; border-radius: 8px;
  font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap;
  border: 1px solid var(--border-default); background: var(--bg-surface); color: var(--text-primary);
  transition: background-color .15s ease, filter .15s ease;
}
.wh-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--text-primary) 5%, var(--bg-surface)); }
.wh-btn:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: 2px; }
.wh-btn:disabled { opacity: .55; cursor: not-allowed; }
.wh-btn svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; }
.wh-btn-primary { border-color: transparent; background: var(--accent); color: #fff; }
.wh-btn-primary:hover:not(:disabled) { background: var(--accent); filter: brightness(.93); }
.wh-btn-danger { border-color: transparent; background: var(--tone-error, #dc2626); color: #fff; }
.wh-btn-danger:hover:not(:disabled) { background: var(--tone-error, #dc2626); filter: brightness(.93); }
.wh-btn-ghost { border-color: transparent; background: transparent; color: var(--text-secondary); padding-inline: 8px; }
.wh-btn-ghost:hover:not(:disabled) { color: var(--text-primary); }

/* Empty state: dashed box, as Dashboards */
.wh-empty {
  display: flex; flex-direction: column; align-items: flex-start; gap: 10px; padding: 28px;
  border: 1px dashed var(--border-default); border-radius: 14px;
}
.wh-empty h2 { margin: 0; font-size: 15px; font-weight: 650; color: var(--text-primary); }
.wh-empty p { margin: 0; max-width: 60ch; color: var(--text-secondary); font-size: 13px; line-height: 1.55; }
.wh-empty .wh-btn { margin-top: 6px; }

/* Row: name is a button that opens Edit; ⋯ menu for Replace URL and Delete */
.wh-name { padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; min-width: 0; text-align: left; }
.wh-name strong { display: block; }
.wh-name:hover strong { text-decoration: underline; }
.wh-name:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: 2px; border-radius: 4px; }
.wh-pending {
  flex: 0 0 auto; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600;
  color: var(--wh-amber); background: color-mix(in srgb, var(--wh-amber) 13%, transparent);
}
.webhooks-config { --wh-amber: #f0b44c; }
[data-theme="light"] .webhooks-config { --wh-amber: #a14a06; }
.schedule[data-pending] .schedule-mark { color: var(--wh-amber); background: color-mix(in srgb, var(--wh-amber) 12%, transparent); }
.wh-pending-note { margin: 2px 0 0; font-size: 12px; color: var(--text-secondary); }
.wh-pending-note button { padding: 0; border: 0; background: none; font: inherit; color: var(--accent); font-weight: 600; cursor: pointer; }
.wh-pending-note button:hover { text-decoration: underline; }
.schedule[data-new] { animation: wh-new 1.6s ease-out; }
@keyframes wh-new { from { background: color-mix(in srgb, var(--accent) 9%, transparent); } }
@media (prefers-reduced-motion: reduce) { .schedule[data-new] { animation: none; } }

.wh-more-wrap { position: relative; flex: 0 0 auto; margin-left: -4px; }
.wh-more {
  display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 8px;
  background: transparent; color: var(--text-secondary); cursor: pointer;
}
.wh-more:hover, .wh-more[aria-expanded="true"] { color: var(--text-primary); background: color-mix(in srgb, var(--text-primary) 6%, transparent); }
.wh-more:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: 1px; }
.wh-more svg { width: 18px; height: 18px; fill: currentColor; }
.webhooks-config .schedule-list:has(.wh-menu) { overflow: visible; }
.wh-menu {
  position: absolute; right: 0; top: calc(100% + 4px); z-index: 20; min-width: 190px; padding: 4px; margin: 0; list-style: none;
  border: 1px solid var(--border-default); border-radius: 10px; background: var(--bg-surface);
  box-shadow: 0 12px 32px color-mix(in srgb, #000 18%, transparent);
}
.wh-menu button {
  display: flex; align-items: center; gap: 9px; width: 100%; min-height: 34px; padding: 6px 10px; border: 0; border-radius: 7px;
  background: transparent; color: var(--text-primary); font: inherit; font-size: 13px; text-align: left; cursor: pointer;
}
.wh-menu button:hover, .wh-menu button:focus-visible { background: color-mix(in srgb, var(--text-primary) 6%, transparent); outline: none; }
.wh-menu svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; color: var(--text-secondary); }
.wh-menu .wh-danger, .wh-menu .wh-danger svg { color: var(--tone-error, #dc2626); }
.wh-menu hr { margin: 4px 6px; border: 0; border-top: 1px solid var(--border-subtle, var(--border-default)); }

/* Form dialog */
.wh-dialog { width: min(560px, 100%); max-height: calc(100vh - 40px); overflow: auto; padding: 22px 24px 18px; }
.wh-dialog h3 { font-size: 17px !important; }
.wh-dialog .wh-sub { margin: -2px 0 18px !important; }
.wh-field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 16px; }
.wh-field > label, .wh-label { color: var(--text-primary); font-size: 13px; font-weight: 600; }
.wh-label-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.wh-opt { color: var(--text-tertiary, var(--text-secondary)); font-weight: 400; }
.wh-input, .wh-textarea, .wh-select {
  width: 100%; padding: 8px 10px; border: 1px solid var(--border-default); border-radius: 8px;
  background: var(--bg-surface); color: var(--text-primary); font: inherit; font-size: 14px; line-height: 1.45;
}
.wh-textarea { min-height: 112px; resize: vertical; font-size: 13.5px; }
.wh-input:focus, .wh-textarea:focus, .wh-select:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent); }
.wh-input[readonly] { background: var(--bg-inset); color: var(--text-secondary); }
.wh-input[aria-invalid="true"] { border-color: var(--tone-error, #dc2626); }
.wh-hint { margin: 0; color: var(--text-secondary); font-size: 12px; line-height: 1.5; }
.wh-hint code, .wh-dialog code { padding: 0 4px; border-radius: 4px; background: var(--bg-inset); font-size: 11.5px; }
.wh-err { margin: 0; color: var(--tone-error, #dc2626); font-size: 12px; }
.wh-preview { color: var(--text-tertiary, var(--text-secondary)); font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
.wh-preview b { color: var(--text-primary); font-weight: 600; }
.wh-check { display: flex; align-items: flex-start; gap: 10px; margin-bottom: 16px; cursor: pointer; }
.wh-check input { width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--accent); }
.wh-check span { display: flex; flex-direction: column; gap: 2px; font-size: 13px; font-weight: 600; color: var(--text-primary); }
.wh-check small { font-size: 12px; font-weight: 400; color: var(--text-secondary); }
.wh-row2 { display: grid; grid-template-columns: 140px 1fr; gap: 8px; }
.wh-suffix { position: relative; }
.wh-suffix .wh-input { padding-right: 38px; }
.wh-suffix span { position: absolute; right: 10px; top: 50%; transform: translateY(-50%); color: var(--text-secondary); font-size: 13px; pointer-events: none; }

.wh-adv { margin: 4px 0 8px; border-top: 1px solid var(--border-subtle, var(--border-default)); }
.wh-adv-toggle {
  display: flex; align-items: center; gap: 8px; width: 100%; min-height: 44px; padding: 10px 0; border: 0; background: none;
  font: inherit; font-size: 13px; font-weight: 600; color: var(--text-primary); cursor: pointer; text-align: left;
}
.wh-adv-toggle small { font-weight: 400; color: var(--text-secondary); }
.wh-adv-toggle svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; color: var(--text-secondary); transition: transform .15s ease; }
.wh-adv-toggle[aria-expanded="true"] svg { transform: rotate(90deg); }
.wh-adv-toggle:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: 2px; border-radius: 6px; }
.wh-adv-body { padding: 2px 0 4px; }

.wh-secret-set { display: flex; align-items: center; gap: 10px; min-height: 38px; padding: 6px 6px 6px 12px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-inset); }
.wh-secret-set .wh-dots { flex: 1; color: var(--text-secondary); font-size: 13px; letter-spacing: .12em; }
.wh-secret-set .wh-ok { display: inline-flex; align-items: center; gap: 5px; color: var(--text-primary); font-size: 12.5px; font-weight: 600; letter-spacing: 0; }
.wh-secret-set .wh-ok svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.wh-secret-set .wh-btn { min-height: 28px; padding: 3px 10px; font-size: 12px; }
.wh-pw { position: relative; }
.wh-pw .wh-input { padding-right: 40px; }
.wh-pw button { position: absolute; right: 4px; top: 50%; transform: translateY(-50%); display: grid; place-items: center; width: 32px; height: 32px; border: 0; border-radius: 6px; background: none; color: var(--text-secondary); cursor: pointer; }
.wh-pw svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }

.wh-banner { display: flex; gap: 10px; margin: 0 0 16px; padding: 10px 12px; border-radius: 10px; font-size: 13px; line-height: 1.5; color: var(--text-primary); background: color-mix(in srgb, var(--wh-amber) 10%, transparent); }
.wh-banner svg { flex: 0 0 auto; width: 16px; height: 16px; margin-top: 2px; fill: none; stroke: var(--wh-amber); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }

.wh-dialog-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--border-subtle, var(--border-default)); }

/* Created / new URL step */
.wh-done-icon { display: grid; place-items: center; width: 36px; height: 36px; margin-bottom: 12px; border-radius: 50%; color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); }
.wh-done-icon svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
.wh-big-url { display: flex; gap: 8px; margin: 4px 0 10px; }
.wh-big-url input { flex: 1; min-width: 0; padding: 9px 10px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-inset); color: var(--text-primary); font: 12.5px ui-monospace, SFMono-Regular, Menlo, monospace; }
.wh-big-url .wh-btn { min-width: 84px; justify-content: center; }
.wh-steps { margin: 6px 0 0; padding-left: 18px; color: var(--text-secondary); font-size: 13px; line-height: 1.6; }


@media (max-width: 640px) {
  .wh-head { flex-direction: column; align-items: stretch; }
  .wh-head .wh-btn { align-self: flex-start; }
  .wh-dialog { padding: 18px 16px 14px; }
  .wh-row2 { grid-template-columns: 1fr; }
  .wh-more-wrap { margin-left: 0; }
  .schedule-dialog-backdrop { padding: 10px; }
  .wh-input, .wh-textarea, .wh-select { font-size: 16px; }
  .wh-input, .wh-select, .wh-check { min-height: 44px; }
}
.schedule-dialog .wh-hint, .schedule-dialog .wh-err { margin: 0; }
.wh-dialog .wh-label-row label, .wh-dialog .wh-label-row .wh-label, .wh-dialog .wh-field > label { font-size: 13px; font-weight: 600; color: var(--text-primary); }
.wh-dialog .wh-opt { font-size: 12px; font-weight: 400; color: var(--text-tertiary, var(--text-secondary)); }
.wh-preview { white-space: nowrap; }
.schedule-dialog .wh-err { color: var(--tone-error, #dc2626); } .wh-textarea[aria-invalid="true"] { border-color: var(--tone-error, #dc2626); }
@media (max-width: 640px) {
  .schedule .wh-more, .wh-pw button, .webhook-url button, .wh-btn, .wh-menu button { min-height: 44px; }
  .schedule .wh-more { width: 44px; height: 44px; }
  .schedule-switch::after { content: ""; position: absolute; inset: -11px -4px; }
  .wh-pw button { width: 44px; height: 44px; }
  .webhook-url button { min-width: 64px; }
  .wh-big-url { flex-wrap: wrap; }
  .wh-secret-set .wh-btn { min-height: 44px; }
  .webhooks-config .schedule-dialog-actions button, .webhooks-config .schedule-mode-switch button { min-height: 44px; }
  .webhooks-config .wh-name, .webhooks-config .wh-pending-note button { position: relative; z-index: 1; }
  .webhooks-config .wh-name::after, .webhooks-config .wh-pending-note button::after { content: ""; position: absolute; left: 50%; top: 50%; width: max(100%, 44px); height: 44px; transform: translate(-50%, -50%); }
}

`;
