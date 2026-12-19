import type { WebhookAskedBy, WebhookLastCall } from "@mage/shared/types";
import { API_BASE, apiFetch } from "./core";
import { gatewayApiPath, type GatewayName } from "./gateway";

export type WebhookVerification = { location: "header" | "payload"; fieldName: string };
export type WebhookField =
  | "name"
  | "prompt"
  | "signingSecret"
  | "verification"
  | "maxPayloadSize"
  | "credentialMode";

export type WebhookCredentials = {
  name: string;
  credentialMode: "owner" | "team";
  enabled: boolean;
  pendingApproval?: boolean;
  url?: string;
  ownerUserId?: string;
  ownerDisplayName?: string;
  // Only present when the requester may change the webhook.
  prompt?: string;
  langfuseTracing?: boolean;
  maxPayloadSize?: number;
  verification?: WebhookVerification | null;
  hasSigningSecret?: boolean;
  askedBy?: WebhookAskedBy;
  lastCall?: WebhookLastCall;
};

export type WebhookPatch = {
  prompt?: string;
  credentialMode?: WebhookCredentials["credentialMode"];
  enabled?: boolean;
  langfuseTracing?: boolean;
  maxPayloadSize?: number;
  verification?: WebhookVerification | null;
  signingSecret?: string;
};

export type NewWebhook = WebhookPatch & { name: string; prompt: string };

/** An error from the server that names the form field at fault. */
export class WebhookRequestError extends Error {
  field?: WebhookField;
  constructor(message: string, field?: WebhookField) {
    super(message);
    this.field = field;
  }
}

const webhooksPath = (agentId: string, gateway: GatewayName | undefined, suffix = "") =>
  gatewayApiPath(gateway, `${API_BASE}/agents/${encodeURIComponent(agentId)}/webhooks${suffix}`);

async function request<T>(
  path: string,
  init: RequestInit | undefined,
  failure: string,
  timeoutMessage: string
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await apiFetch(path, { ...init, signal: controller.signal });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string; field?: WebhookField };
      throw new WebhookRequestError(data.error || failure, data.field);
    }
    return await res.json();
  } catch (cause) {
    if (controller.signal.aborted) throw new Error(timeoutMessage);
    throw cause;
  } finally {
    clearTimeout(timeout);
  }
}

const jsonBody = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export function fetchWebhooks(agentId: string, gateway?: GatewayName): Promise<WebhookCredentials[]> {
  return request(webhooksPath(agentId, gateway), undefined, "Failed to load webhooks. Try again.", "Loading webhooks timed out. Try again.");
}

export function createWebhook(agentId: string, webhook: NewWebhook, gateway?: GatewayName): Promise<WebhookCredentials> {
  return request(webhooksPath(agentId, gateway), jsonBody("POST", webhook), "Failed to add webhook. Try again.", "Adding webhook timed out. Try again.");
}

export function updateWebhook(agentId: string, name: string, patch: WebhookPatch, gateway?: GatewayName): Promise<WebhookCredentials> {
  return request(webhooksPath(agentId, gateway, `/${encodeURIComponent(name)}`), jsonBody("PATCH", patch), "Failed to update webhook. Try again.", "Updating webhook timed out. Try again.");
}

export async function deleteWebhook(agentId: string, name: string, gateway?: GatewayName): Promise<void> {
  await request(webhooksPath(agentId, gateway, `/${encodeURIComponent(name)}`), { method: "DELETE" }, "Failed to delete webhook. Try again.", "Deleting webhook timed out. Try again.");
}

export function rotateWebhook(agentId: string, name: string, gateway?: GatewayName): Promise<WebhookCredentials> {
  return request(webhooksPath(agentId, gateway, `/${encodeURIComponent(name)}/rotate`), { method: "POST" }, "Failed to regenerate the URL. Try again.", "Regenerating the URL timed out. Try again.");
}
