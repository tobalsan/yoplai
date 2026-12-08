import { apiFetch as fetch } from "./core";
import { gatewayApiPath, type GatewayName } from "./gateway";

/** The server has no dynamic client registration: the user must supply an OAuth app. */
export class OAuthClientRequiredError extends Error {
  constructor(
    message: string,
    readonly name: string,
    readonly redirectUri: string,
    readonly displayName?: string,
    readonly iconUrl?: string,
  ) {
    super(message);
  }
}

export type McpOAuthApp = { clientId: string; clientSecret?: string };

/** Reads a 422 `oauth_client_required` answer; any other response is not one. */
export async function readOAuthClientRequired(response: Response): Promise<OAuthClientRequiredError | undefined> {
  if (response.status !== 422) return undefined;
  try {
    const body = await response.clone().json() as Record<string, unknown>;
    if (body.error !== "oauth_client_required" || typeof body.name !== "string" || typeof body.redirectUri !== "string") return undefined;
    return new OAuthClientRequiredError(
      typeof body.message === "string" ? body.message : "This server needs its own OAuth app.",
      body.name,
      body.redirectUri,
      typeof body.displayName === "string" ? body.displayName : undefined,
      typeof body.iconUrl === "string" ? body.iconUrl : undefined,
    );
  } catch {
    return undefined;
  }
}

export type McpOAuthServerStatus = { name: string; url?: string; auth: "oauth" | "static"; state: "connected" | "disconnected" | "needs_reconnect" | "static" };
export type McpFailedAttempt = { url: string; kind: "client" | "redirect" | "other"; at: number };
export type McpOAuthStatus = { servers: McpOAuthServerStatus[]; failedAttempts: McpFailedAttempt[] };

/** Status rows plus the last failed sign-in per server URL. */
export async function fetchMcpOAuthStatus(agentId: string, scope: "team" | "personal", gateway?: GatewayName, signal?: AbortSignal): Promise<McpOAuthStatus> {
  const timeout = AbortSignal.timeout(8_000);
  const response = await fetch(gatewayApiPath(gateway, `/api/mcp/oauth/status?agent=${encodeURIComponent(agentId)}&scope=${scope}`), {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error("Failed to load MCP connection status");
  const data = await response.json() as { servers?: McpOAuthServerStatus[]; failedAttempts?: McpFailedAttempt[] };
  return { servers: data.servers ?? [], failedAttempts: data.failedAttempts ?? [] };
}
