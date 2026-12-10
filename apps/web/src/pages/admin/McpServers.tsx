import { For, Show, createComputed, createMemo, createResource, createSignal, onCleanup } from "solid-js";
import {
  addMcpCatalogServer,
  fetchMcpCatalog,
  mcpDisplayName,
  removeMcpCatalogServer,
  iconRefreshOutcome,
  refreshMcpCatalogIcon,
  updateMcpCatalogServer,
  type McpCatalogServer,
} from "../../api/mcp-servers";
import { McpIcon, MCP_EXTENSION_STYLES } from "../../components/McpExtensionCard";
import { Button } from "../../components/ui/Button";
import { gatewayKey } from "../../api/gateway";
import { AddMcpServerDialog } from "./AddMcpServerDialog";
import { ExtensionSettings, useExtensionSettings } from "./ExtensionSettings";
import { createResourceKey } from "../../lib/resource-key";

const message = (cause: unknown, fallback: string) => (cause instanceof Error && cause.message ? cause.message : fallback);

export default function AdminMcpServersPage() {
  const settings = useExtensionSettings();
  const { choice, gateway, requester, canWrite, known: capabilityKnown } = settings;
  const mcpOn = () => capabilityKnown() && requester().isExtensionEnabled("mcp");
  const mcpOff = () => capabilityKnown() && !requester().isExtensionEnabled("mcp");
  const [busy, setBusy] = createSignal(false);
  const [result, { mutate, refetch }] = createResource(
    createResourceKey(() => mcpOn() && (!settings.visibility() || busy()) ? { gateway: gateway() } : null),
    async (key): Promise<{ key: string; servers: McpCatalogServer[] }> => ({ key: gatewayKey(key.gateway), servers: await fetchMcpCatalog(key.gateway) })
  );
  // The catalog of another gateway is never current data. Server names repeat across gateways.
  const servers = createMemo<McpCatalogServer[] | undefined>(() => {
    if (result.error || !choice.ready() || !mcpOn()) return undefined;
    // `latest` keeps the last data while a read runs, and it does not suspend the page.
    const value = result.latest;
    return value?.key === gatewayKey(gateway()) ? value.servers : undefined;
  });
  const [error, setError] = createSignal<string>();
  const [addOpen, setAddOpen] = createSignal(false);
  const [editing, setEditing] = createSignal<string>();
  const [editName, setEditName] = createSignal("");
  const [editDescription, setEditDescription] = createSignal("");
  const [confirming, setConfirming] = createSignal<string>();
  const [iconResults, setIconResults] = createSignal<Record<string, { busy?: boolean; message?: string; error?: string }>>({});
  // After an uncertain write error the list read failed too. Another write stays off until a read works.
  const [listUnknown, setListUnknown] = createSignal(false);
  // Each visit to a gateway has its own number. An answer of an older visit, also one of the same gateway,
  // changes nothing. The page closing ends the visit too. A visit change also drops the forms and the open
  // dialogs, so no draft or confirmation reaches another gateway.
  let visit = 0;
  const iconAttempts = new Map<string, number>();
  createComputed(() => {
    void choice.chosen();
    void gateway();
    visit++;
    iconAttempts.clear();
    setError(undefined);
    setBusy(false);
    setAddOpen(false);
    setEditing(undefined);
    setConfirming(undefined);
    setIconResults({});
    setListUnknown(false);
  });
  createComputed(() => {
    if (!mcpOn() || settings.visibility()) setAddOpen(false);
  });
  onCleanup(() => { visit++; });

  /** Reads the list of the exact gateway again. A failed read keeps the unknown state. */
  const settleList = async (live: () => boolean) => {
    if (!live()) return;
    try { await refetch(); } catch { /* The error state of the resource tells the result. */ }
    if (live()) setListUnknown(Boolean(result.error));
  };
  const retryRead = async () => {
    const mine = visit;
    const live = () => visit === mine;
    setBusy(true);
    await settleList(live);
    if (live()) setBusy(false);
  };

  const refreshIcon = async (server: McpCatalogServer) => {
    if (!canWrite() || !choice.ready()) return;
    const host = gateway();
    const mine = visit;
    const key = server.name;
    const attempt = (iconAttempts.get(key) ?? 0) + 1;
    iconAttempts.set(key, attempt);
    const live = () => visit === mine && iconAttempts.get(key) === attempt;
    setIconResults((results) => ({ ...results, [key]: { busy: true } }));
    try {
      const outcome = await refreshMcpCatalogIcon(key, host);
      if (!live()) return;
      mutate((value) => value && value.key === gatewayKey(host) ? { ...value, servers: value.servers.map((item) => item.name === key ? { ...item, iconUrl: outcome.server.iconUrl } : item) } : value);
      setIconResults((results) => ({ ...results, [key]: iconRefreshOutcome(outcome, "This server needs sign-in; its own icon is captured the next time an agent connects.") }));
    } catch (cause) {
      // Any failed answer leaves the outcome uncertain: the browser deadline, the relay answer
      // `502 gateway_offline` after its own 30 second deadline, and a refusal that follows a commit all look alike.
      // The page reads the same catalog before another change, and keeps the catalog controls off during that read.
      if (attempt === iconAttempts.get(key) && visit === mine) setIconResults((results) => ({ ...results, [key]: { error: message(cause, "Failed to refresh MCP server icon.") } }));
      if (visit !== mine) return;
      setBusy(true);
      await settleList(() => visit === mine);
      if (visit === mine) setBusy(false);
    }
  };

  /** Runs one write for the gateway that is shown now. `uncertain` writes read the list again after an error. */
  async function run(action: (host: string | undefined, live: () => boolean) => Promise<void>, fallback: string, uncertain = true) {
    if (!choice.ready() || !canWrite() || listUnknown() || busy()) return;
    const host = gateway();
    const mine = visit;
    const live = () => visit === mine;
    setBusy(true);
    setError(undefined);
    let failed = false;
    try { await action(host, live); }
    catch (cause) { failed = true; if (live()) setError(message(cause, fallback)); }
    // The remote can apply a write before its answer fails, so the list settles before another write.
    if (failed && uncertain) await settleList(live);
    if (live()) setBusy(false);
  }

  const add = (draft: { url: string; displayName: string; description: string }) => {
    void run(async (host, live) => {
      await addMcpCatalogServer(draft, host);
      if (!live()) return;
      setAddOpen(false);
      await settleList(live);
    }, "Failed to add MCP server.");
  };
  const startEdit = (server: McpCatalogServer) => {
    setEditing(server.name);
    setEditName(server.displayName ?? "");
    setEditDescription(server.description ?? "");
  };
  const saveEdit = (server: McpCatalogServer) => run(async (host, live) => {
    const saved = await updateMcpCatalogServer(server.name, { displayName: editName(), description: editDescription() }, host);
    if (!live()) return;
    mutate((value) => value && value.key === gatewayKey(host) ? { ...value, servers: value.servers.map((item) => (item.name === server.name ? { ...item, displayName: saved.displayName, description: saved.description } : item)) } : value);
    setEditing(undefined);
  }, "Failed to save MCP server.");
  const remove = (server: McpCatalogServer) => run(async (host, live) => {
    await removeMcpCatalogServer(server.name, host);
    if (!live()) return;
    mutate((value) => value && value.key === gatewayKey(host) ? { ...value, servers: value.servers.filter((item) => item.name !== server.name) } : value);
    setConfirming(undefined);
  }, "Failed to remove MCP server.");

  const writeOff = () => busy() || !canWrite() || listUnknown();
  const dialogOpen = () => addOpen() && mcpOn() && !settings.visibility();
  const closeAdd = () => { setAddOpen(false); setError(undefined); };
  const addButton = () => (
    <Button variant="primary" icon="fa-solid fa-plus" disabled={writeOff()} onClick={() => {
      setError(undefined);
      setAddOpen(true);
    }}>Add server</Button>
  );

  return (
    <ExtensionSettings kind="mcp" settings={settings}>
      <Show when={!settings.visibility()}>
        <Show when={mcpOff()}>
          <p class="mcps-empty" role="status">The MCP extension is not installed on this gateway.</p>
        </Show>
        <Show when={mcpOn() && servers()?.length !== 0}>
          <div class="mcps-toolbar">
            <Show when={servers()}>{(list) => <span>{list().length} shared {list().length === 1 ? "server" : "servers"}</span>}</Show>
            {addButton()}
          </div>
        </Show>
        <Show when={!dialogOpen() && error()}>{(text) => <p class="mcps-error" role="alert">{text()}</p>}</Show>
        <Show when={!dialogOpen() && listUnknown()}>
          <p class="mcps-error" role="alert">The server list could not be read after the error, and the change may have happened. Read the list before you change it again. <button type="button" disabled={busy()} onClick={() => void retryRead()}>Read list</button></p>
        </Show>
        <Show when={choice.ready() && result.error}><p class="mcps-error" role="alert">{message(result.error, "Failed to load MCP servers.")}</p></Show>
        <Show when={servers()} fallback={<Show when={choice.selection().state === "loading" || (choice.ready() && result.loading)}><div class="mcps-empty">Loading…</div></Show>}>
          {(list) => (
            <Show when={list().length > 0} fallback={<div class="mcps-empty mcps-empty-list"><p>No shared MCP servers yet.</p>{addButton()}</div>}>
              <For each={list()}>
                {(server) => (
                  <div class="mcps-row" data-server={server.name}>
                    <McpIcon src={server.iconUrl} plug />
                    <div class="mcps-info">
                      <Show when={editing() === server.name} fallback={
                        <>
                          <span class="mcps-name">{mcpDisplayName(server.name, server.displayName)}</span>
                          <span class="mcps-sub">{server.url}</span>
                          <Show when={server.description}>{(text) => <span class="mcps-sub">{text()}</span>}</Show>
                        </>
                      }>
                        <input type="text" maxLength={100} aria-label={`Name for ${server.name}`} placeholder="Display name, e.g. Atlassian" value={editName()} onInput={(event) => setEditName(event.currentTarget.value)} />
                        <input type="text" maxLength={500} aria-label={`Description for ${server.name}`} placeholder="What this server gives agents access to" value={editDescription()} onInput={(event) => setEditDescription(event.currentTarget.value)} />
                      </Show>
                    </div>
                    <div class="mcps-actions">
                      <Show when={confirming() === server.name} fallback={
                        <Show when={editing() === server.name} fallback={
                          <>
                            <button type="button" disabled={writeOff() || iconResults()[server.name]?.busy} onClick={() => void refreshIcon(server)}>{iconResults()[server.name]?.busy ? "Refreshing…" : "Refresh icon"}</button>
                            <button type="button" disabled={writeOff()} onClick={() => startEdit(server)}>Edit</button>
                            <button type="button" disabled={writeOff()} onClick={() => setConfirming(server.name)}>Remove</button>
                          </>
                        }>
                          <button type="button" disabled={writeOff()} onClick={() => void saveEdit(server)}>Save</button>
                          <button type="button" disabled={busy()} onClick={() => setEditing(undefined)}>Cancel</button>
                        </Show>
                      }>
                        <span role="alert" class="mcps-sub">Remove for every agent{gateway() !== undefined ? ` on ${gateway()}` : ""}?</span>
                        <button type="button" disabled={writeOff()} onClick={() => void remove(server)}>Confirm remove</button>
                        <button type="button" disabled={busy()} onClick={() => setConfirming(undefined)}>Cancel</button>
                      </Show>
                    </div>
                    <Show when={iconResults()[server.name]?.message}>{(text) => <span class="mcps-sub" role="status">{text()}</span>}</Show>
                    <Show when={iconResults()[server.name]?.error}>{(text) => <span class="mcps-error" role="alert">{text()}</span>}</Show>
                  </div>
                )}
              </For>
            </Show>
          )}
        </Show>
        <Show when={dialogOpen()}>
          <AddMcpServerDialog singleUser={settings.singleUser()} where={settings.where()} busy={busy()} disabled={writeOff()} error={error()}
            listUnknown={listUnknown()} recovery={() => void retryRead()} onClose={closeAdd} onAdd={add} />
        </Show>
        <style>{MCP_EXTENSION_STYLES}</style>
      </Show>
    </ExtensionSettings>
  );
}
