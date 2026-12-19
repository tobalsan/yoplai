import { batch, createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js";
import { releaseCatalogChanged } from "../../api/release-catalog";
import { onOAuthReturn } from "../../lib/oauth-popup";
import { normalizeMcpServerUrl } from "@mage/shared/mcp-url";
import { detailsPath, fetchAgentExtensions, patchAgentExtension, type ExtensionCatalogEntry } from "../../api/extensions";
import { gatewayKey, qualifyAgentRoute, type GatewayName } from "../../api/gateway";
import { fetchMcpServersFast, mcpDisplayName, setSharedMcpServer, type McpServerList } from "../../api/mcp-servers";
import { EMPTY_TOP_EXTENSIONS, fetchTopExtensions, type TopExtensions } from "../../api/top-extensions";
import { missingChannelSettings } from "../../lib/auto-form-schema";
import type { Requester } from "../../lib/requester";

type Logo = { src?: string; glyph: "puzzle" | "mcp" | "calendar-clock" | "webhook" };
type Toggle = { disabled?: string; busy?: boolean; error?: string };
export type ExtensionRow = {
  id: string;
  kind: "extension" | "mcp" | "scheduler" | "webhooks";
  name: string;
  logo: Logo;
  status: string;
  on: boolean;
  href: string;
  panel?: "jobs" | "webhooks";
  toggle?: Toggle;
};
type AccountNotice = {
  key: string;
  name: string;
  logo: Logo;
  message: string;
  label: "Connect" | "Reconnect";
  href: string;
};
type PendingToggle = { next: boolean; busy: boolean; error?: string };
export type ExtensionSnapshot = {
  catalog: ExtensionCatalogEntry[];
  mcp?: McpServerList;
  top: TopExtensions;
};
export const extensionRowKey = (row: Pick<ExtensionRow, "kind" | "id">) => row.kind + ":" + row.id;

function isSetUp(ext: ExtensionCatalogEntry) {
  if (ext.teamOnly) return false;
  if (ext.oauth) return !!ext.oauthConnected;
  if (ext.tier === "toggle-only") return false;
  return ext.requiredSecrets?.some((field) => ext.configValues?.[field] != null) ||
    ((ext.requiredSecrets?.length ?? 0) > 0 && (ext.personalSecretFields?.length ?? 0) > 0);
}

export function deriveAgentExtensions(input: ExtensionSnapshot & {
  agentId: string;
  gateway: GatewayName;
  requester?: Pick<Requester, "ready" | "unknown" | "multiUser" | "isSuperadmin" | "isExtensionEnabled">;
  changes?: ReadonlyMap<string, PendingToggle>;
}) {
  const { agentId, gateway, catalog, mcp, top, requester, changes } = input;
  const agentPath = `/agents/${encodeURIComponent(agentId)}`;
  const notices: AccountNotice[] = [];
  const sorted: { top: boolean; row: ExtensionRow }[] = [];
  const loads = (id: string) => requester?.isExtensionEnabled(id) === true;
  const hideSystem = !requester?.isSuperadmin && (requester?.multiUser || requester?.unknown);
  const permission = (allowed?: boolean) => !requester?.ready || requester.unknown
    ? "Could not read your permissions on this gateway"
    : requester.multiUser && allowed === false ? "Ask an agent manager" : undefined;

  const addNotice = (key: string, name: string, logo: Logo, href: string, reconnect: boolean) => {
    notices.push({
      key, name, logo, href,
      message: `${name} needs ${reconnect ? "you to reconnect" : "your account"}.`,
      label: reconnect ? "Reconnect" : "Connect",
    });
  };

  for (const ext of catalog) {
    if (ext.id === "mcp" || ext.id === "webhooks" || (hideSystem && top.system?.extensions?.includes(ext.id))) continue;
    const key = extensionRowKey({ kind: "extension", id: ext.id });
    const change = changes?.get(key);
    if (!ext.enabled && !isSetUp(ext) && !change) continue;
    const name = ext.displayName;
    const logo: Logo = { src: ext.iconDataUri, glyph: "puzzle" };
    const details = detailsPath(agentId, ext.id);
    if (ext.oauth && ext.enabled && !ext.oauthConnected) {
      addNotice(key, name, logo, details, false);
      continue;
    }
    const on = change?.busy ? change.next : ext.enabled;
    const href = ext.tier === "bespoke-route" && ext.configRoutePath && loads(ext.id)
      ? qualifyAgentRoute(ext.configRoutePath, agentId, gateway) ?? details : details;
    const disabled = ext.managedAtRoot && !ext.teamOnly
      ? "Configured in agent.yaml — edit the file to change." : permission(ext.canConfigureTeam);
    sorted.push({ top: top.extensions?.includes(ext.id) === true, row: {
      id: ext.id, kind: "extension", name, logo, on, href,
      status: !on ? "Off" : ext.configured === false
        ? (ext.teamOnly ? missingChannelSettings(ext) : "Needs configuration") : ext.description,
      toggle: ext.oauth ? undefined : { disabled, busy: change?.busy, error: change?.error },
    } });
  }

  for (const server of mcp?.servers ?? []) {
    const url = server.url ? normalizeMcpServerUrl(server.url) : null;
    if (hideSystem && url !== null && top.system?.mcp?.includes(url)) continue;
    const key = extensionRowKey({ kind: "mcp", id: server.name });
    const change = changes?.get(key);
    const enabled = !server.shared || server.enabled === true;
    if (!enabled && !change) continue;
    const name = mcpDisplayName(server.name, server.title);
    const logo: Logo = { src: server.iconUrl, glyph: "mcp" };
    const href = `${agentPath}/mcp-servers/${encodeURIComponent(server.name)}`;
    const on = change?.busy ? change.next : enabled;
    if (on && server.auth === "oauth" && server.personalState !== "connected" && server.teamState !== "connected") {
      addNotice(key, name, logo, href, server.personalState === "needs_reconnect" || server.teamState === "needs_reconnect");
      continue;
    }
    sorted.push({ top: url !== null && top.mcp?.includes(url) === true, row: {
      id: server.name, kind: "mcp", name, logo, on, href,
      status: on ? server.description ?? server.url ?? "Local MCP server" : "Off",
      toggle: server.shared ? { disabled: permission(mcp?.canConfigureTeam), busy: change?.busy, error: change?.error } : undefined,
    } });
  }

  const rows = sorted.sort((a, b) => Number(b.top) - Number(a.top) ||
    a.row.name.localeCompare(b.row.name, undefined, { sensitivity: "base" })).map(({ row }) => row);
  if (loads("scheduler") && !(hideSystem && top.system?.extensions?.includes("scheduler"))) {
    rows.push({ id: "scheduler", kind: "scheduler", name: "Scheduler", logo: { glyph: "calendar-clock" },
      status: "Runs scheduled jobs", on: true, href: `${agentPath}/edit?tab=schedules`, panel: "jobs" });
  }
  const webhooks = catalog.find((ext) => ext.id === "webhooks");
  if (webhooks && loads("webhooks") && !(hideSystem && top.system?.extensions?.includes("webhooks"))) {
    rows.push({ id: "webhooks", kind: "webhooks", name: webhooks.displayName,
      logo: { src: webhooks.iconDataUri, glyph: "webhook" }, status: webhooks.description, on: true,
      href: detailsPath(agentId, "webhooks"), panel: "webhooks" });
  }
  const attention = notices.length > 1 ? `${notices.length} extensions need your account` : notices[0]?.message.slice(0, -1);
  return { rows, notices, attention, onCount: rows.filter((row) => row.on).length };
}

export function createAgentExtensions(
  agentId: Accessor<string | undefined>,
  gateway: Accessor<GatewayName>,
  requester: Accessor<Requester>,
) {
  const target = createMemo(() => {
    const id = agentId();
    return id ? { id, gateway: gateway() } : undefined;
  });
  const canRead = () => requester().ready || requester().unknown;
  const loadsMcp = () => requester().isExtensionEnabled("mcp");
  const [snapshot, setSnapshot] = createSignal<ExtensionSnapshot>();
  const [loadedTarget, setLoadedTarget] = createSignal<ReturnType<typeof target>>();
  const [failed, setFailed] = createSignal(false);
  const [changes, setChanges] = createSignal<ReadonlyMap<string, PendingToggle>>(new Map());
  let readVersion = 0;
  let disposed = false;
  const writes = new Map<string, { last: Promise<void>; refresh: boolean }>();

  function record(key: string, change: PendingToggle) {
    setChanges((previous) => new Map(previous).set(key, change));
  }

  async function refresh() {
    const current = target();
    if (!current || !canRead() || disposed) return;
    const queue = writes.get(gatewayKey(current.gateway, current.id));
    if (queue) {
      queue.refresh = true;
      return;
    }
    const version = ++readVersion;
    const valid = () => target() === current && version === readVersion;
    setFailed(false);
    try {
      const [catalog, mcp, top] = await Promise.all([
        fetchAgentExtensions(current.id, current.gateway, AbortSignal.timeout(20_000)),
        loadsMcp() ? fetchMcpServersFast(current.id, undefined, current.gateway) : undefined,
        fetchTopExtensions(current.gateway, AbortSignal.timeout(10_000)).catch(() => EMPTY_TOP_EXTENSIONS),
      ]);
      if (!Array.isArray(catalog) || (mcp && !Array.isArray(mcp.servers))) throw new Error("Invalid extensions list");
      if (valid()) batch(() => {
        setSnapshot({ catalog, mcp, top });
        setLoadedTarget(current);
        setChanges(new Map());
      });
    } catch {
      if (valid()) setFailed(true);
    }
  }

  createEffect(on([target, canRead, loadsMcp], ([current], previous) => {
    if (current !== previous?.[0]) {
      setFailed(false);
      setSnapshot(undefined);
      setChanges(new Map());
    }
    void refresh();
  }));
  onCleanup(() => { disposed = true; ++readVersion; });
  onCleanup(onOAuthReturn(() => void refresh()));
  const catalogChanged = (event: Event) => {
    if (event instanceof CustomEvent && (event.detail ?? undefined) === target()?.gateway) void refresh();
  };
  window.addEventListener(releaseCatalogChanged, catalogChanged);
  onCleanup(() => window.removeEventListener(releaseCatalogChanged, catalogChanged));

  const currentSnapshot = () => loadedTarget() === target() ? snapshot() : undefined;
  const model = createMemo(() => {
    const current = target();
    const data = currentSnapshot();
    if (current && data) return deriveAgentExtensions({
      ...data, agentId: current.id, gateway: current.gateway, requester: requester(), changes: changes(),
    });
  });

  function toggle(row: ExtensionRow, next: boolean) {
    const current = target();
    const key = extensionRowKey(row);
    const latest = model()?.rows.find((item) => extensionRowKey(item) === key);
    if (!current || !latest?.toggle || latest.toggle.disabled || latest.toggle.busy || latest.on === next) return;
    ++readVersion;
    record(key, { next, busy: true });
    // Extension writes return the whole catalog. Apply them in request order.
    const scope = gatewayKey(current.gateway, current.id);
    const queue = writes.get(scope) ?? { last: Promise.resolve(), refresh: false };
    writes.set(scope, queue);
    const stillCurrent = () => !disposed && target() === current;
    const save = queue.last.then(async () => {
      try {
        if (row.kind === "mcp") {
          const server = await setSharedMcpServer(current.id, row.id, next, current.gateway);
          if (!stillCurrent()) return;
          setSnapshot((data) => data?.mcp ? { ...data, mcp: { ...data.mcp,
            servers: data.mcp.servers.map((item) => item.name === row.id ? { ...item, ...server, enabled: next } : item),
          } } : data);
        } else {
          const catalog = await patchAgentExtension(current.id, row.id, { enabled: next }, current.gateway, AbortSignal.timeout(20_000));
          if (!Array.isArray(catalog)) throw new Error("Invalid extensions list");
          if (!stillCurrent()) return;
          setSnapshot((data) => data && { ...data, catalog });
        }
        record(key, { next, busy: false });
      } catch (error) {
        if (!stillCurrent()) return;
        const message = error instanceof Error ? error.message : String(error);
        record(key, { next, busy: false, error: `Couldn't turn ${row.name} ${next ? "on" : "off"}: ${message}` });
      }
    }).finally(() => {
      if (queue.last !== save) return;
      writes.delete(scope);
      const nextTarget = target();
      if (queue.refresh && nextTarget && gatewayKey(nextTarget.gateway, nextTarget.id) === scope) void refresh();
    });
    queue.last = save;
  }

  return {
    state: () => failed() ? "error" : currentSnapshot() ? "ready" : "loading",
    rows: () => model()?.rows ?? [],
    notices: () => model()?.notices ?? [],
    onCount: () => model()?.onCount,
    attention: () => model()?.attention,
    refresh,
    toggle,
  };
}
