import { AgentAvatarFill } from "../AgentAvatarFill";
import { UserAvatar } from "../UserAvatar";
import type { RoomAgentProfile } from "../../lib/room-agents";
import "./rooms.css";

/** A round agent avatar of a given size, for every place an agent appears in a room. */
export function RoomAgentAvatar(props: { agent: Pick<RoomAgentProfile, "wireId" | "avatar">; size: number; class?: string }) {
  return <span class={"room-agent-avatar" + (props.class ? " " + props.class : "")} aria-hidden="true"
    style={{ "--av": props.size + "px" }}>
    <AgentAvatarFill avatar={props.agent.avatar} agentId={props.agent.wireId} draggable={false} />
  </span>;
}

/** Overlapping faces, as the header Room pill and the New room selection show them. */
export function RoomFaces(props: { children: import("solid-js").JSX.Element; class?: string }) {
  return <span class={"room-faces" + (props.class ? " " + props.class : "")}>{props.children}</span>;
}

const personColors = ["#0f766e", "#c2410c", "#7c3aed", "#be185d", "#1d4ed8", "#4d7c0f", "#b45309", "#0e7490"];

/** A person's photo, or white initials on a stable colour from their name. */
export function RoomPersonAvatar(props: { name: string; image?: string | null; local?: boolean; size: number; class?: string }) {
  const color = () => {
    let hash = 0;
    for (const char of props.name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return personColors[hash % personColors.length];
  };
  return <span class={"room-person-face" + (props.class ? " " + props.class : "")} style={{ "--av": props.size + "px", "--face": props.local ? "var(--bg-raised)" : color() }}>
    <UserAvatar name={props.name} image={props.image} iconFallback={props.local} class={props.local ? "room-person-face-fill room-local-face" : "room-person-face-fill"} />
  </span>;
}
