import { createSignal } from "solid-js";
import { API_BASE, apiFetch as fetch } from "./core";

export type QuotaWindow = { usedPercent: number; resetAt: number; status?: "allowed" | "rejected" | "limited" | "unknown" };
export type QuotaLogin = {
  provider: string;
  accountRef: string;
  plan?: string;
  source: string | null;
  updatedAt: number | null;
  stale: boolean;
  error: string | null;
  fiveHour: QuotaWindow | null;
  weekly: QuotaWindow | null;
  monthly: QuotaWindow | null;
  weeklyPace: number | null;
  fiveHourState: "ok" | "exhausted" | "absent" | "unknown";
};
export type ModelQuota = { generatedAt: number; pollingEnabled: boolean; logins: QuotaLogin[] };

/** The caller may not read host quota; callers should drop any earlier reading. */
export class QuotaForbiddenError extends Error {}

export async function fetchModelQuota(signal?: AbortSignal): Promise<ModelQuota> {
  const res = await fetch(`${API_BASE}/admin/model-quota`, { signal });
  if (res.status === 403) throw new QuotaForbiddenError("Only the superadmin can view model quota.");
  if (!res.ok) throw new Error("Unable to load quota.");
  const body = (await res.json()) as ModelQuota;
  if (!Array.isArray(body?.logins)) throw new Error("Unreadable quota response.");
  return body;
}

const [settingVersion, setSettingVersion] = createSignal(0);
/** Bumps after the quota setting changes so the nav-rail rings refetch at once. */
export const modelQuotaSettingVersion = settingVersion;

export async function setModelQuotaEnabled(enabled: boolean): Promise<boolean> {
  const res = await fetch(`${API_BASE}/admin/model-quota`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw new Error("Could not save the quota setting.");
  const body = (await res.json()) as { pollingEnabled: boolean };
  setSettingVersion((version) => version + 1);
  return body.pollingEnabled;
}
