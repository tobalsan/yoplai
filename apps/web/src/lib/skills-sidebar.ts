import type { IconName } from "../components/ui/Icon";
import { useLocation } from "@solidjs/router";
import { createSignal, onCleanup, type Accessor } from "solid-js";
import { qualifiedAgentId, type GatewayName } from "../api/gateway";
import type { SkillGroups, SkillRow } from "../api/skills";
import type { Agent } from "../api/types";

type AgentSkills = { id: string; name: string; rows: SkillRow[] };
type SkillCategoryDetail = Pick<SkillRow, "id" | "kind" | "canManage" | "agentId" | "agentName">;
type SkillVisit = { gateway: GatewayName; add?: SkillAddAction };

export type SkillAddAction = {
  disabled: boolean;
  busy: boolean;
  items: readonly { label: string; icon: IconName; run: () => void }[];
};

export function groupAgentSkills(rows: readonly SkillRow[]) {
  const groups = new Map<string, AgentSkills>();
  for (const row of rows) {
    const id = row.agentId ?? "";
    let group = groups.get(id);
    if (!group) {
      group = { id, name: row.agentName ?? id, rows: [] };
      groups.set(id, group);
    }
    group.rows.push(row);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function skillAgentWireId(id: string, gateway: GatewayName) {
  return id.includes("@") ? id : qualifiedAgentId(id, gateway);
}

/** The relay can qualify the detail's agent ID even when the list uses the gateway's bare ID. */
export function findSkillAgent(groups: readonly AgentSkills[], id: string | undefined, gateway: GatewayName) {
  if (!id) return;
  const wireId = skillAgentWireId(id, gateway);
  return groups.find((agent) => agent.id === id) ?? groups.find((agent) => skillAgentWireId(agent.id, gateway) === wireId);
}

function createSkillsSidebarState() {
  const [lists, setLists] = createSignal(new Map<GatewayName, SkillGroups>());
  const [detail, setDetail] = createSignal<{ gateway: GatewayName; skill: SkillCategoryDetail }>();
  const [agents, setAgents] = createSignal<Agent[]>([]);
  const [gatewayNames, setGatewayNames] = createSignal<readonly string[]>([]);
  const [readVisit, setReadVisit] = createSignal<Accessor<SkillVisit>>();
  return {
    list: (gateway: GatewayName) => lists().get(gateway),
    publishList: (gateway: GatewayName, groups: SkillGroups) => setLists((previous) => new Map(previous).set(gateway, groups)),
    detail: (gateway: GatewayName, id: string) => {
      const current = detail();
      return current?.gateway === gateway && current?.skill.id === id ? current.skill : undefined;
    },
    publishDetail: (gateway: GatewayName, { id, kind, canManage, agentId, agentName }: SkillCategoryDetail) =>
      setDetail({ gateway, skill: { id, kind, canManage, agentId, agentName } }),
    clearDetail: (gateway: GatewayName, id: string) => setDetail((current) =>
      current?.gateway === gateway && current?.skill.id === id ? undefined : current),
    avatar: (wireId: string) => agents().find((agent) => agent.id === wireId)?.avatar,
    publishAgents: setAgents,
    gatewayNames,
    publishGatewayNames: setGatewayNames,
    visit: () => readVisit()?.(),
    publishVisit(read: Accessor<SkillVisit>) {
      setReadVisit(() => read);
      onCleanup(() => setReadVisit((current) => current === read ? undefined : current));
    },
  };
}

const sessions = new WeakMap<object, ReturnType<typeof createSkillsSidebarState>>();

/** The page publishes its successful reads for the shell. Keep them for the lifetime of this app router. */
export function useSkillsSidebarState() {
  const location = useLocation();
  let state = sessions.get(location);
  if (!state) {
    state = createSkillsSidebarState();
    sessions.set(location, state);
  }
  return state;
}
