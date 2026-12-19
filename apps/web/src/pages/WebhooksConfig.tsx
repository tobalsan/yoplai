import { Portal } from "solid-js/web";
import { createComputed, createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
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
import { fetchThreads, type DurableThread } from "../api/durable";
import { fetchAgents } from "../api/agents";
import { Select } from "../components/ui/Select";
import { CopyButton } from "../components/CopyButton";
import { Switch } from "../components/ui/Switch";
import { Icon as UiIcon } from "../components/ui/Icon";
import { ScopeIcon } from "../components/CredentialScopeTabs";
import { MODES, SCHEDULES_STYLES } from "./SchedulesPanel";
import { useAgentTarget } from "../lib/agent-target";
import { isSingleUser, useRequester } from "../lib/requester";
import { fetchAgentExtensions } from "../api/extensions";
import { gatewayKey, rawAgentId } from "../api/gateway";

function WebhookUrl(props: { name: string; url: string }) {
  return (
    <div class="webhook-url">
      <span>POST</span>
      <input
        type="text"
        readonly
        value={props.url}
        aria-label={`Webhook URL for ${props.name}`}
        onFocus={(event) => event.currentTarget.select()}
      />
      <CopyButton label={`Copy URL for ${props.name}`} copy={async () => {
        await navigator.clipboard.writeText(props.url);
        return true;
      }} />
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
const CHECK_LOCATIONS = [
  { value: "none", label: "None" },
  { value: "header", label: "Header" },
  { value: "payload", label: "Payload" },
];
const OWNER_ONLY_TITLE = "Only the owner can change this webhook";
const TEAM_ONLY_TITLE = "Only agent managers can change team webhooks";

function formatWebhookTime(at: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return at;
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const day = date.toDateString();
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (day === now.toDateString() || day === yesterday.toDateString()) {
    const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
    return `${relative.format(day === now.toDateString() ? 0 : -1, "day")} ${time}`;
  }
  const shortDate = new Intl.DateTimeFormat(undefined, {
    weekday: "short", day: "numeric", month: "short",
    ...(date.getFullYear() !== now.getFullYear() && { year: "numeric" }),
  }).format(date);
  return `${shortDate}, ${time}`;
}

function askedByLocation(
  askedBy: NonNullable<WebhookCredentials["askedBy"]>,
  userId: string | undefined,
  threads: DurableThread[],
): string {
  const { conversation, userDisplayName, source } = askedBy;
  if (conversation === "main") return ", in Main";
  if (conversation?.startsWith("thread:")) {
    const id = conversation.slice("thread:".length);
    return `, in ${threads.find((thread) => thread.id === id)?.title || "a thread"}`;
  }
  if (conversation?.startsWith("room:")) return ", in a room";
  if (userDisplayName && askedBy.userId !== userId) return `, for ${userDisplayName}`;
  if (source && source !== "web") {
    const label = source === "irc" ? "IRC" : source.charAt(0).toUpperCase() + source.slice(1);
    return `, in ${label}`;
  }
  return "";
}

const CALL_STATUS = {
  running: "Running", done: "Done", failed: "Failed",
  stopped: "Stopped", skipped: "Skipped", refused: "Refused",
};
const CALL_REASON = {
  duplicate: "duplicate delivery",
  bad_signature: "signature didn't match",
  too_large: "too large",
  owner_missing: "owner missing",
  owner_needs_multi_user: "needs multi-user mode",
};

function LastWebhookCall(props: { call: NonNullable<WebhookCredentials["lastCall"]> }) {
  const outcome = () => {
    const value = props.call.outcome;
    return value !== undefined && Object.hasOwn(CALL_STATUS, value) ? value : undefined;
  };
  const reason = () => props.call.reason ? CALL_REASON[props.call.reason] : undefined;
  return (
    <>
      {formatWebhookTime(props.call.at)}
      <Show when={outcome()}>
        {(outcome) => <>
          {" · "}
          <span class="wh-call-status" data-outcome={outcome()}>
            <Show when={outcome() === "done" || outcome() === "failed" || outcome() === "refused"}>
              <UiIcon name={outcome() === "done" ? "check" : "circle-alert"} size={13} aria-hidden="true" />
            </Show>
            <span>{CALL_STATUS[outcome()]}{reason() ? ` · ${reason()}` : ""}</span>
          </span>
        </>}
      </Show>
    </>
  );
}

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

export function WebhooksBody(props: {
  agentId: string;
  refreshVersion?: number;
  onListChange?: (list: WebhookCredentials[]) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onRefreshNeeded?: (agentId: string, gateway: string | undefined) => void;
  onFormBackdropClick?: (event: MouseEvent, closeForm: () => void) => void;
}) {
  const { target, retry } = useAgentTarget(() => props.agentId);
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
  createComputed(() => { void gatewayKey(gateway(), props.agentId); visit++; });
  onCleanup(() => { visit++; });
  const scopeOf = (host: string | undefined, agentId: string) => `${visit}|${gatewayKey(host, agentId)}`;
  const sameScope = (key: string) => key === scopeOf(gateway(), props.agentId);
  const canApplyWrite = (key: string, agentId: string, host: string | undefined) => {
    if (sameScope(key)) return true;
    props.onRefreshNeeded?.(agentId, host);
    return false;
  };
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
  const [loadedScope, setLoadedScope] = createSignal<string>();
  let listRevision = 0;
  let latestRead = 0;
  let backgroundTarget: { agentId: string; gateway: string | undefined } | undefined;
  const [webhooks, { mutate, refetch }] = createResource(
    () => { const current = target(); return current.state === "ready" ? { agentId: current.agentId, gateway: current.gateway } : null; },
    async ({ agentId, gateway: host }, { refetching }): Promise<WebhookCredentials[]> => {
      if (refetching !== "run-end") {
        setLoadError(undefined);
        setError(undefined);
        setBusy([]);
        setPending({});
        setDialog(undefined);
        setMenuFor(undefined);
        setSaving(false);
      }
      const startedIn = scopeOf(host, agentId);
      const read = ++latestRead;
      backgroundTarget = refetching === "run-end" ? { agentId, gateway: host } : undefined;
      try {
        while (true) {
          const revision = listRevision;
          let list: WebhookCredentials[] = [];
          let failure: string | undefined;
          try {
            list = await fetchWebhooks(agentId, host);
          } catch (cause) {
            failure = cause instanceof Error ? cause.message : "Failed to load webhooks. Try again.";
          }
          if (!sameScope(startedIn) || read !== latestRead) return list;
          // A mutation settled during this read. Re-read so we keep both changes.
          if (revision !== listRevision) continue;
          setMenuFor(undefined);
          setLoadError(failure);
          setLoadedScope(startedIn);
          props.onListChange?.(list);
          return list;
        }
      } finally {
        if (read === latestRead) backgroundTarget = undefined;
      }
    }
  );
  const applyList = (change: (current: WebhookCredentials[]) => WebhookCredentials[]) => {
    listRevision++;
    const list = change(webhooks.latest ?? []);
    mutate(list);
    props.onListChange?.(list);
  };
  createEffect(on(() => props.refreshVersion, () => void refetch("run-end"), { defer: true }));
  createEffect(() => props.onDirtyChange?.(dialog()?.kind === "form"));
  onCleanup(() => {
    props.onDirtyChange?.(false);
    if (backgroundTarget) props.onRefreshNeeded?.(backgroundTarget.agentId, backgroundTarget.gateway);
  });
  // A list from another agent or gateway never survives a move to a new target.
  createEffect(on(() => gatewayKey(gateway(), props.agentId), () => {
    setDialog(undefined);
    setMenuFor(undefined);
    setSaving(false);
  }, { defer: true }));
  const [agents] = createResource(async () => {
    try { return await fetchAgents(); } catch { return []; }
  });
  const rawId = () => rawAgentId(props.agentId, gateway());
  const agentName = () => agents()?.find((agent) => agent.id === props.agentId)?.name || rawId();

  const isReadOnly = (webhook: WebhookCredentials) =>
    !webhook.url || (webhook.credentialMode === "owner"
      ? !isSingleUser(requester()) && (!webhook.ownerUserId || webhook.ownerUserId !== requester().user?.id)
      : !canManageTeam());
  const readOnlyTitle = (webhook: WebhookCredentials) =>
    webhook.credentialMode === "owner" ? OWNER_ONLY_TITLE : TEAM_ONLY_TITLE;

  const replaceWebhook = (updated: WebhookCredentials) =>
    applyList((current) => current.map((item) => (item.name === updated.name ? updated : item)));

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
    const agentId = props.agentId;
    const host = gateway();
    const scopeKey = scopeOf(host, agentId);
    setError(undefined);
    setBusy((current) => [...current, webhook.name]);
    try {
      const updated = await updateWebhook(agentId, webhook.name, {
        credentialMode,
      }, host);
      if (!canApplyWrite(scopeKey, agentId, host)) return;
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
    const agentId = props.agentId;
    const host = gateway();
    const scopeKey = scopeOf(host, agentId);
    setError(undefined);
    setBusy((current) => [...current, webhook.name]);
    setPending((current) => ({ ...current, [webhook.name]: enabled }));
    try {
      const updated = await updateWebhook(agentId, webhook.name, { enabled }, host);
      if (!canApplyWrite(scopeKey, agentId, host)) return;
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
    const items = box ? [...box.querySelectorAll<HTMLElement>("button,input,select,textarea,a[href],[tabindex]:not([tabindex='-1'])")].filter((el) => el.tabIndex >= 0 && !el.hasAttribute("disabled")) : [];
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
    const agentId = props.agentId;
    const host = gateway();
    const scopeKey = scopeOf(host, agentId);
    setSaving(true);
    try {
      if (existing) {
        const updated = await updateWebhook(agentId, existing.name, patch, host);
        if (!canApplyWrite(scopeKey, agentId, host)) return;
        replaceWebhook(updated);
        setDialog(undefined);
      } else {
        const created = await createWebhook(agentId, { ...patch, name: formName(), prompt: formPrompt() }, host);
        if (!canApplyWrite(scopeKey, agentId, host)) return;
        applyList((current) => [...current, created]);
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
    const agentId = props.agentId;
    const host = gateway();
    const scopeKey = scopeOf(host, agentId);
    setSaving(true);
    setDialogError(undefined);
    try {
      const updated = await rotateWebhook(agentId, webhook.name, host);
      if (!canApplyWrite(scopeKey, agentId, host)) return;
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
    const agentId = props.agentId;
    const host = gateway();
    const scopeKey = scopeOf(host, agentId);
    setSaving(true);
    setDialogError(undefined);
    try {
      await deleteWebhook(agentId, webhook.name, host);
      if (!canApplyWrite(scopeKey, agentId, host)) return;
      applyList((current) => current.filter((item) => item.name !== webhook.name));
      setDialog(undefined);
    } catch (cause) {
      if (sameScope(scopeKey)) setDialogError(cause instanceof Error ? cause.message : "Failed to delete webhook. Try again.");
    } finally {
      if (sameScope(scopeKey)) setSaving(false);
    }
  };

  let menuTrigger: HTMLButtonElement | undefined;
  createEffect(() => {
    if (!menuFor()) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setMenuFor(undefined);
      menuTrigger?.focus();
    };
    const onClick = (event: MouseEvent) => {
      if (!(event.target as Element | null)?.closest?.(".wh-more-wrap")) setMenuFor(undefined);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("click", onClick);
    onCleanup(() => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("click", onClick);
    });
  });

  const currentList = () => {
    const scope = loadedScope();
    return scope && sameScope(scope) ? webhooks.latest : undefined;
  };
  const threadAgent = createMemo(() => currentList()?.some((webhook) =>
    !isReadOnly(webhook) && webhook.askedBy?.conversation?.startsWith("thread:"),
  ) ? props.agentId : undefined);
  const [threads, setThreads] = createSignal<DurableThread[]>([]);
  createEffect(on(threadAgent, (agentId) => {
    setThreads([]);
    if (!agentId) return;
    let active = true;
    onCleanup(() => { active = false; });
    void fetchThreads(agentId).then((list) => { if (active) setThreads(list); }, () => {});
  }));
  const loading = () => target().state === "loading" || (webhooks.loading && !currentList());
  const ready = () => target().state === "ready" && !loading() && !loadError();
  const isEmpty = () => ready() && currentList()?.length === 0;
  const hasRows = () => (currentList()?.length ?? 0) > 0;

  const modeHint = () =>
    formMode() === "owner"
      ? "Uses your personal connections first, then the team's. Only you can change it."
      : "Uses the team's connections. Only agent managers can change it.";

  // A component, not one shared element: the header and the empty box each need their own button node.
  const AddButton = () => (
    <button type="button" class="wh-btn wh-btn-primary wh-small wh-add" onClick={() => openForm()}>
      <UiIcon name="plus" aria-hidden="true" />
      Add webhook
    </button>
  );

  return (
    <>
      <div class="webhooks-config">
        <style>{SCHEDULES_STYLES}</style>
        <style>{STYLES}</style>
        <p class="webhooks-description">
          A webhook gives a service a private URL. Each call to it starts a run of {agentName()} with the prompt you set.
        </p>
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
        <Show when={loading()}>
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
          <div class="wh-list-head">
            <h2>{currentList()?.length} {currentList()?.length === 1 ? "webhook" : "webhooks"}</h2>
            <Show when={ready() && canCreate()}><AddButton /></Show>
          </div>
          <ul class="wh-list">
            <For each={currentList()}>
              {(webhook) => {
                const readOnly = () => isReadOnly(webhook);
                const enabled = () =>
                  (Object.hasOwn(pending(), webhook.name) ? pending()[webhook.name] : webhook.enabled);
                const awaiting = () => webhook.pendingApproval === true && !webhook.enabled;
                const ownerLine = () =>
                  multi() && webhook.credentialMode === "owner"
                    ? webhook.ownerUserId
                      ? `Owned by ${webhook.ownerUserId === requester().user?.id ? "you" : webhook.ownerDisplayName || "another user"}`
                      : "Owner missing"
                    : undefined;
                return (
                  <li
                    class="wh-row"
                    data-paused={enabled() ? undefined : ""}
                    data-pending={awaiting() ? "" : undefined}
                    data-read-only={readOnly() ? "" : undefined}
                    data-new={flash() === webhook.name ? "" : undefined}
                    aria-busy={busy().includes(webhook.name)}
                  >
                    <div class="wh-row-head">
                      <Show when={!readOnly()} fallback={<strong>{webhook.name}</strong>}>
                        <button type="button" class="wh-name" title={`Edit ${webhook.name}`} onClick={() => openForm(webhook)}>
                          <strong>{webhook.name}</strong>
                        </button>
                      </Show>
                      <Show
                        when={awaiting()}
                        fallback={
                          <Show when={!enabled()}>
                            <span class="wh-badge">Disabled</span>
                          </Show>
                        }
                      >
                        <span class="wh-badge wh-pending">Waiting for approval</span>
                      </Show>
                      <div class="wh-actions">
                        <Show when={awaiting() && !readOnly()}>
                          <button type="button" class="wh-btn wh-btn-primary wh-small" onClick={() => openForm(webhook)}>Review</button>
                        </Show>
                        <Switch
                          checked={enabled()}
                          aria-label={`Enable ${webhook.name} webhook`}
                          title={readOnly() ? readOnlyTitle(webhook) : enabled() ? "Disable this webhook" : "Enable this webhook"}
                          disabled={readOnly() || busy().includes(webhook.name)}
                          busy={Object.hasOwn(pending(), webhook.name)}
                          thumbIcon={multi() && readOnly() ? <UiIcon name="lock" /> : undefined}
                          onChange={(next) => void toggleEnabled(webhook, next)}
                        />
                        <Show when={!readOnly()}>
                            <div class="wh-more-wrap">
                              <button
                                type="button"
                                class="wh-more"
                                aria-label={`More actions for ${webhook.name}`}
                                aria-haspopup="menu"
                                aria-expanded={menuFor() === webhook.name}
                                onClick={(event) => {
                                  menuTrigger = event.currentTarget;
                                  setMenuFor((current) => current === webhook.name ? undefined : webhook.name);
                                }}
                              >
                                <UiIcon name="ellipsis" aria-hidden="true" />
                              </button>
                              <Show when={menuFor() === webhook.name}>
                                <ul class="wh-menu" role="menu">
                                  <li>
                                    <button type="button" role="menuitem" onClick={() => openForm(webhook)}>
                                      <UiIcon name="pencil" aria-hidden="true" />
                                      Edit…
                                    </button>
                                  </li>
                                  <li>
                                    <button type="button" role="menuitem" onClick={() => openConfirm("regenerate", webhook)}>
                                      <UiIcon name="refresh-cw" aria-hidden="true" />
                                      Regenerate URL…
                                    </button>
                                  </li>
                                  <li role="separator"><hr /></li>
                                  <li>
                                    <button type="button" role="menuitem" class="wh-danger" onClick={() => openConfirm("delete", webhook)}>
                                      <UiIcon name="trash" aria-hidden="true" />
                                      Delete…
                                    </button>
                                  </li>
                                </ul>
                              </Show>
                            </div>
                        </Show>
                      </div>
                    </div>
                    <Show when={!readOnly() && !awaiting() && webhook.url}>
                      {(url) => <WebhookUrl name={webhook.name} url={url()} />}
                    </Show>
                    <dl class="wh-details">
                      <Show when={!readOnly() && webhook.prompt}>
                        {(prompt) => <><dt>Prompt</dt><dd class="wh-prompt">“{prompt()}”</dd></>}
                      </Show>
                      <Show when={!readOnly() && webhook.askedBy}>
                        {(attribution) => <>
                          <dt>Asked by</dt><dd>{agentName()}{askedByLocation(attribution(), requester().user?.id, threads())} · {formatWebhookTime(attribution().at)}</dd>
                        </>}
                      </Show>
                      <Show when={!readOnly() && webhook.lastCall}>
                        {(call) => <><dt>Last call</dt><dd><LastWebhookCall call={call()} /></dd></>}
                      </Show>
                      <Show when={!readOnly() && webhook.hasSigningSecret}>
                        <dt>Signing secret</dt><dd>Set · checked before each run</dd>
                      </Show>
                      <Show when={multi()}>
                        <dt>Runs with</dt>
                        <dd class="wh-credentials">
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
                          <Show when={ownerLine()}>{(line) => <span class="wh-owner">{line()}</span>}</Show>
                        </dd>
                      </Show>
                    </dl>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
        <Show when={dialog()}>
          {(open) => (
            <Portal>
            <div
              class="schedule-dialog-backdrop wh-backdrop"
              onKeyDown={(event) => {
                if (event.defaultPrevented) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  closeDialog();
                } else trapTab(event);
              }}
              onMouseDown={(event) => {
                if (event.target === event.currentTarget && open().kind === "form" && props.onFormBackdropClick) {
                  event.preventDefault();
                }
              }}
              onClick={(event) => {
                if (event.target !== event.currentTarget) return;
                if (open().kind === "form" && props.onFormBackdropClick) props.onFormBackdropClick(event, closeDialog);
                else closeDialog();
              }}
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
                            <Select
                              aria-label="Where the check field is"
                              value={checkLocation()}
                              options={CHECK_LOCATIONS}
                              onChange={(value) => {
                                if (value === "none" || value === "header" || value === "payload") setCheckLocation(value);
                              }}
                            />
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
            </Portal>
          )}
        </Show>
      </div>
    </>
  );
}


const STYLES = `
.webhooks-page { max-width: 860px; margin: 0 auto; padding: 32px 24px; }
.webhooks-back { color: var(--ink-muted); font-size: 13px; text-decoration: none; }
.webhooks-back:hover { color: var(--ink); text-decoration: underline; }
.webhooks-page h1 { margin: 24px 0 8px; color: var(--ink); font-size: 22px; font-weight: 650; letter-spacing: -0.01em; }
.webhooks-description { max-width: 70ch; margin: 0 0 20px; color: var(--ink-muted); font: 400 13px/18px var(--font); }
.webhooks-error { margin: 0 0 16px; color: var(--danger); font-size: 13px; }
.webhooks-retry { margin-left: 8px; padding: 8px 12px; border: 1px solid var(--line-control); border-radius: var(--r-md); background: var(--raised); color: var(--ink); font: inherit; cursor: pointer; }
.webhooks-retry:hover { background: var(--hover); }
.webhooks-retry:focus-visible, .webhooks-back:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.webhooks-note { margin: 0 0 16px; color: var(--ink-muted); font-size: 13px; line-height: 1.5; }
.wh-list-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.wh-list-head h2 { margin: 0; color: var(--ink-muted); font: 600 13px/18px var(--font); }
.wh-list { margin: 0; padding: 0; list-style: none; }
.wh-row { padding: 14px 0; border-bottom: 1px solid var(--line); }
.wh-row-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 2px; font: 600 14px/20px var(--font); }
.wh-row-head strong { font-weight: 600; overflow-wrap: anywhere; }
.wh-row-head .wh-badge { margin-inline-start: 8px; }
.wh-actions { display: flex; align-items: center; gap: 2px; margin-left: auto; }
.wh-badge { display: inline-flex; align-items: center; min-height: 20px; padding: 0 7px; border-radius: var(--r-full); font: 500 11px/14px var(--font); background: var(--sunken); color: var(--ink-muted); }
.wh-pending { background: var(--warning-wash); color: var(--warning); }
.webhook-url { display: flex; align-items: center; gap: 6px; height: 32px; margin-top: 8px; padding: 0 4px 0 10px; border-radius: var(--r-md); background: var(--field); color: var(--ink-muted); font: 400 12.5px/19px var(--mono); }
.webhook-url > span { color: var(--ink-faint); }
.webhook-url input { flex: 1; min-width: 0; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-overflow: ellipsis; }
.webhook-url .copy-button { display: grid; place-items: center; flex: none; width: 26px; height: 26px; min-width: 0; min-height: 0; padding: 0; border: 0; border-radius: var(--r-sm); background: transparent; color: var(--ink-muted); cursor: pointer; }
.webhook-url .copy-button:hover { color: var(--ink); background: var(--hover); }
.webhook-url .copy-button svg { width: 15px; height: 15px; }
.webhook-url .copy-button[data-tip]::after { left: auto; right: 0; background: var(--ink); color: var(--surface); }
.webhook-url :is(button, input):focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 1px; }
.wh-row[data-paused]:not([data-pending]) :is(.wh-name, .webhook-url) { opacity: .6; }
.wh-details { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 6px 12px; margin: 10px 0 0; color: var(--ink); font: 400 13px/18px var(--font); }
.wh-details:empty { display: none; }
.wh-details dt { color: var(--ink-faint); }
.wh-details dd { margin: 0; overflow-wrap: anywhere; }
.wh-call-status { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; vertical-align: baseline; color: var(--ink-muted); font: 500 12px/16px var(--font); }
.wh-call-status svg { flex: none; }
.wh-call-status[data-outcome="done"] { color: var(--success); }
.wh-call-status:is([data-outcome="failed"], [data-outcome="refused"]) { color: var(--danger); }
.wh-prompt { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.wh-credentials { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.wh-owner { color: var(--ink-muted); }
.wh-btn {
  display: inline-flex; align-items: center; gap: 6px; min-height: 34px; padding: 7px 14px; border-radius: 8px;
  font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap;
  border: 1px solid var(--line-control); background: var(--surface); color: var(--ink);
  transition: background-color .15s ease, filter .15s ease;
}
.wh-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--ink) 5%, var(--surface)); }
.wh-btn:focus-visible { outline: 2px solid color-mix(in srgb, var(--focus-ring) 55%, transparent); outline-offset: 2px; }
.wh-btn:disabled { opacity: .55; cursor: not-allowed; }
.wh-btn.wh-small { min-height: 28px; padding: 0 9px; border-radius: var(--r-md); font-size: 12px; }
.wh-btn.wh-add { background: var(--raised); color: var(--ink); box-shadow: inset 0 0 0 1px var(--line-control); }
.wh-btn.wh-add:hover:not(:disabled) { background: var(--hover); filter: none; }
.wh-btn svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; }
.wh-btn-primary { border-color: transparent; background: var(--ink); color: var(--on-ink); }
.wh-btn-primary:hover:not(:disabled) { background: var(--ink); filter: brightness(.93); }
.wh-btn-danger { border-color: transparent; background: var(--danger); color: var(--on-danger); }
.wh-btn-danger:hover:not(:disabled) { background: var(--danger); filter: brightness(.93); }
.wh-btn-ghost { border-color: transparent; background: transparent; color: var(--ink-muted); padding-inline: 8px; }
.wh-btn-ghost:hover:not(:disabled) { color: var(--ink); }

/* Empty state: dashed box, as Dashboards */
.wh-empty {
  display: flex; flex-direction: column; align-items: flex-start; gap: 10px; padding: 28px;
  border: 1px dashed var(--line-control); border-radius: 14px;
}
.wh-empty h2 { margin: 0; font-size: 15px; font-weight: 650; color: var(--ink); }
.wh-empty p { margin: 0; max-width: 60ch; color: var(--ink-muted); font-size: 13px; line-height: 1.55; }
.wh-empty .wh-btn { margin-top: 6px; }

/* Row: name is a button that opens Edit; ⋯ menu for Replace URL and Delete */
.wh-name { padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; min-width: 0; text-align: left; }
.wh-name strong { display: block; }
.wh-name:hover strong { text-decoration: underline; }
.wh-name:focus-visible { outline: 2px solid color-mix(in srgb, var(--focus-ring) 55%, transparent); outline-offset: 2px; border-radius: 4px; }
.wh-row[data-new] { animation: wh-new 1.6s ease-out; }
@keyframes wh-new { from { background: var(--selected); } }
@media (prefers-reduced-motion: reduce) { .wh-row[data-new] { animation: none; } }

.wh-more-wrap { position: relative; flex: 0 0 auto; }
.wh-more {
  display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 8px;
  background: transparent; color: var(--ink-muted); cursor: pointer;
}
.wh-more:hover, .wh-more[aria-expanded="true"] { color: var(--ink); background: color-mix(in srgb, var(--ink) 6%, transparent); }
.wh-more:focus-visible { outline: 2px solid color-mix(in srgb, var(--focus-ring) 55%, transparent); outline-offset: 1px; }
.wh-more svg { width: 17px; height: 17px; }
.wh-menu {
  position: absolute; right: 0; top: calc(100% + 4px); z-index: 20; min-width: 190px; padding: 4px; margin: 0; list-style: none;
  border: 1px solid var(--line-control); border-radius: 10px; background: var(--surface);
  box-shadow: var(--elev-2);
}
.wh-menu button {
  display: flex; align-items: center; gap: 9px; width: 100%; min-height: 34px; padding: 6px 10px; border: 0; border-radius: 7px;
  background: transparent; color: var(--ink); font: inherit; font-size: 13px; text-align: left; cursor: pointer;
}
.wh-menu button:hover, .wh-menu button:focus-visible { background: color-mix(in srgb, var(--ink) 6%, transparent); outline: none; }
.wh-menu svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; color: var(--ink-muted); }
.wh-menu .wh-danger, .wh-menu .wh-danger svg { color: var(--danger); }
.wh-menu hr { margin: 4px 6px; border: 0; border-top: 1px solid var(--line); }

/* Form dialog */
.wh-backdrop .wh-dialog { width: min(560px, 100%); max-height: calc(100vh - 40px); overflow: auto; padding: 22px 24px 18px; }
.wh-dialog h3 { font-size: 17px !important; }
.wh-dialog .wh-sub { margin: -2px 0 18px !important; }
.wh-field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 16px; }
.wh-field > label, .wh-label { color: var(--ink); font-size: 13px; font-weight: 600; }
.wh-label-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.wh-opt { color: var(--ink-faint); font-weight: 400; }
.wh-input, .wh-textarea {
  width: 100%; padding: 8px 10px; border: 1px solid var(--line-control); border-radius: 8px;
  background: var(--surface); color: var(--ink); font: inherit; font-size: 14px; line-height: 1.45;
}
.wh-textarea { min-height: 112px; resize: vertical; font-size: 13.5px; }
.wh-input:focus, .wh-textarea:focus:focus { outline: none; border-color: var(--ink); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ink) 18%, transparent); }
.wh-input[readonly] { background: var(--field); color: var(--ink-muted); }
.wh-input[aria-invalid="true"] { border-color: var(--danger); }
.wh-hint { margin: 0; color: var(--ink-muted); font-size: 12px; line-height: 1.5; }
.wh-hint code, .wh-dialog code { padding: 0 4px; border-radius: 4px; background: var(--field); font-size: 11.5px; }
.wh-err { margin: 0; color: var(--danger); font-size: 12px; }
.wh-preview { color: var(--ink-faint); font: 12px var(--mono); overflow-wrap: anywhere; }
.wh-preview b { color: var(--ink); font-weight: 600; }
.wh-check { display: flex; align-items: flex-start; gap: 10px; margin-bottom: 16px; cursor: pointer; }
.wh-check input { width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--ink); }
.wh-check span { display: flex; flex-direction: column; gap: 2px; font-size: 13px; font-weight: 600; color: var(--ink); }
.wh-check small { font-size: 12px; font-weight: 400; color: var(--ink-muted); }
.wh-row2 { display: grid; grid-template-columns: 140px 1fr; gap: 8px; }
.wh-suffix { position: relative; }
.wh-suffix .wh-input { padding-right: 38px; }
.wh-suffix span { position: absolute; right: 10px; top: 50%; transform: translateY(-50%); color: var(--ink-muted); font-size: 13px; pointer-events: none; }

.wh-adv { margin: 4px 0 8px; border-top: 1px solid var(--line); }
.wh-adv-toggle {
  display: flex; align-items: center; gap: 8px; width: 100%; min-height: 44px; padding: 10px 0; border: 0; background: none;
  font: inherit; font-size: 13px; font-weight: 600; color: var(--ink); cursor: pointer; text-align: left;
}
.wh-adv-toggle small { font-weight: 400; color: var(--ink-muted); }
.wh-adv-toggle svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; color: var(--ink-muted); transition: transform .15s ease; }
.wh-adv-toggle[aria-expanded="true"] svg { transform: rotate(90deg); }
.wh-adv-toggle:focus-visible { outline: 2px solid color-mix(in srgb, var(--focus-ring) 55%, transparent); outline-offset: 2px; border-radius: 6px; }
.wh-adv-body { padding: 2px 0 4px; }

.wh-secret-set { display: flex; align-items: center; gap: 10px; min-height: 38px; padding: 6px 6px 6px 12px; border: 1px solid var(--line-control); border-radius: 8px; background: var(--field); }
.wh-secret-set .wh-dots { flex: 1; color: var(--ink-muted); font-size: 13px; letter-spacing: .12em; }
.wh-secret-set .wh-ok { display: inline-flex; align-items: center; gap: 5px; color: var(--ink); font-size: 12.5px; font-weight: 600; letter-spacing: 0; }
.wh-secret-set .wh-ok svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.wh-secret-set .wh-btn { min-height: 28px; padding: 3px 10px; font-size: 12px; }
.wh-pw { position: relative; }
.wh-pw .wh-input { padding-right: 40px; }
.wh-pw button { position: absolute; right: 4px; top: 50%; transform: translateY(-50%); display: grid; place-items: center; width: 32px; height: 32px; border: 0; border-radius: 6px; background: none; color: var(--ink-muted); cursor: pointer; }
.wh-pw svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }

.wh-banner { display: flex; gap: 10px; margin: 0 0 16px; padding: 10px 12px; border-radius: 10px; font-size: 13px; line-height: 1.5; color: var(--ink); background: var(--warning-wash); }
.wh-banner svg { flex: 0 0 auto; width: 16px; height: 16px; margin-top: 2px; fill: none; stroke: var(--warning); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }

.wh-dialog-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--line); }

/* Created / new URL step */
.wh-done-icon { display: grid; place-items: center; width: 36px; height: 36px; margin-bottom: 12px; border-radius: 50%; color: var(--ink); background: color-mix(in srgb, var(--ink) 12%, transparent); }
.wh-done-icon svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
.wh-big-url { display: flex; gap: 8px; margin: 4px 0 10px; }
.wh-big-url input { flex: 1; min-width: 0; padding: 9px 10px; border: 1px solid var(--line-control); border-radius: 8px; background: var(--field); color: var(--ink); font: 12.5px var(--mono); }
.wh-big-url .wh-btn { min-width: 84px; justify-content: center; }
.wh-steps { margin: 6px 0 0; padding-left: 18px; color: var(--ink-muted); font-size: 13px; line-height: 1.6; }


@media (max-width: 640px) {
  .webhooks-page { padding: 72px 16px 24px; }
  .wh-list-head { flex-direction: column; align-items: stretch; gap: 4px; }
  .panel-surface-body .wh-list-head .wh-add { position: relative; inset-inline-start: -10px; }
  .wh-backdrop .schedule-dialog { width: 100%; }
  .wh-backdrop .wh-dialog { width: 100%; padding: 18px 16px 14px; }
  .wh-row2 { grid-template-columns: 1fr; }
  .schedule-dialog-backdrop.wh-backdrop { padding: 10px; }
  .wh-input, .wh-textarea { font-size: 16px; }
  .wh-input, .wh-check { min-height: 44px; }
}
.schedule-dialog .wh-hint, .schedule-dialog .wh-err { margin: 0; }
.wh-dialog .wh-label-row label, .wh-dialog .wh-label-row .wh-label, .wh-dialog .wh-field > label { font-size: 13px; font-weight: 600; color: var(--ink); }
.wh-dialog .wh-opt { font-size: 12px; font-weight: 400; color: var(--ink-faint); }
.wh-preview { white-space: nowrap; }
.schedule-dialog .wh-err { color: var(--danger); } .wh-textarea[aria-invalid="true"] { border-color: var(--danger); }
@media (max-width: 640px) {
  .wh-backdrop :is(.wh-pw button, .wh-btn), .wh-menu button { min-height: 44px; }
  .wh-pw button { width: 44px; height: 44px; }
  .wh-big-url { flex-wrap: wrap; }
  .wh-secret-set .wh-btn { min-height: 44px; }
  .wh-backdrop :is(.schedule-dialog-actions button, .schedule-mode-switch button) { min-height: 44px; }
  .webhooks-config .wh-name { position: relative; z-index: 1; }
  .webhooks-config .wh-name::after { content: ""; position: absolute; left: 50%; top: 50%; width: max(100%, 44px); height: 44px; transform: translate(-50%, -50%); }
}

`;
