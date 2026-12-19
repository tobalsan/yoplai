import { Icon } from "../../components/ui/Icon";
import { For, Show, batch, createComputed, createMemo, createResource, createSignal, onCleanup } from "solid-js";
import { createStore } from "solid-js/store";
import { releaseCatalogChanged } from "../../api/release-catalog";
import { gatewayKey, type GatewayName } from "../../api/gateway";
import { fetchAdminTopExtensions, saveTopExtensions, type AdminTopExtensions, type TopExtensions } from "../../api/top-extensions";
import { McpIcon } from "../../components/McpExtensionCard";
import { createResourceKey } from "../../lib/resource-key";
import { ExtensionIcon } from "./ExtensionIcon";

export type VisibilityKind = "extensions" | "mcp";
const options = ["Standard", "Featured", "Hidden"] as const;
type VisibilityOption = typeof options[number];
type Scope = { kind: VisibilityKind; gateway: GatewayName; visitKey: GatewayName; allowed: boolean; enabled: boolean };

// A PUT replaces both flag lists. A second page must read only after the first page's write settles.
const [activeWrites, setActiveWrite] = createStore<Record<string, symbol | undefined>>({});

function useVisibility(scope: Scope) {
  const [ownWrite, setOwnWrite] = createSignal<symbol>();
  const write = () => activeWrites[gatewayKey(scope.gateway)];
  const ownsWrite = () => write() !== undefined && write() === ownWrite();
  const otherWrite = () => write() !== undefined && !ownsWrite();
  const [catalogRevision, setCatalogRevision] = createSignal(0);
  const revision = createMemo((last: number) => write() ? last : catalogRevision(), 0);
  const catalogChanged = (event: Event) => {
    if (scope.enabled && event instanceof CustomEvent && (event.detail ?? undefined) === scope.gateway) {
      setCatalogRevision((value) => value + 1);
    }
  };
  window.addEventListener(releaseCatalogChanged, catalogChanged);
  onCleanup(() => window.removeEventListener(releaseCatalogChanged, catalogChanged));
  const [loaded, { mutate, refetch }] = createResource(
    createResourceKey(() => scope.allowed && !otherWrite() && (scope.enabled || ownsWrite())
      ? { gateway: scope.gateway, revision: String(revision()) } : null),
    async ({ gateway }) => ({ key: gatewayKey(gateway), data: await fetchAdminTopExtensions(gateway) })
  );
  const data = createMemo(() => {
    if (loaded.error || !scope.enabled) return undefined;
    const value = loaded.latest;
    return value?.key === gatewayKey(scope.gateway) ? value.data : undefined;
  });
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [unknown, setUnknown] = createSignal(false);
  let visit = 0;
  createComputed(() => {
    void scope.visitKey;
    void scope.gateway;
    visit++;
    setOwnWrite(undefined);
    setPending(false);
    setError(undefined);
    setUnknown(false);
  });
  onCleanup(() => { visit++; });
  const loading = () => otherWrite() || loaded.loading;
  const disabled = () => pending() || unknown() || loading() || !scope.enabled;
  const kind = () => scope.kind;
  const selected = (value: string): VisibilityOption =>
    data()?.system[kind()].includes(value) ? "Hidden" : data()?.[kind()].includes(value) ? "Featured" : "Standard";

  async function settleRead(live: () => boolean) {
    try { await refetch(); } catch { /* The resource exposes the read failure. */ }
    if (live()) setUnknown(Boolean(loaded.error));
  }

  async function save(value: string, option: VisibilityOption) {
    const current = data();
    if (!current || disabled() || selected(value) === option) return;
    const host = scope.gateway;
    const mine = visit;
    const live = () => visit === mine;
    const flags = (list: string[], include: boolean) => include
      ? list.includes(value) ? list : [...list, value]
      : list.filter((item) => item !== value);
    const next: TopExtensions = {
      extensions: current.extensions,
      mcp: current.mcp,
      [kind()]: flags(current[kind()], option === "Featured"),
      system: { ...current.system, [kind()]: flags(current.system[kind()], option === "Hidden") },
    };
    const lock = Symbol();
    const key = gatewayKey(host);
    batch(() => {
      setOwnWrite(lock);
      setActiveWrite(key, lock);
      setPending(true);
      setError(undefined);
    });
    try {
      const saved = await saveTopExtensions(next, host);
      if (live()) mutate({ key: gatewayKey(host), data: { ...current, ...saved } });
    } catch (cause) {
      // A write can commit before its reply fails. Read this visit's gateway before unlocking.
      if (live()) {
        setError(cause instanceof Error ? cause.message : "Save failed.");
        if (scope.allowed) await settleRead(live);
      }
    } finally {
      batch(() => {
        if (live()) {
          setOwnWrite(undefined);
          setPending(false);
        }
        setActiveWrite(key, undefined);
      });
    }
  }

  async function retryRead() {
    if (pending()) return;
    const mine = visit;
    setPending(true);
    await settleRead(() => visit === mine);
    if (visit === mine) setPending(false);
  }

  return { loaded, loading, data, error, unknown, pending, disabled, selected, save, retryRead };
}

