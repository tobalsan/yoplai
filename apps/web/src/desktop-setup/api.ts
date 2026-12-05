import type { DesktopSetupState, ModelSource } from "@yoplai/shared/types";
import { apiFetch } from "../api/core";

export class SetupError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

async function setupRequest(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<Response> {
  const response = await apiFetch(`/api/${path}`, {
    method, signal,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const reply = await response.json().catch(() => null);
    throw new SetupError(reply?.error ?? "request_failed", reply?.message ?? "The request failed. Try again.");
  }
  return response;
}

export async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  return (await setupRequest(path, method, body)).json();
}

export const readSetup = () => request<DesktopSetupState>("desktop-setup");
export type SetupUpdate = Partial<DesktopSetupState> & { retryOf?: string };
export const saveSetup = (body: SetupUpdate) => request<DesktopSetupState>("desktop-setup", "PUT", body);

export type Model = { provider: string; model: string; name: string; source: ModelSource; runtime?: string; runtimeName?: string; runtimeIcon?: string; credentialType: "oauth" | "api_key"; native?: true; default: boolean; ready: boolean; free: boolean };
export type Attempt = { provider: string; handle: string; state: "waiting-browser" | "waiting-code" | "done" | "failed" | "cancelled"; message?: string };
export type Source = { source: string; detected: boolean; enabled: boolean; denied: boolean; message?: string; path?: string; version?: string; warningRequired?: boolean };
export type Access = { owned: { providerId: string; type: string }[]; external: Source[]; attempts: Attempt[]; apiKeyProviders: { id: string; name: string }[] };
export const readAccess = async (): Promise<Access> => (await setupRequest("model-access", "GET", undefined, AbortSignal.timeout(8_000))).json();
export const signOutProvider = async (provider: string) => {
  await setupRequest(`model-access/${encodeURIComponent(provider)}`, "DELETE", undefined, AbortSignal.timeout(8_000));
};
/** The gateway sends each CLI's icon once in `runtimeIcons`; each of its rows gets it here. */
export type ModelList = { models: Model[]; runtimeIcons?: Record<string, string> };
export function withRuntimeIcons({ models, runtimeIcons = {} }: ModelList): Model[] {
  const icons = new Map(Object.entries(runtimeIcons));
  return models.map((row) => {
    const runtimeIcon = row.runtime ? icons.get(row.runtime) : undefined;
    return runtimeIcon ? { ...row, runtimeIcon } : row;
  });
}
export const readModels = async () => {
  const response = await setupRequest("model-access/models", "GET", undefined, AbortSignal.timeout(8_000));
  return withRuntimeIcons(await response.json() as ModelList);
};
export function modelKey(model: Pick<Model, "provider" | "model"> & Partial<Pick<Model, "source" | "runtime">>) {
  const key = [model.source, model.provider, model.model];
  if (model.runtime) key.push(model.runtime);
  return JSON.stringify(key);
}

export function pickableModels(models: Model[]) {
  const runtimeSources = new Set(models.filter((row) => row.runtime).map((row) => row.source));
  return models.filter((row) => row.runtime || !runtimeSources.has(row.source));
}
const sourceOrder: ModelSource[] = ["owned", "codex", "claude-code", "opencode", "pi", "environment"];
export function resolveModelChoice(models: Model[], choice: { provider?: string; model: string; source?: ModelSource; runtime?: string }, authMode?: "oauth" | "api_key" | "proxy") {
  const matches = models.filter((row) => row.provider === choice.provider && row.model === choice.model && row.runtime === choice.runtime);
  if (choice.source || choice.runtime) return matches.find((row) => !choice.source || row.source === choice.source);
  for (const source of sourceOrder) {
    const match = matches.find((row) => row.source === source && (authMode === "api_key" ? row.credentialType === "api_key" && !row.native
      : authMode === "oauth" ? row.credentialType === "oauth" : true));
    if (match) return match;
  }
}
export const errorText = (error: unknown) => error instanceof SetupError ? error.message : "The request failed. Try again.";
