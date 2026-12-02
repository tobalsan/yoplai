import { describe, expect, it } from "vitest";
import type { Agent } from "../api/types";
import { agentRole, gatewayAgents, joinRoomAgent } from "./room-agents";

const agents: Agent[] = [
  { id: "ray", name: "Ray", avatar: "/avatars/ray.webp", description: "Portfolio advisor" },
  { id: "connie@Mac-Studio", name: "Connie", avatar: "🦊", role: "Household admin", description: "Ignored", gateway: "Mac-Studio" },
  { id: "ray@Mac-Studio", name: "Remote Ray", gateway: "Mac-Studio" },
];

describe("room agent join", () => {
  it("joins a local room agent by its raw id", () => {
    expect(joinRoomAgent({ id: "ray", name: "Ray" }, undefined, agents))
      .toEqual({ id: "ray", name: "Ray", wireId: "ray", avatar: "/avatars/ray.webp", role: "Portfolio advisor" });
  });

  it("joins a remote room agent by its full wire id and prefers the role", () => {
    expect(joinRoomAgent({ id: "connie", name: "Connie" }, "Mac-Studio", agents))
      .toEqual({ id: "connie", name: "Connie", wireId: "connie@Mac-Studio", avatar: "🦊", role: "Household admin" });
  });

  it("keeps an agent the client cannot see, with the default avatar id", () => {
    expect(joinRoomAgent({ id: "ghost", name: "" }, "Mac-Studio", agents))
      .toEqual({ id: "ghost", name: "ghost", wireId: "ghost@Mac-Studio", avatar: undefined, role: undefined });
  });

  it("lists one gateway's agents with raw room ids", () => {
    expect(gatewayAgents("Mac-Studio", agents).map(({ id, wireId }) => [id, wireId]))
      .toEqual([["connie", "connie@Mac-Studio"], ["ray", "ray@Mac-Studio"]]);
    expect(gatewayAgents(undefined, agents).map(({ id }) => id)).toEqual(["ray"]);
    expect(agentRole({ role: "  ", description: "Desc" })).toBe("Desc");
  });
});
