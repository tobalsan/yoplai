import type { ArtifactItem } from "@mage/shared/types";

export type ArtifactSource =
  | { kind: "agent"; id: string }
  | { kind: "room"; id: string; gateway?: string };

export type ArtifactsScope = {
  gateway?: string;
  type?: ArtifactItem["kind"];
  source?: ArtifactSource;
};

export function artifactsScope(search: string): ArtifactsScope {
  const params = new URLSearchParams(search);
  const scope: ArtifactsScope = {};
  const gateways = params.getAll("gateway");
  if (gateways.length === 1 && gateways[0]) scope.gateway = gateways[0];
  const type = params.get("type");
  if (type === "file" || type === "app" || type === "room-file") scope.type = type;
  const agent = params.get("agent");
  const room = params.get("room");
  if (agent && !room) scope.source = { kind: "agent", id: agent };
  if (room && !agent) scope.source = { kind: "room", id: room, gateway: params.get("roomGateway") || undefined };
  return scope;
}

export function artifactsHref(scope: ArtifactsScope): string {
  const params = new URLSearchParams();
  if (scope.gateway) params.set("gateway", scope.gateway);
  if (scope.type) params.set("type", scope.type);
  if (scope.source?.kind === "agent") params.set("agent", scope.source.id);
  if (scope.source?.kind === "room") {
    params.set("room", scope.source.id);
    if (scope.source.gateway) params.set("roomGateway", scope.source.gateway);
  }
  return params.size ? `/artifacts?${params}` : "/artifacts";
}
