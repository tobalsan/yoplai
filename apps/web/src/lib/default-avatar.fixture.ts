import { defaultRibbonAvatar, ribbonAvatarUrl } from "./ribbon-avatar";

export const defaultAvatarUrl = (agentId: string) => ribbonAvatarUrl(defaultRibbonAvatar(agentId), { agentId });

export function defaultAvatarSources(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll("img"), (image) => image.getAttribute("src") ?? "")
    .filter((source) => source.startsWith("data:image/svg+xml,%3Csvg") && source.includes("id%3D%22ag-turn%22"));
}
