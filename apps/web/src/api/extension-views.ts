import { EXTENSION_VIEW_NAMESPACE as NS } from "@yoplai/shared/secret-paths";
import { apiFetch } from "./core";

type ExtensionViewRequest = { gateway: string; extensionId: string; url: string };
type PreparedExtensionView = { handle: string; pageUrl: string; expiresAt: number; gateway: string };

export class ExtensionViewError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = "ExtensionViewError";
  }
}

export async function prepareExtensionView(
  { gateway, extensionId, url }: ExtensionViewRequest,
  signal: AbortSignal
): Promise<PreparedExtensionView> {
  const response = await apiFetch(NS, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ gateway, extensionId, url }),
    cache: "no-store",
    signal,
  });
  const value: unknown = await response.json().catch(() => undefined);
  const data = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  if (!response.ok) throw new ExtensionViewError(response.status, typeof data.error === "string" ? data.error : "unknown");

  const expiresAt = typeof data.expiresAt === "string" ? Date.parse(data.expiresAt) : NaN;
  if (
    response.status !== 201 || typeof data.handle !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(data.handle) ||
    data.pageUrl !== `${NS}/${data.handle}${url}` || data.gateway !== gateway || !Number.isFinite(expiresAt)
  ) throw new ExtensionViewError(502, "invalid_response");
  return { handle: data.handle, pageUrl: data.pageUrl, gateway, expiresAt };
}

export function releaseExtensionView(handle: string): void {
  void apiFetch(`${NS}/release`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle }),
    cache: "no-store",
    keepalive: true,
  }).catch(() => undefined);
}
