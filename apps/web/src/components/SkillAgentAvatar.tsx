import type { GatewayName } from "../api/gateway";
import { skillAgentWireId, useSkillsSidebarState } from "../lib/skills-sidebar";
import { AgentAvatarFill } from "./AgentAvatarFill";
import "./SkillsSidebar.css";

export function SkillAgentAvatar(props: { id: string; gateway?: GatewayName }) {
  const state = useSkillsSidebarState();
  const wireId = () => skillAgentWireId(props.id, props.gateway);
  return <span class="skills-agent-avatar" aria-hidden="true">
    <AgentAvatarFill agentId={wireId()} avatar={state.avatar(wireId())} />
  </span>;
}
