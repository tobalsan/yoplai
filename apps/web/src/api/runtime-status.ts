import { API_BASE, apiFetch } from "./core";

export type RuntimeStatus = {
  id: string;
  displayName: string;
  /** The providing extension's icon, when it ships one. */
  iconDataUri?: string;
  installed?: boolean;
  path?: string;
  version?: string;
  signedIn?: boolean;
  loginCommand?: string;
  state: "signed-in" | "signed-out" | "installed" | "not-installed" | "unknown";
};

export async function fetchRuntimeStatuses(refresh = false): Promise<RuntimeStatus[]> {
  const query = refresh ? "?refresh=1" : "";
  const response = await apiFetch(`${API_BASE}/runtimes/status${query}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("Could not check local CLIs");
  return response.json();
}
