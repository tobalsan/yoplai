import { Icon } from "../../components/ui/Icon";
import { configuredPlatformName } from "../../lib/capabilities";
import { For, Show, createComputed, createMemo, createResource, createSignal, createUniqueId, onCleanup, type JSX } from "solid-js";
import type { ReleaseCatalogRow, ReleaseCatalogView } from "@mage/shared";
import { changeReleaseCatalog, fetchCatalogRuntime, fetchReleaseCatalog, releaseCatalogChanged, saveCatalogRuntimePath } from "../../api/release-catalog";
import { gatewayKey, type GatewayName } from "../../api/gateway";
import { Button } from "../../components/ui/Button";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { TextField } from "../../components/ui/Field";
import { createResourceKey } from "../../lib/resource-key";

const badge = (entry: ReleaseCatalogRow) => ({ available: "Available", installed: "Installed", update: "Update available",
  manual: "Managed by hand", incompatible: `Needs ${configuredPlatformName()} ${entry.minMage}` })[entry.state];
const label = (entry: ReleaseCatalogRow) => entry.name ?? entry.id;
const usage = (entry: ReleaseCatalogRow) => `Used by ${entry.usedByAgents} ${entry.usedByAgents === 1 ? "agent" : "agents"}`;

/** A linked-gateway call whose result is unknown: a dropped connection, or the relay 502 after a timeout or unreadable reply. */
const lostResponse = (error: unknown) => error instanceof TypeError ||
  (error instanceof Error && (error.message === "gateway_offline" || error.message === "invalid_remote_response"));

function RuntimePath(props: { gateway: GatewayName; id: string; canWrite: boolean }) {
  const [value, setValue] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [saveError, setSaveError] = createSignal<string>();
  const [readError, setReadError] = createSignal<string>();
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const hintId = createUniqueId();
  const [details, { refetch }] = createResource(async () => {
    setReadError(undefined);
    try {
      const data = await fetchCatalogRuntime(props.gateway, props.id, controller.signal);
      setValue(data.override ?? "");
      return data;
    } catch (error) {
      setReadError(error instanceof Error ? error.message : "Could not read the binary path.");
      return undefined;
    }
  });
  const disabled = () => !props.canWrite || saving() || details.loading || !details();
  const dirty = () => value() !== (details()?.override ?? "");
  const statusMessages = () => {
    const runtimes = details()?.runtimes ?? [];
    return runtimes.flatMap(({ displayName, status }) => {
      const message = status?.installed === false ? "Not found. Install the CLI or enter its path."
        : status?.installed === true && status.binaryPath ? `Detected: ${status.binaryPath}` : undefined;
      if (!message) return [];
      return [runtimes.length === 1 ? message : `${displayName} — ${message}`];
    });
  };
  async function save(path: string | null) {
    if (disabled()) return;
    setSaving(true);
    setSaveError(undefined);
    try {
      await saveCatalogRuntimePath(props.gateway, props.id, path);
      // A new path changes which CLI lists the models: model lists elsewhere must reread.
      window.dispatchEvent(new CustomEvent(releaseCatalogChanged, { detail: props.gateway }));
      if (controller.signal.aborted) return;
      setValue(path ?? "");
      await refetch();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Could not save the binary path.");
    } finally {
      setSaving(false);
    }
  }

  return <div class="release-catalog-runtime">
    <form class="release-catalog-runtime-form" onSubmit={(event) => {
      event.preventDefault();
      if (dirty()) void save(value() || null);
    }}>
      <TextField label="Binary path" placeholder="Auto-detect" value={value()} maxLength={4096}
        disabled={disabled()} aria-describedby={hintId} onInput={(event) => setValue(event.currentTarget.value)} />
      <div class="release-catalog-actions">
        <Button type="submit" variant="primary" disabled={disabled() || !dirty()}>Save</Button>
        <Button disabled={disabled() || !details()?.override} onClick={() => void save(null)}>Clear</Button>
      </div>
    </form>
    <div id={hintId} role="status">
      <Show when={details.loading} fallback={<For each={statusMessages()}>{(message) => <p>{message}</p>}</For>}>
        <p>Checking for the CLI…</p>
      </Show>
    </div>
    <Show when={readError()}>{(error) => <>
      <p class="top-error" role="alert">{error()}</p>
      <Button onClick={() => void refetch()}>Retry</Button>
    </>}</Show>
    <Show when={saveError()}>{(error) => <p class="top-error" role="alert">{error()}</p>}</Show>
  </div>;
}

