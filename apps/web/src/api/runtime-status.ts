import { apiFetch } from "./core";
import { gatewayApiPath, type GatewayName } from "./gateway";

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

export async function fetchRuntimeStatuses(refresh = false, gateway?: GatewayName): Promise<RuntimeStatus[]> {
  const query = refresh ? "?refresh=1" : "";
  const response = await apiFetch(`${gatewayApiPath(gateway, "/api/runtimes/status")}${query}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("Could not check CLIs");
  return response.json();
}
