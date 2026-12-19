import { useLocation } from "@solidjs/router";
import { createComputed, createSignal, onCleanup, untrack } from "solid-js";
import { THIS_COMPUTER_GATEWAY, type ArtifactItem } from "@mage/shared/types";
import { fetchAgents } from "../api/agents";
import { apiFetch } from "../api/core";
import { fetchGatewayList, gatewayApiPath, gatewayKey, rawAgentId, type GatewayList, type GatewayName } from "../api/gateway";
import type { Agent } from "../api/types";
import type { ArtifactsScope, ArtifactSource } from "./artifacts-scope";

export type LocatedArtifact = { key: string; gateway: GatewayName; item: ArtifactItem };
type GatewayArtifacts = { state: "loading" | "ready" | "failed"; items: LocatedArtifact[]; retrying?: boolean };
export type ArtifactSourceRow = { key: string; id: string; label: string; gateway: GatewayName; avatar?: Agent["avatar"]; count: number };
type Directory = GatewayList | { state: "loading" | "failed" };

async function fetchAll(gateway: GatewayName, signal: AbortSignal) {
  const items = new Map<string, LocatedArtifact>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ limit: "200" });
    if (cursor) params.set("cursor", cursor);
    const response = await apiFetch(gatewayApiPath(gateway, `/api/artifacts?${params}`), { signal });
    if (!response.ok) throw new Error("Couldn't load artifacts");
    const page: { items: ArtifactItem[]; nextCursor: string | null } = await response.json();
    for (const item of page.items) {
      const key = gatewayKey(gateway, item.id);
      items.set(key, { key, gateway, item });
    }
    cursor = page.nextCursor;
    if (cursor !== null) {
      if (cursors.has(cursor)) throw new Error("Repeated artifacts cursor");
      cursors.add(cursor);
    }
  } while (cursor !== null);
  return [...items.values()];
}

export function sourceMatches({ gateway, item }: LocatedArtifact, source?: ArtifactSource) {
  if (!source) return true;
  return source.kind === "room"
    ? item.kind === "room-file" && item.roomId === source.id && gateway === source.gateway
    : item.kind !== "room-file" && item.agentId === source.id;
}