export function ReleaseCatalog(props: {
  gateway: GatewayName; ready: boolean; canWrite: boolean; icon: (url?: string) => JSX.Element; onChange?: () => void;
}) {
  const [catalog, { refetch, mutate }] = createResource(
    createResourceKey(() => props.ready ? { gateway: props.gateway } : null),
    async ({ gateway }, info): Promise<{ key: string; data: ReleaseCatalogView | undefined }> => ({ key: gatewayKey(gateway), data: await fetchReleaseCatalog(gateway, info.refetching === "refresh") }),
  );
  const data = createMemo(() => {
    if (!props.ready || catalog.error) return undefined;
    const snapshot = catalog.latest;
    return snapshot?.key === gatewayKey(props.gateway) ? snapshot.data : undefined;
  });
  const [search, setSearch] = createSignal("");
  const [category, setCategory] = createSignal<string>();
  const [selected, setSelected] = createSignal<string>();
  const [confirm, setConfirm] = createSignal<string>();
  const [pending, setPending] = createSignal<Record<string, boolean>>({});
  const [errors, setErrors] = createSignal<Record<string, string | undefined>>({});
  const [unknownRows, setUnknownRows] = createSignal<Record<string, boolean>>({});
  /** Rows updated in this page visit; they show "Updated" instead of "Installed" until a page reload. */
  const [updated, setUpdated] = createSignal<Record<string, boolean>>({});
  const justUpdated = (entry: ReleaseCatalogRow) => updated()[entry.id] && entry.state === "installed";
  let visit = 0;
  createComputed(() => {
    void [props.gateway, props.ready];
    visit++;
    setSelected(undefined);
    setConfirm(undefined);
    setCategory(undefined);
    setPending({});
    setErrors({});
    setUnknownRows({});
    setUpdated({});
  });
  onCleanup(() => { visit++; });
  const categories = createMemo(() => Array.from(new Set(data()?.entries.flatMap((entry) => entry.category ? [entry.category] : []))).sort());
  const entries = createMemo(() => data()?.entries.filter((entry) =>
    (!category() || entry.category === category()) &&
    [entry.id, entry.name, entry.tagline].some((text) => text?.toLowerCase().includes(search().trim().toLowerCase()))) ?? []);
  async function change(item: ReleaseCatalogRow, remove: boolean) {
    if (!props.ready || !props.canWrite || pending()[item.id]) return;
    const gateway = props.gateway;
    const mine = visit;
    setConfirm(undefined);
    setPending((all) => ({ ...all, [item.id]: true }));
    setErrors((all) => ({ ...all, [item.id]: undefined }));
    setUpdated((all) => ({ ...all, [item.id]: false }));
    try {
      if (unknownRows()[item.id]) {
        const fresh = await fetchReleaseCatalog(gateway);
        if (mine !== visit) return;
        if (!fresh) throw new Error("Could not read the current catalog.");
        setUnknownRows((all) => ({ ...all, [item.id]: false }));
        mutate({ key: gatewayKey(gateway), data: fresh });
        window.dispatchEvent(new CustomEvent(releaseCatalogChanged, { detail: gateway }));
        props.onChange?.();
        return;
      }
      const entry = await changeReleaseCatalog(gateway, item.id, remove);
      window.dispatchEvent(new CustomEvent(releaseCatalogChanged, { detail: gateway }));
      if (mine !== visit) return;
      if (!remove && item.state === "update") setUpdated((all) => ({ ...all, [item.id]: true }));
      const previous = data();
      if (previous && entry) {
        const entries = previous.entries.map((old) => old.id === entry.id ? {
          ...entry,
          iconDataUri: entry.iconDataUri ?? (old.iconUrl === entry.iconUrl ? old.iconDataUri : undefined),
        } : old);
        mutate({ key: gatewayKey(gateway), data: { ...previous, entries } });
      }
      props.onChange?.();
      await refetch();
    } catch (error) {
      if (mine !== visit) return;
      if (gateway !== undefined && !remove && lostResponse(error)) {
        setUnknownRows((all) => ({ ...all, [item.id]: true }));
      } else {
        setErrors((all) => ({ ...all, [item.id]: error instanceof Error ? error.message : "The extension operation failed." }));
      }
    } finally {
      if (mine === visit) setPending((all) => ({ ...all, [item.id]: false }));
    }
  }

  return <Show when={props.ready && (data() || catalog.error)}>
    <section aria-label="Catalog" class="release-catalog">
      <Show when={catalog.error || data()?.stale}>
        <div class="release-catalog-toolbar">
          <p role="status">{catalog.error instanceof Error ? catalog.error.message : data()?.fetchedAt
            ? `Catalog not reachable. Showing the copy from ${new Date(data()!.fetchedAt!).toLocaleString()}.` : "Catalog not reachable."}</p>
          <Button disabled={catalog.loading} onClick={() => void refetch(props.canWrite ? "refresh" : true)}>Retry</Button>
        </div>
      </Show>
      <Show when={data()}>
        <div class="release-catalog-toolbar">
          <label class="release-catalog-search">
            <Icon name="search" aria-hidden="true" />
            <input aria-label="Search the catalog" type="search" placeholder="Search the catalog" value={search()} onInput={(event) => setSearch(event.currentTarget.value)} />
          </label>
          <Show when={props.canWrite}>
            <Button icon="refresh-cw" disabled={catalog.loading} onClick={() => void refetch("refresh")}>Refresh</Button>
          </Show>
        </div>
        <div class="release-catalog-filters" aria-label="Categories" role="group">
          <button type="button" aria-pressed={!category()} onClick={() => setCategory(undefined)}>All</button>
          <For each={categories()}>{(name) => <button type="button" aria-pressed={category() === name} onClick={() => setCategory(name)}>{name}</button>}</For>
        </div>
        <div class="top-panel">
          <For each={entries()} fallback={<p class="top-empty" role="status">{search().trim() || category() ? "No extensions match. Change the search or category." : "No extensions are available. Check the catalog source."}</p>}>{(entry) => (
            <article class="release-catalog-row" aria-label={label(entry)}>
              <div class="top-row">
                {props.icon(entry.iconDataUri)}
                <div class="top-info">
                  <button type="button" class="release-catalog-title" aria-expanded={selected() === entry.id}
                    onClick={() => setSelected(selected() === entry.id ? undefined : entry.id)}>{label(entry)}</button>
                  <span class="top-sub">{entry.tagline}</span>
                  <span class="top-sub">{[entry.category, entry.version ?? entry.installedVersion].filter(Boolean).join(" · ")}</span>
                </div>
                <div class="release-catalog-actions">
                  <Show when={entry.state !== "available" || !props.canWrite || unknownRows()[entry.id]}>
                    <span class="release-catalog-badge" data-state={unknownRows()[entry.id] ? "unknown" : justUpdated(entry) ? "updated" : entry.state}>
                      <Show when={entry.state === "installed" && !justUpdated(entry) && !unknownRows()[entry.id]}>
                        <Icon name="check" aria-hidden="true" />
                      </Show>
                      {unknownRows()[entry.id] ? "Outcome unknown" : justUpdated(entry) ? "Updated" : badge(entry)}
                    </span>
                  </Show>
                  <Show when={props.canWrite && !unknownRows()[entry.id]}>
                    <Show when={entry.state === "available" || entry.state === "update"}>
                      <Button variant="primary" disabled={pending()[entry.id]} onClick={() => void change(entry, false)}>
                        {entry.state === "update" ? "Update" : "Install"}
                      </Button>
                    </Show>
                    <Show when={entry.installedVersion && entry.state !== "manual"}>
                      <Button disabled={pending()[entry.id]} onClick={() => setConfirm(entry.id)}>Remove</Button>
                    </Show>
                  </Show>
                  <Show when={props.canWrite && unknownRows()[entry.id]}>
                    <Button disabled={pending()[entry.id]} onClick={() => void change(entry, false)}>Check current status</Button>
                  </Show>
                </div>
              </div>
              <Show when={selected() === entry.id}>
                <div class="release-catalog-detail">
                  <p>{entry.description}</p>
                  <Show when={!entry.runtime}><p>{usage(entry)}</p></Show>
                  <Show when={entry.docsUrl && /^https?:\/\//i.test(entry.docsUrl)}><a href={entry.docsUrl} target="_blank" rel="noreferrer">Documentation</a></Show>
                  <Show when={entry.runtime && entry.installedVersion}>
                    <RuntimePath gateway={props.gateway} id={entry.id} canWrite={props.canWrite && !pending()[entry.id]} />
                  </Show>
                </div>
              </Show>
              <Show when={props.canWrite && confirm() === entry.id}>
                <ConfirmDialog title={`Remove ${label(entry)}?`} description={entry.runtime ? "This removes the runtime from the model picker." : `${usage(entry)}.`}
                  confirmLabel="Confirm removal" danger onCancel={() => setConfirm(undefined)} onConfirm={() => change(entry, true)} />
              </Show>
              <Show when={pending()[entry.id]}><p class="release-catalog-detail" role="status">Operation in progress.</p></Show>
              <Show when={unknownRows()[entry.id]}>
                <p class="release-catalog-detail top-error" role="alert">The result is unknown because the response was lost. Check the current status before retrying.</p>
              </Show>
              <Show when={errors()[entry.id]}><p class="release-catalog-detail top-error" role="alert">{errors()[entry.id]}</p></Show>
            </article>
          )}</For>
        </div>
      </Show>
    </section>
    <style>{`
      .release-catalog-toolbar, .release-catalog-filters, .release-catalog-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }
      .release-catalog-toolbar { align-items: center; margin: 12px 0; }
      .release-catalog-search {
        display: flex;
        align-items: center;
        flex: 1;
        min-width: 0;
        gap: 8px;
        min-height: 36px;
        padding: 0 10px;
        border: 1px solid var(--border-default);
        border-radius: 8px;
        color: var(--text-secondary);
        font-size: 13px;
      }
      .release-catalog-search:focus-within { outline: 2px solid var(--text-primary); outline-offset: 1px; }
      .release-catalog-search input {
        width: 100%;
        border: 0;
        padding: 0;
        background: transparent;
        color: var(--text-primary);
        font: inherit;
        outline: none;
      }
      .release-catalog-toolbar > .ui-button { min-height: 36px; }
      .release-catalog-toolbar p { margin: 0; align-self: center; color: var(--text-secondary); }
      .release-catalog-filters {
        flex-wrap: nowrap;
        gap: 6px;
        margin: 12px 0;
        padding: 2px;
        overflow-x: auto;
        scrollbar-width: none;
      }
      .release-catalog-filters button { flex-shrink: 0; text-transform: capitalize; }
      .release-catalog-filters button, .release-catalog-badge {
        border: 1px solid var(--border-default);
        border-radius: 999px;
        font-family: inherit;
        font-size: 0.8rem;
        font-weight: 600;
        padding: 4px 10px;
      }
      .release-catalog-filters button {
        background: var(--bg-base);
        color: var(--text-secondary);
        padding: 3px 8px;
        font-size: 0.75rem;
        white-space: nowrap;
        cursor: pointer;
      }
      .release-catalog-filters button:hover { background: var(--bg-raised); }
      .release-catalog-filters button { min-height: 28px; }
      .release-catalog-filters button:focus-visible, .release-catalog-title:focus-visible {
        outline: 2px solid var(--text-primary);
        outline-offset: 2px;
      }
      .release-catalog-filters button[aria-pressed="true"] {
        border-color: var(--text-primary);
        background: var(--bg-surface);
        color: var(--text-primary);
      }
      .release-catalog-row + .release-catalog-row { border-top: 1px solid var(--border-default); }
      .release-catalog-row > .top-row { border-bottom: 0; }
      .release-catalog-title {
        align-self: start;
        border: 0;
        padding: 0;
        background: none;
        color: var(--text-primary);
        font: inherit;
        font-weight: 600;
        text-align: left;
        cursor: pointer;
      }
      .release-catalog-title:hover, .release-catalog-title[aria-expanded="true"] { text-decoration: underline; }
      .release-catalog-actions { align-items: center; }
      .release-catalog .top-sub { font-variant-numeric: tabular-nums; }
      .release-catalog-badge { background: var(--bg-raised); color: var(--text-secondary); }
      .release-catalog-badge[data-state="installed"] {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 0 2px;
        border: 0;
        background: transparent;
        color: var(--text-secondary);
      }
      .release-catalog-badge[data-state="installed"] .lucide { color: var(--success, var(--done)); }
      .release-catalog-badge[data-state="updated"] {
        background: color-mix(in srgb, var(--tone-user) 15%, var(--bg-raised));
        color: var(--text-primary);
      }
      .release-catalog-badge[data-state="update"] {
        background: color-mix(in srgb, var(--tone-live) 18%, var(--bg-raised));
        color: var(--text-primary);
      }
      .release-catalog-detail { margin: 0; padding: 0 18px 12px; color: var(--text-secondary); font-size: 0.875rem; }
      .release-catalog-detail.top-error { color: var(--tone-error); }
      .release-catalog-detail p { margin: 0 0 6px; max-width: 70ch; text-wrap: pretty; }
      .release-catalog-detail a { color: var(--text-primary); text-decoration: underline; }
      .release-catalog-runtime { margin-top: 12px; max-width: 36rem; overflow-wrap: anywhere; }
      .release-catalog-runtime-form { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: 8px; }
      .release-catalog-runtime [role="status"]:not(:empty) { margin-top: 6px; }
      @media (max-width: 480px) {
        .release-catalog-runtime-form { grid-template-columns: minmax(0, 1fr); }
      }
      @media (max-width: 680px) {
        .release-catalog-row > .top-row { flex-wrap: wrap; }
        .release-catalog-actions { width: calc(100% - 48px); margin-left: 48px; }
        .release-catalog-actions .ui-button { margin-left: auto; }
        .release-catalog .ui-button { min-height: 40px; }
      }
    `}</style>
  </Show>;
}
