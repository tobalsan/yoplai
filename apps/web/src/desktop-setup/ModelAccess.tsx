import { SearchPicker } from "../components/SearchPicker";
import { Loading } from "../components/ui/Loading";
import { For, Show, createMemo, createResource, createSignal, onCleanup } from "solid-js";
import { errorText, readAccess, readModels, request, SetupError, type Attempt, type Model } from "./api";

const oauth = [
  { id: "openai-codex", name: "ChatGPT subscription" },
  { id: "anthropic", name: "Claude subscription" },
];
const sources = [
  { id: "codex", name: "Codex CLI" }, { id: "claude-code", name: "Claude Code" },
  { id: "opencode", name: "OpenCode CLI" }, { id: "pi", name: "Pi CLI" },
];
const shortList = ["anthropic", "openai", "google", "openrouter", "zai", "opencode", "deepseek"];
const sourcePath = (id: string) => `model-access/external/${encodeURIComponent(id)}`;
const attemptPath = (attempt: Attempt) => `model-access/oauth/attempts/${encodeURIComponent(attempt.handle)}`;

export function ReadyMark() { return <span class="setup-ready">Ready</span>; }

export function ModelAccess(props: { onContinue: (models: Model[]) => void; editing?: boolean; addKey?: boolean; onDetachedActionSettled?: () => void }) {
  const [error, setError] = createSignal("");
  const [attempts, setAttempts] = createSignal<Attempt[]>([]);
  let firstRead = true;
  const [info, { refetch: reload }] = createResource(async () => {
    try {
      const [access, models] = await Promise.all([readAccess(), readModels()]);
      if (firstRead) { setAttempts(access.attempts ?? []); firstRead = false; }
      return { access, models };
    }
    catch (cause) { setError(errorText(cause)); return undefined; }
  });
  // Read the last result without suspending. A suspending read blanks the whole
  // setup window on the first load and again on every reload after a change.
  const data = () => info.state === "ready" || info.state === "refreshing" ? info.latest : undefined;
  const [busy, setBusy] = createSignal(false);
  const [confirm, setConfirm] = createSignal<{ message: string; accept: () => Promise<void>; keyForm?: true }>();
  const [entry, setEntry] = createSignal(props.addKey === true);
  const [provider, setProvider] = createSignal("");
  const [key, setKey] = createSignal("");
  const [codes, setCodes] = createSignal<Record<string, string>>({});
  const providers = createMemo(() => [...(data()?.access.apiKeyProviders ?? [])].sort((a, b) => {
    const order = (id: string) => shortList.includes(id) ? shortList.indexOf(id) : shortList.length;
    return order(a.id) - order(b.id) || a.name.localeCompare(b.name);
  }));
  const providerName = () => providers().find((row) => row.id === provider())?.name;
  const matchingProviders = (search: string) => {
    const query = search.trim().toLowerCase();
    return providers().filter((row) => `${row.id} ${row.name}`.toLowerCase().includes(query));
  };
  let disposed = false;
  onCleanup(() => { disposed = true; });
  const updateAttempt = (attempt: Attempt) => setAttempts((rows) => {
    const other = rows.filter((row) => row.provider !== attempt.provider);
    return attempt.state === "waiting-browser" || attempt.state === "waiting-code" ? [...other, attempt] : other;
  });
  const fail = (cause: unknown) => setError(errorText(cause));
  const perform = async (action: () => Promise<void>) => {
    if (busy()) return;
    setBusy(true);
    setError("");
    try { await action(); } catch (cause) { fail(cause); } finally {
      setBusy(false);
      if (disposed) props.onDetachedActionSettled?.();
    }
  };
  const finish = async (attempt: Attempt) => {
    updateAttempt(attempt);
    if (attempt.state === "failed") setError(attempt.message ?? "Sign-in failed. Try again.");
    if (attempt.state === "done") await reload();
  };
  let polling = false;
  const timer = setInterval(async () => {
    if (polling || busy() || !attempts().length) return;
    polling = true;
    try {
      await Promise.all(attempts().map(async (current) => {
        try {
          const next = await request<Attempt>(attemptPath(current));
          if (!disposed && !busy() && attempts().includes(current)) await finish(next);
        } catch (cause) {
          if (!disposed && !busy() && attempts().includes(current)) {
            fail(cause);
            if (cause instanceof SetupError && cause.code === "attempt_not_found") updateAttempt({ ...current, state: "failed" });
          }
        }
      }));
    } finally { polling = false; }
  }, 1000);
  onCleanup(() => clearInterval(timer));

  const confirmError = (cause: unknown, code: string, fallback: string, accept: () => Promise<void>) => {
    if (!(cause instanceof SetupError) || cause.code !== code) throw cause;
    setConfirm({ message: code === "replacement_required" ? fallback : cause.message, accept });
  };
  const signIn = async (id: string, warningAccepted = false, replace = false): Promise<void> => {
    try { await finish(await request<Attempt>(`model-access/oauth/${id}`, "POST", { warningAccepted, replace })); }
    catch (cause) {
      if (cause instanceof SetupError && cause.code === "warning_required") {
        confirmError(cause, "warning_required", "", () => signIn(id, true, replace));
      } else confirmError(cause, "replacement_required", "Replace the current credential for this provider?", () => signIn(id, warningAccepted, true));
    }
  };
  const toggle = async (id: string, enabled: boolean, warningAccepted = false): Promise<void> => {
    try { await request(sourcePath(id), "POST", { enabled, warningAccepted }); if (!disposed) await reload(); }
    catch (cause) { confirmError(cause, "warning_required", "", () => toggle(id, enabled, true)); }
  };
  let keyRevision = 0;
  const invalidateKey = () => {
    keyRevision += 1;
    if (confirm()?.keyForm) setConfirm(undefined);
  };
  const changeSearch = (query: string) => {
    if (provider() && !matchingProviders(query).some((row) => row.id === provider())) {
      invalidateKey();
      setProvider("");
    }
  };
  const closeKey = () => {
    invalidateKey();
    setEntry(false);
    setKey("");
    setProvider("");
  };
  const saveKey = async (id: string, value: string, revision = keyRevision, replace = false): Promise<void> => {
    const current = () => !disposed && entry() && keyRevision === revision;
    if (!current()) return;
    try {
      await request("model-access/api-key", "POST", { provider: id, key: value, replace });
      if (current()) closeKey();
      if (!disposed) await reload();
    } catch (cause) {
      if (!current()) return;
      if (!(cause instanceof SetupError) || cause.code !== "replacement_required") throw cause;
      setConfirm({ keyForm: true, message: "Replace the current credential for this provider?", accept: () => saveKey(id, value, revision, true) });
    }
  };
  const modelList = () => data()?.models ?? [];
  const ownedReady = (type: string, provider?: string) => modelList().some((model) => model.source === "owned" &&
    (!provider || model.provider === provider) && data()?.access.owned.some((row) => row.providerId === model.provider && row.type === type));
  const rowOrder = [...sources, ...oauth, { id: "key", name: "API key" }];
  const external = (id: string) => data()?.access.external.find((row) => row.source === id);
  const ready = (id: string) => id === "key" ? ownedReady("api_key") : oauth.some((row) => row.id === id)
    ? ownedReady("oauth", id) : modelList().some((model) => !model.runtime && model.source === id);
  const rows = createMemo(() => rowOrder.filter((row) => !sources.includes(row) || external(row.id)?.detected));

  return <>
    <Show when={data() || !info.loading} fallback={<div class="setup-model-loading"><Loading label="Looking for models" /></div>}>
    <div class="setup-model-rows">
      <For each={rows()}>{(row) => {
        const attempt = () => attempts().find((active) => active.provider === row.id);
        return <><section class="setup-model-row" aria-label={row.name} classList={{ "setup-row-ready": ready(row.id) }}>
          <div class="setup-model-line">
            <div class="setup-row-label"><strong>{row.name}</strong>
              <Show when={external(row.id)}><span>Found on this device</span></Show>
              <Show when={row.id === "anthropic"}><small class="setup-tag">Experimental</small></Show>
            </div>
            <Show when={ready(row.id)}><ReadyMark /></Show>
            <Show when={external(row.id)} fallback={
              <Show when={row.id === "key"} fallback={
                <Show when={!attempt()}><button class="setup-outline" disabled={busy() || info.loading} onClick={() => void perform(() => signIn(row.id))}>Sign in</button></Show>
              }><button class="setup-outline" disabled={busy()} onClick={() => { setEntry(true); setError(""); }}>Add a key</button></Show>
            }>{(source) => <>
              <Show when={source().warningRequired}><button type="button" class="setup-outline" disabled={busy()}
                onClick={() => void perform(() => toggle(row.id, true))}>Review Anthropic terms</button></Show>
              <button type="button" role="switch" aria-label={row.name} aria-checked={source().enabled} class="setup-switch" disabled={busy()}
                onClick={() => void perform(() => toggle(row.id, !source().enabled))}><span /></button>
            </>}</Show>
          </div>
          <Show when={external(row.id)?.message ?? (external(row.id)?.denied ? "Access denied" : undefined)}>{(message) => <p class="setup-row-note" role="alert">{message()}</p>}</Show>
          <Show when={row.id === "claude-code"}><p class="setup-row-note">macOS can ask for Keychain access.</p></Show>
          <Show when={attempt()}>{(active) => <div class="setup-row-detail">
            <p role="status">Finish the sign-in in your browser.</p>
            <Show when={active().state === "waiting-code"}>
              <form onSubmit={(event) => {
                event.preventDefault();
                void perform(async () => {
                  await finish(await request<Attempt>(`${attemptPath(active())}/answer`, "POST", { code: codes()[row.id] }));
                  setCodes((values) => ({ ...values, [row.id]: "" }));
                });
              }}>
                <label>Sign-in code<input autocomplete="off" value={codes()[row.id] ?? ""} onInput={(event) => setCodes((values) => ({ ...values, [row.id]: event.currentTarget.value }))} required /></label>
                <button class="setup-outline" disabled={busy()} type="submit">Submit code</button>
              </form>
            </Show>
            <button class="setup-outline" disabled={busy()} onClick={() => void perform(async () => {
              await finish(await request<Attempt>(`${attemptPath(active())}/cancel`, "POST"));
              setCodes((values) => ({ ...values, [row.id]: "" }));
            })}>Cancel</button>
          </div>}</Show>
        </section>
          <Show when={row.id === "key" && entry()}>
            <form class="setup-interaction setup-key-form" aria-label="Add an API key" onSubmit={(event) => {
              event.preventDefault(); void perform(() => saveKey(provider(), key()));
            }}>
              <SearchPicker focusOnMount label="Provider" searchLabel="Search providers" placeholder="Select a provider"
                selected={provider()} summary={providerName()} selectionLabel={providerName()}
                groups={(query) => [{ id: "providers", rows: matchingProviders(query).map((row) => ({ id: row.id, value: row.id, content: row.name })) }]}
                onQuery={changeSearch} onSelect={(value) => {
                  if (value !== provider()) invalidateKey();
                  setProvider(value);
                }} />
              <label>API key<input type="password" name="api-key" autocomplete="off" required value={key()} onInput={(event) => { invalidateKey(); setKey(event.currentTarget.value); }} /></label>
              <div class="setup-actions">
                <button class="setup-outline" type="submit" disabled={busy() || !provider()}>Save key</button>
                <button class="setup-outline" type="button" onClick={closeKey}>Cancel</button>
              </div>
            </form>
          </Show>
        </>;
      }}</For>
    </div>
    </Show>
    <Show when={confirm()}>{(choice) => <section class="setup-interaction" role="alertdialog" aria-label="Confirm model access">
      <p>{choice().message}</p>
      <div class="setup-actions">
        <button class="setup-outline" disabled={busy()} onClick={() => { const accept = choice().accept; setConfirm(undefined); void perform(accept); }}>Confirm</button>
        <button class="setup-outline" onClick={() => setConfirm(undefined)}>Cancel</button>
      </div>
    </section>}</Show>
    <Show when={error()}><p role="alert">{error()}</p></Show>
    <Show when={!info.loading && !data()}><button class="setup-outline" onClick={() => void perform(async () => { await reload(); })}>Retry</button></Show>
    <button type="button" class="setup-primary" disabled={(props.editing ? info.loading : !modelList().length) || busy() || !!confirm()} onClick={() => props.onContinue(modelList())}>{props.editing ? "Done" : "Continue"}</button>
  </>;
}
