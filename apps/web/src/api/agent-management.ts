import type { RibbonAvatar } from "@mage/shared/ribbon-avatar";
import type { ModelSource, ThinkLevel } from "@mage/shared/types";
import { withRuntimeIcons, type Model, type ModelList } from "../desktop-setup/api";
import { apiFetch } from "./core";
import { fetchGatewayList, gatewayApiPath, type GatewayName } from "./gateway";

export type ModelChoice = Pick<Model, "provider" | "model"> & { source?: ModelSource; runtime?: string };
type Skill = { id: string; name: string; description: string };
export type ToggleableSkill = Skill & { enabled: boolean };
export type AgentSettings = {
  canEditAgent: boolean;
  canSetPublic?: boolean;
  public?: boolean;
  name: string;
  role?: string;
  description?: string;
  hasCustomAvatar: boolean;
  ribbonAvatar?: RibbonAvatar;
  ribbonAvatars?: boolean;
  model?: Omit<ModelChoice, "provider"> & { provider?: string };
  fallbackModel?: { provider?: string; model: string } | null;
  reasoning?: ThinkLevel | null;
  /** Pi-only settings set on the agent (modelRouting, codemode, codemodeLimits, toolDeferral). */
  piOnlySettings?: string[];
  instructions?: string;
  skills: { global: Skill[]; agent: ToggleableSkill[]; user: ToggleableSkill[] };
};
export type AgentSettingsPatch = {
  name?: string;
  role?: string;
  description?: string;
  model?: ModelChoice;
  fallbackModel?: Pick<ModelChoice, "provider" | "model"> | null;
  reasoning?: ThinkLevel | null;
  instructions?: string;
  avatar?: AvatarChoice;
  public?: boolean;
};
export type ManagementMode = "off" | "superadmin" | "admin" | "anyone";
export type ManagementModeSetting = { mode: ManagementMode; source: "default" | "ui" | "config"; locked: boolean };
/** The gateway answered 409 `warning_required`: the level lets more people in and needs an acceptance. */
export class WarningRequired extends Error {}

async function request<T>(path: string, gateway?: GatewayName, init?: RequestInit): Promise<T> {
  const write = init?.method && init.method !== "GET";
  let response: Response;
  try {
    response = await apiFetch(gatewayApiPath(gateway, path), { signal: AbortSignal.timeout(write ? 40_000 : 8_000), ...init });
  } catch {
    throw new Error("Could not reach the gateway. Try again.");
  }
  const data = await response.json().catch(() => null);
  if (response.status === 409 && data?.error === "warning_required") throw new WarningRequired("warning_required");
  if (!response.ok || !data) {
    throw new Error(data?.message ?? (response.status === 403 ? "You do not have permission to make this change." : "The request failed. Try again."));
  }
  return data;
}

function body(method: string, data: object, avatar?: File): RequestInit {
  if (!avatar) return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) };
  const form = new FormData();
  form.set("fields", JSON.stringify(data));
  form.set("image", avatar);
  return { method, body: form };
}

type AvatarChoice = RibbonAvatar | number | null;
export class UnsupportedRibbonAvatar extends Error {}
export function avatarForGateway(choice: AvatarChoice, supported?: boolean, image?: File): AvatarChoice {
  if (choice && typeof choice === "object" && !supported) {
    throw new UnsupportedRibbonAvatar("This gateway does not support ribbon choices. Select Use default or update the gateway.");
  }
  if (image) return supported ? null : 1;
  return choice ?? (supported ? null : 1);
}

export type CreationGateway = { name?: string; label: string; ribbonAvatars?: boolean };
export async function fetchCreationGateways(): Promise<CreationGateway[]> {
  const signal = AbortSignal.timeout(5_000);
  const gateway = (name?: string) => request<{ canCreate: boolean; ribbonAvatars?: boolean }>("/api/agent-management/permissions", name, { signal })
    .then(({ canCreate, ribbonAvatars }): CreationGateway[] => canCreate === true ? [{ name, label: name ?? "This computer", ribbonAvatars }] : [], () => []);
  const local = gateway();
  const linked = fetchGatewayList(signal).then(async (list) => list.state === "ready" ? (await Promise.all(list.names.map(gateway))).flat() : [], () => []);
  const [localChoices, linkedChoices] = await Promise.all([local, linked]);
  return [...localChoices, ...linkedChoices];
}

export async function fetchAgentModels(gateway?: GatewayName): Promise<Model[]> {
  return withRuntimeIcons(await request<ModelList>("/api/agent-management/models", gateway));
}
export function createAgent(
  draft: { name: string; role?: string; purpose: string; requestId: string; model: ModelChoice; avatar: AvatarChoice; folder?: string },
  gateway?: GatewayName,
  image?: File,
) {
  return request<{ id: string }>("/api/agent-management/agents", gateway, body("POST", draft, image));
}
const settingsPath = (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}/settings`;
export const fetchAgentSettings = (agentId: string, gateway?: GatewayName) => request<AgentSettings>(settingsPath(agentId), gateway);
export const saveAgentSettings = (agentId: string, patch: AgentSettingsPatch, gateway?: GatewayName, avatar?: File) => request(settingsPath(agentId), gateway, body("PATCH", patch, avatar));
export const saveWorkspaceSkills = (agentId: string, disabled: string[], gateway?: GatewayName) => request(`${settingsPath(agentId)}/agent-skills`, gateway, body("PUT", { disabled }));
export const savePersonalSkills = (agentId: string, ids: string[], gateway?: GatewayName) => request(`${settingsPath(agentId)}/user-skills`, gateway, body("PUT", { ids }));
export const fetchManagementMode = (gateway?: GatewayName) => request<ManagementModeSetting>("/api/admin/agent-management", gateway);
export const saveManagementMode = (mode: ManagementMode, gateway?: GatewayName) => request<ManagementModeSetting>("/api/admin/agent-management", gateway, body("PUT", { mode }));
export const fetchCliRuntimes = (gateway?: GatewayName) => request<ManagementModeSetting>("/api/admin/cli-runtimes", gateway);
export const saveCliRuntimes = (level: ManagementMode, gateway?: GatewayName, warningAccepted?: boolean) =>
  request<ManagementModeSetting>("/api/admin/cli-runtimes", gateway, body("PUT", warningAccepted ? { level, warningAccepted } : { level }));