export function createArtifactsList() {
  const [directory, setDirectory] = createSignal<Directory>({ state: "loading" });
  const [agents, setAgents] = createSignal(new Map<string, Agent>());
  const [entries, setEntries] = createSignal(new Map<GatewayName, GatewayArtifacts>());
  let directoryRequest: Promise<void> | undefined;
  let agentsRequest: Promise<void> | undefined;
  const clients = new Set<Set<GatewayName>>();
  const requests = new Map<GatewayName, { controller: AbortController; previous?: GatewayArtifacts }>();
  const setEntry = (gateway: GatewayName, entry: GatewayArtifacts) =>
    setEntries((previous) => new Map(previous).set(gateway, entry));

  const names = () => {
    const current = directory();
    return current.state === "ready" ? current.names : [];
  };

  function readNames(retry = false) {
    if (directoryRequest || (!retry && directory().state !== "loading")) return;
    if (directory().state === "failed") setDirectory({ state: "loading" });
    directoryRequest = fetchGatewayList(AbortSignal.timeout(15_000))
      .then(setDirectory, () => setDirectory({ state: "failed" }))
      .then(() => { directoryRequest = undefined; });
  }

  function gateways(scope: GatewayName): GatewayName[] {
    if (scope === THIS_COMPUTER_GATEWAY) return [undefined];
    if (!scope) return [undefined, ...names()];
    return names().includes(scope) ? [scope] : [];
  }

  function read(scope: GatewayName) {
    const hosts = gateways(scope).map((gateway) => ({ gateway, ...entries().get(gateway) }));
    const current = directory();
    const waiting = scope !== THIS_COMPUTER_GATEWAY && current.state === "loading";
    return {
      items: hosts.flatMap((host) => host.items ?? [])
        .sort((a, b) => b.item.createdAt - a.item.createdAt || a.key.localeCompare(b.key)),
      failed: hosts.filter((host) => host.state === "failed" || host.retrying),
      loading: waiting || hosts.some((host) => !host.state || host.state === "loading"),
      complete: !waiting && hosts.length > 0 && hosts.every((host) => host.state === "ready"),
    };
  }

  async function refresh(gateway: GatewayName) {
    const superseded = requests.get(gateway);
    superseded?.controller.abort();
    const previous = superseded ? superseded.previous : untrack(entries).get(gateway);
    const controller = new AbortController();
    const request = { controller, previous };
    requests.set(gateway, request);
    const items = previous?.items ?? [];
    setEntry(gateway, { state: "loading", items, retrying: previous?.state === "failed" });
    try {
      const result = await fetchAll(gateway, AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]));
      if (!controller.signal.aborted) setEntry(gateway, { state: "ready", items: result });
    } catch {
      if (!controller.signal.aborted) setEntry(gateway, { state: "failed", items });
    } finally {
      if (requests.get(gateway) === request) requests.delete(gateway);
    }
  }

  function cancelUnused(gateway: GatewayName) {
    if ([...clients].some((client) => client.has(gateway))) return;
    const pending = requests.get(gateway);
    if (!pending) return;
    pending.controller.abort();
    requests.delete(gateway);
    if (pending.previous) setEntry(gateway, pending.previous);
    else setEntries((current) => {
      const next = new Map(current);
      next.delete(gateway);
      return next;
    });
  }

  function load(scope: GatewayName) {
    readNames(true);
    agentsRequest ??= fetchAgents().then(
      (result) => { setAgents(new Map(result.map((agent) => [agent.id, agent]))); },
      () => undefined,
    ).finally(() => { agentsRequest = undefined; });
    const joined = new Set<GatewayName>();
    clients.add(joined);
    onCleanup(() => {
      clients.delete(joined);
      for (const gateway of joined) cancelUnused(gateway);
    });
    createComputed(() => {
      const wanted = new Set(gateways(scope));
      for (const gateway of joined) {
        if (wanted.has(gateway)) continue;
        joined.delete(gateway);
        cancelUnused(gateway);
      }
      for (const gateway of wanted) {
        if (joined.has(gateway)) continue;
        joined.add(gateway);
        if (!requests.has(gateway)) void refresh(gateway);
      }
    });
    return { refresh: (gateway: GatewayName) => joined.has(gateway) ? refresh(gateway) : undefined };
  }

  function describe(row: LocatedArtifact): ArtifactSourceRow {
    const { gateway, item } = row;
    if (item.kind === "room-file") return {
      key: gatewayKey(gateway, item.roomId), gateway, id: item.roomId, label: item.roomName, count: 0,
    };
    const agent = agents().get(item.agentId);
    return {
      key: gatewayKey(gateway, item.agentId), gateway, id: item.agentId,
      label: agent?.name || rawAgentId(item.agentId, gateway), avatar: agent?.avatar, count: 0,
    };
  }

  function filter(rows: LocatedArtifact[], scope: ArtifactsScope, search = "") {
    const query = search.trim().toLowerCase();
    const counts = { all: 0, file: 0, app: 0, "room-file": 0 };
    const agents = new Map<string, ArtifactSourceRow>();
    const rooms = new Map<string, ArtifactSourceRow>();
    const items: LocatedArtifact[] = [];
    for (const row of rows) {
      const { item } = row;
      const group = item.kind === "room-file" ? rooms : agents;
      const source = describe(row);
      const existing = group.get(source.key) ?? source;
      group.set(source.key, existing);
      const typeMatches = !scope.type || scope.type === item.kind;
      if (typeMatches) existing.count++;
      if (!sourceMatches(row, scope.source)) continue;
      counts.all++;
      counts[item.kind]++;
      if (!typeMatches) continue;
      const terms = item.kind === "app" ? [item.server, item.tool] : [item.filename];
      const thread = item.kind === "room-file" ? undefined : item.threadTitle;
      if (!query || [item.title, source.label, thread, ...terms].some((term) => term?.toLowerCase().includes(query))) items.push(row);
    }
    const sorted = (group: Map<string, ArtifactSourceRow>) => [...group.values()].sort((a, b) =>
      a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
    return { items, counts, agents: sorted(agents), rooms: sorted(rooms) };
  }

  return { load, read, names, directory, readNames, describe, filter };
}

const lists = new WeakMap<object, ReturnType<typeof createArtifactsList>>();

export function useArtifactsList() {
  const location = useLocation();
  let list = lists.get(location);
  if (!list) {
    list = createArtifactsList();
    lists.set(location, list);
  }
  return list;
}
