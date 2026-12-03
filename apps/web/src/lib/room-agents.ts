import { createMemo, createResource } from "solid-js";
import { fetchAgents } from "../api/agents";
import { qualifiedAgentId, rawAgentId } from "../api/gateway";
import { fetchBorrowableRoomAgents, type RoomAgent } from "../api/rooms";
import type { Agent } from "../api/types";

/** A room agent joined with the client's agent list: the room API returns only `{ id, name }`. */
export type RoomAgentProfile = RoomAgent & {
  /** Full wire ID, with the gateway suffix for a remote agent, as the sidebar uses. */
  wireId: string;
  avatar?: string;
  role?: string;
};

let shared: { at: number; agents: Promise<Agent[]> } | undefined;

/** One agent list read shared by every room view, refreshed at most every 30 seconds. */
export function readRoomDirectory(force = false): Promise<Agent[]> {
  if (force || !shared || Date.now() - shared.at > 30_000) {
    const agents = fetchAgents().then((items) => Array.isArray(items) ? items : [], () => {
      shared = undefined;
      return [];
    });
    shared = { at: Date.now(), agents };
  }
  return shared.agents;
}

export function agentRole(agent?: Pick<Agent, "role" | "description">) {
  return agent?.role?.trim() || agent?.description?.trim() || undefined;
}

export function joinRoomAgent(agent: RoomAgent, gateway: string | undefined, agents: readonly Agent[]): RoomAgentProfile {
  const wireId = qualifiedAgentId(agent.id, gateway);
  const match = agents.find((item) => item.id === wireId);
  return { ...agent, name: agent.name || match?.name || agent.id, wireId, avatar: agent.borrowed ? agent.avatar ?? match?.avatar : match?.avatar ?? agent.avatar, role: agentRole(match) ?? agent.description?.trim() };
}

/** Agents of one gateway, with raw room IDs, as pickers offer them. */
export function gatewayAgents(gateway: string | undefined, agents: readonly Agent[]): RoomAgentProfile[] {
  return agents.filter((agent) => (agent.gateway || undefined) === gateway).map((agent) => ({
    id: rawAgentId(agent.id, gateway),
    name: agent.name, wireId: agent.id, avatar: agent.avatar, role: agentRole(agent),
  }));
}

export function createRoomDirectory(gateway: () => string | undefined) {
  const [agents, { refetch }] = createResource(() => readRoomDirectory(), { initialValue: [] });
  const list = () => agents.error ? [] : agents.latest;
  const byWire = createMemo(() => new Map(list().map((agent) => [agent.id, agent])));
  return {
    profile(agent: RoomAgent): RoomAgentProfile {
      const match = byWire().get(qualifiedAgentId(agent.id, gateway()));
      return joinRoomAgent(agent, gateway(), match ? [match] : []);
    },
    available: () => gatewayAgents(gateway(), list()),
    loading: () => agents.loading,
    refresh: () => refetch(),
  };
}

/** Empty string selects the local gateway. False keeps the picker inactive. */
export function createBorrowableRoomAgents(gateway: () => string | false) {
  const [results] = createResource(gateway, async (source) => ({
    source,
    items: (await fetchBorrowableRoomAgents(source || undefined).catch(() => []))
      .map((agent) => joinRoomAgent(agent, source || undefined, [])),
  }));
  return () => {
    const result = results.latest;
    return result && result.source === gateway() ? result.items : [];
  };
}
