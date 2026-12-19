import { API_BASE, apiFetch as fetch } from "./core";

export type DeviceMode = "ask" | "workspace" | "full";

export type DeviceLink = { name: string; connected: boolean; deviceName?: string; status?: string };

export type DeviceSettings = {
  workspaceFolder: string | null;
  full: boolean;
  mode: DeviceMode;
};

async function readJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body?.error ?? `Request failed (${res.status})`);
  return body as T;
}

function settingsUrl(agentId: string, chat: string): string {
  return `${API_BASE}/relay/device-settings?agentId=${encodeURIComponent(agentId)}&chat=${encodeURIComponent(chat)}`;
}

function agentSettingsUrl(agentId: string): string {
  return `${API_BASE}/relay/agent-settings?agentId=${encodeURIComponent(agentId)}`;
}

function putJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

export async function fetchDeviceLinks(): Promise<DeviceLink[]> {
  const links = await readJson<DeviceLink[]>(await fetch(`${API_BASE}/relay/device-links`));
  if (!Array.isArray(links) || links.some((link) => typeof link?.name !== "string" || typeof link.connected !== "boolean")) {
    throw new Error("The device links did not load.");
  }
  return links;
}

async function readSettings(response: Response): Promise<DeviceSettings> {
  const settings = await readJson<DeviceSettings>(response);
  if (!settings || (settings.mode !== "ask" && settings.mode !== "workspace" && settings.mode !== "full") ||
      typeof settings.full !== "boolean" || (settings.workspaceFolder !== null && typeof settings.workspaceFolder !== "string")) {
    throw new Error("The access settings response was invalid.");
  }
  return settings;
}

export async function fetchDeviceSettings(agentId: string, chat: string): Promise<DeviceSettings> {
  return readSettings(await fetch(settingsUrl(agentId, chat)));
}

export async function saveDeviceSettings(
  agentId: string,
  chat: string,
  change: { workspaceFolder?: string | null; full?: boolean }
): Promise<DeviceSettings> {
  return readSettings(await putJson(settingsUrl(agentId, chat), change));
}

async function readBackground(response: Response): Promise<boolean> {
  const data = await readJson<{ fullBackground: boolean }>(response);
  if (typeof data?.fullBackground !== "boolean") throw new Error("The scheduled jobs setting response was invalid.");
  return data.fullBackground;
}

export async function fetchFullBackground(agentId: string): Promise<boolean> {
  return readBackground(await fetch(agentSettingsUrl(agentId)));
}

export async function saveFullBackground(agentId: string, fullBackground: boolean): Promise<boolean> {
  return readBackground(await putJson(agentSettingsUrl(agentId), { fullBackground }));
}