function mcpSource(server: AdminTopExtensions["candidates"]["mcp"][number]) {
  const source = server.source;
  if (!source) return;
  const origin = source.shared ? "Shared"
    : source.agents.length === 1 ? `${source.agents[0]}'s mcp.json` : `${source.agents.length} agents' mcp.json`;
  return `${origin} · used by ${server.agentCount} ${server.agentCount === 1 ? "agent" : "agents"}`;
}

export function Visibility(props: Scope) {
  const view = useVisibility(props);
  const extensions = createMemo(() => view.data()?.candidates.extensions ?? []);
  const control = (key: string, name: string) => (
    <div class="visibility-control" role="radiogroup" aria-label={`Visibility of ${name}`}>
      <For each={options}>{(option) =>
        <button type="button" role="radio" aria-checked={view.selected(key) === option}
          disabled={view.disabled()} onClick={() => void view.save(key, option)}>
          <Show when={option !== "Standard"}><Icon name={option === "Featured" ? "star" : "eye-off"} aria-hidden="true" /></Show>
          {option}
        </button>
      }</For>
    </div>
  );
  const extensionGroup = (title: string, builtIn: boolean) => {
    const rows = createMemo(() => extensions().filter((entry) => (entry.builtIn !== false) === builtIn));
    return (
      <Show when={rows().length}>
        <section aria-label={title}>
          <h2 class="visibility-heading">{title}</h2>
          <For each={rows()}>{(entry) => (
            <div class="top-row visibility-row">
              <ExtensionIcon src={entry.iconDataUri} />
              <div class="top-info"><span class="top-name">{entry.displayName}</span><span class="top-sub">{entry.description}</span></div>
              {control(entry.id, entry.displayName)}
            </div>
          )}</For>
        </section>
      </Show>
    );
  };

  return (
    <Show when={props.enabled}>
      <Show when={view.error()}>{(error) => <p class="top-error" role="alert">{error()}</p>}</Show>
      <Show when={view.unknown()}>
        <p class="top-error" role="alert">The flags could not be read after the error, and the change may have happened. Read the flags before you change them again. <button type="button" disabled={view.pending()} onClick={() => void view.retryRead()}>Read list</button></p>
      </Show>
      <Show when={view.loaded.error}>
        <p class="top-error" role="alert">{view.loaded.error instanceof Error ? view.loaded.error.message : "Failed to load."}</p>
      </Show>
      <Show when={view.data()} fallback={<Show when={view.loading()}><p class="top-empty" role="status">Loading…</p></Show>}>
        {(data) => (
          <Show when={props.kind === "extensions"} fallback={
            <For each={data().candidates.mcp} fallback={<p class="top-empty">No HTTP MCP servers configured.</p>}>{(server) => (
              <div class="top-row visibility-row">
                <McpIcon src={server.iconUrl} plug />
                <div class="top-info">
                  <span class="top-name">{server.displayName}</span>
                  <span class="top-sub">{server.url}</span>
                  <Show when={mcpSource(server)}>{(source) => <span class="visibility-source">{source()}</span>}</Show>
                </div>
                {control(server.url, server.displayName)}
              </div>
            )}</For>
          }>
            <Show when={extensions().length} fallback={<p class="top-empty">No extensions.</p>}>
              {extensionGroup("Built in", true)}
              {extensionGroup("Installed from the catalog", false)}
            </Show>
          </Show>
        )}
      </Show>
    </Show>
  );
}
