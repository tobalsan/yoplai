import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import {
  ensureWebhookSecrets,
  generateWebhookSecret,
  loadWebhookSecrets,
  resolveWebhookBaseUrl,
  saveWebhookSecrets,
  webhookSecretKey,
} from "@yoplai/extension-webhooks";
import { WebhookConfigSchema, type AgentConfig, type WebhookAdminActor, type WebhookAdminRequest, type WebhookSettings } from "@yoplai/shared";
import { CONFIG_DIR, loadConfig, resolveWorkspaceDir } from "../config/index.js";
import { secretEnvName, updateAgentConfig } from "../extensions/agent-config-writer.js";
import { isExtensionLoaded } from "../extensions/registry.js";
import { reloadAfterExtensionWrite } from "../extensions/reload.js";

/**
 * One place for every webhook admin rule (REST routes and the webhooks.* agent
 * tools both call it): validation, ownership, approval, the agent.yaml and
 * .env writes, the URL-secret store, and the config reload.
 */

export type { WebhookAdminActor, WebhookAdminRequest, WebhookSettings };

export type WebhookAdminField = "name" | "prompt" | "credentialMode" | "enabled" | "langfuseTracing" | "maxPayloadSize" | "verification" | "signingSecret";

export class WebhookAdminError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string, readonly field?: WebhookAdminField) {
    super(message);
  }
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const OWNER_ONLY = "Only the webhook owner can change its credentials";
const FIELDS: WebhookAdminField[] = ["prompt", "credentialMode", "enabled", "langfuseTracing", "maxPayloadSize", "verification", "signingSecret"];

type Verification = { location: "header" | "payload"; fieldName: string };
type Patch = {
  prompt?: string;
  credentialMode?: "owner" | "team";
  enabled?: boolean;
  langfuseTracing?: boolean;
  maxPayloadSize?: number;
  verification?: Verification | null;
  signingSecret?: string;
};
type Raw = Record<string, unknown>;

function isRecord(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const bad = (message: string, field?: WebhookAdminField) => new WebhookAdminError(400, message, field);

/** Check shape and types only; rules that need the stored webhook run inside the write. */
function parsePatch(body: unknown, create: boolean): Patch & { name?: string } {
  if (!isRecord(body)) throw bad("Send a JSON object.");
  const allowed = create ? ["name", ...FIELDS] : FIELDS;
  const unknown = Object.keys(body).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw bad(unknown === "ownerUserId" ? "The owner is set by the server." : `Unknown field: ${unknown}`);
  }
  if (!Object.keys(body).length) throw bad("Send at least one field to change.");
  const patch: Patch & { name?: string } = {};
  if (create) {
    if (typeof body.name !== "string" || !NAME.test(body.name)) {
      throw bad("Use letters, digits, - and _ only (up to 64), starting with a letter or digit.", "name");
    }
    patch.name = body.name;
    if (body.prompt === undefined) throw bad("Write a prompt.", "prompt");
  }
  if ("prompt" in body) {
    if (typeof body.prompt !== "string" || !body.prompt.trim()) throw bad("Write a prompt.", "prompt");
    patch.prompt = body.prompt;
  }
  if ("credentialMode" in body) {
    if (body.credentialMode !== "owner" && body.credentialMode !== "team") throw bad("credentialMode must be owner or team.", "credentialMode");
    patch.credentialMode = body.credentialMode;
  }
  for (const key of ["enabled", "langfuseTracing"] as const) {
    if (key in body) {
      if (typeof body[key] !== "boolean") throw bad(`${key} must be true or false.`, key);
      patch[key] = body[key];
    }
  }
  if ("maxPayloadSize" in body) {
    const size = body.maxPayloadSize;
    if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) throw bad("maxPayloadSize must be a positive whole number of bytes.", "maxPayloadSize");
    patch.maxPayloadSize = size;
  }
  if ("verification" in body) {
    const value = body.verification;
    if (value === null) patch.verification = null;
    else if (isRecord(value) && Object.keys(value).every((key) => key === "location" || key === "fieldName") &&
      (value.location === "header" || value.location === "payload") &&
      typeof value.fieldName === "string" && value.fieldName.trim()) {
      patch.verification = { location: value.location, fieldName: value.fieldName };
    } else throw bad("verification needs location (header or payload) and a field name.", "verification");
  }
  if ("signingSecret" in body) {
    if (typeof body.signingSecret !== "string") throw bad("signingSecret must be a string.", "signingSecret");
    if (/[\r\n]/.test(body.signingSecret)) throw bad("The signing secret must fit on one line.", "signingSecret");
    if (/^\$(env|secret):/.test(body.signingSecret)) throw bad("Environment references are not allowed in the signing secret.", "signingSecret");
    patch.signingSecret = body.signingSecret;
  }
  return patch;
}

/** A `$env:` string is only accepted unchanged from what is already stored; `$secret:` never (it would make agent.yaml unloadable). */
function checkReferences(patch: Patch, current: Raw | undefined) {
  const stored = (value: unknown, text: string) => value === text;
  const check = (text: string | undefined, storedValue: unknown, field: WebhookAdminField) => {
    if (text === undefined) return;
    if (text.startsWith("$secret:")) throw bad("$secret: references are not supported here.", field);
    if (text.startsWith("$env:") && !stored(storedValue, text)) throw bad("Environment references are not allowed here.", field);
  };
  check(patch.prompt, current?.prompt, "prompt");
  const verification = isRecord(current?.verification) ? current.verification : undefined;
  if (patch.verification) check(patch.verification.fieldName, verification?.fieldName, "verification");
}

export function webhookSigningSecretEnvName(name: string): string {
  return secretEnvName(`webhook-${name}`, "signingSecret");
}

function mayChange(raw: Raw, actor: WebhookAdminActor) {
  return raw.credentialMode !== "owner" || (actor.userId !== undefined && raw.ownerUserId === actor.userId);
}

function readRawWebhooks(agent: AgentConfig): Record<string, Raw> {
  const file = path.join(resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace), "agent.yaml");
  const parsed = parse(fs.readFileSync(file, "utf8")) as unknown;
  const webhooks = isRecord(parsed) && isRecord(parsed.webhooks) ? parsed.webhooks : {};
  return Object.fromEntries(Object.entries(webhooks).filter((entry): entry is [string, Raw] => isRecord(entry[1])));
}

async function ownerName(id: string): Promise<string | undefined> {
  if (!isExtensionLoaded("multiUser")) return undefined;
  const { getMultiUserRuntime } = await import("@yoplai/extension-multi-user");
  const owner = getMultiUserRuntime()?.db.prepare("SELECT name FROM user WHERE id = ?").get(id) as { name?: string } | undefined;
  return owner?.name || "Unknown user";
}

/** The settings item. Editable fields come from the raw agent.yaml so a `$env:` reference is never resolved to its value. */
async function settings(agentId: string, name: string, raw: Raw, actor: WebhookAdminActor): Promise<WebhookSettings> {
  const defaults = WebhookConfigSchema.safeParse(raw);
  const webhook = defaults.success ? defaults.data : WebhookConfigSchema.parse({ prompt: "" });
  const ownerUserId = webhook.credentialMode === "owner" ? webhook.ownerUserId : undefined;
  const ownerDisplayName = ownerUserId ? await ownerName(ownerUserId) : undefined;
  // Same secret store as the webhooks extension; ensure so the URL is always present.
  const secrets = ensureWebhookSecrets(CONFIG_DIR, [{ id: agentId, webhooks: { [name]: webhook } } as unknown as AgentConfig]).secrets;
  const url = `${resolveWebhookBaseUrl(loadConfig())}/hooks/${agentId}/${name}/${secrets[webhookSecretKey(agentId, name)]}`;
  return {
    name,
    credentialMode: webhook.credentialMode,
    enabled: webhook.enabled,
    pendingApproval: raw.pendingApproval === true,
    url,
    ...(ownerUserId ? { ownerUserId } : {}),
    ...(ownerDisplayName ? { ownerDisplayName } : {}),
    ...(mayChange(raw, actor) ? {
      prompt: typeof raw.prompt === "string" ? raw.prompt : "",
      langfuseTracing: webhook.langfuseTracing,
      maxPayloadSize: webhook.maxPayloadSize,
      verification: webhook.verification ?? null,
      hasSigningSecret: typeof raw.signingSecret === "string" && raw.signingSecret !== "",
    } : {}),
  };
}

/** Tools see Team webhooks and the requester's own Mine webhooks only. */
function visible(raw: Raw, actor: WebhookAdminActor) {
  return actor.kind !== "tool" || mayChange(raw, actor);
}

function references(webhooks: Record<string, Raw>, envName: string, except: string) {
  return Object.entries(webhooks).some(([name, raw]) => name !== except && raw.signingSecret === `$env:${envName}`);
}

async function write(agent: AgentConfig, mutate: Parameters<typeof updateAgentConfig>[1]) {
  const result = await updateAgentConfig(resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace), mutate);
  await reloadAfterExtensionWrite();
  const webhooks = isRecord(result.webhooks) ? result.webhooks : {};
  return webhooks as Record<string, Raw>;
}

function existing(parsed: Raw, name: string): Raw {
  const raw = isRecord(parsed.webhooks) && Object.hasOwn(parsed.webhooks, name) ? parsed.webhooks[name] : undefined;
  if (!isRecord(raw)) throw new WebhookAdminError(404, "Webhook not found");
  return raw;
}

function requireOwner(raw: Raw, actor: WebhookAdminActor) {
  if (!mayChange(raw, actor)) throw new WebhookAdminError(actor.kind === "tool" ? 404 : 403, actor.kind === "tool" ? "Webhook not found" : OWNER_ONLY);
}

function findWebhook(agent: AgentConfig, name: string, actor: WebhookAdminActor): Raw {
  const webhooks = readRawWebhooks(agent);
  const raw = Object.hasOwn(webhooks, name) ? webhooks[name] : undefined;
  if (!raw || !visible(raw, actor)) throw new WebhookAdminError(404, "Webhook not found");
  requireOwner(raw, actor);
  return raw;
}

export async function listWebhooks(agent: AgentConfig, actor: WebhookAdminActor): Promise<WebhookSettings[]> {
  const raws = Object.entries(readRawWebhooks(agent)).filter(([, raw]) => visible(raw, actor));
  return Promise.all(raws.map(([name, raw]) => settings(agent.id, name, raw, actor)));
}

/** Apply a validated patch to the raw webhook document and return the env changes. */
function applyPatch(
  doc: Parameters<Parameters<typeof updateAgentConfig>[1]>[0],
  webhooks: Record<string, Raw>,
  name: string,
  current: Raw,
  patch: Patch,
  actor: WebhookAdminActor,
) {
  const at = (key: string) => ["webhooks", name, key];
  if (patch.prompt !== undefined) doc.setIn(at("prompt"), patch.prompt);
  if (patch.credentialMode) {
    if (patch.credentialMode === "owner" && !actor.userId) throw bad("Owner credentials require an authenticated user", "credentialMode");
    doc.setIn(at("credentialMode"), patch.credentialMode);
    if (patch.credentialMode === "owner") doc.setIn(at("ownerUserId"), actor.userId);
    else doc.deleteIn(at("ownerUserId"));
  }
  if (patch.enabled !== undefined) {
    if (actor.kind === "tool") throw bad("Only a person can turn a webhook on or off, on the agent's Webhooks page.", "enabled");
    if (patch.enabled) doc.deleteIn(at("enabled"));
    else doc.setIn(at("enabled"), false);
    doc.deleteIn(at("pendingApproval"));
  }
  if (patch.langfuseTracing !== undefined) doc.setIn(at("langfuseTracing"), patch.langfuseTracing);
  if (patch.maxPayloadSize !== undefined) doc.setIn(at("maxPayloadSize"), patch.maxPayloadSize);
  if (patch.verification === null) doc.deleteIn(at("verification"));
  else if (patch.verification) doc.setIn(at("verification"), doc.createNode(patch.verification));
  const envVars: Record<string, string> = {};
  const staleEnv: string[] = [];
  if (patch.signingSecret !== undefined) {
    const envName = webhookSigningSecretEnvName(name);
    if (patch.signingSecret === "") {
      doc.deleteIn(at("signingSecret"));
      if (current.signingSecret === `$env:${envName}` && !references(webhooks, envName, name)) staleEnv.push(envName);
    } else {
      if (references(webhooks, envName, name)) {
        throw bad(`Another webhook already uses the signing secret variable ${envName}. Pick a different name.`, "signingSecret");
      }
      envVars[envName] = patch.signingSecret;
      doc.setIn(at("signingSecret"), `$env:${envName}`);
    }
  }
  return { envVars, staleEnv };
}

async function createWebhookNow(agent: AgentConfig, body: unknown, actor: WebhookAdminActor): Promise<WebhookSettings> {
  const { name, ...patch } = parsePatch(body, true);
  if (actor.kind === "tool" && patch.enabled === true) throw bad("Only a person can turn a webhook on, on the agent's Webhooks page.", "enabled");
  checkReferences(patch, undefined);
  const webhookName = name!;
  const webhooks = await write(agent, (doc, parsed) => {
    const current = isRecord(parsed.webhooks) ? parsed.webhooks : {};
    if (Object.hasOwn(current, webhookName)) throw new WebhookAdminError(409, "A webhook with this name already exists.", "name");
    if (!isRecord(parsed.webhooks)) doc.set("webhooks", doc.createNode({}));
    doc.setIn(["webhooks", webhookName], doc.createNode({ prompt: patch.prompt }));
    const changes = applyPatch(doc, current as Record<string, Raw>, webhookName, {}, { ...patch, enabled: undefined }, { ...actor, kind: "user" });
    if (actor.kind === "tool") {
      doc.setIn(["webhooks", webhookName, "enabled"], false);
      doc.setIn(["webhooks", webhookName, "pendingApproval"], true);
    } else if (patch.enabled === false) doc.setIn(["webhooks", webhookName, "enabled"], false);
    return changes;
  });
  return settings(agent.id, webhookName, webhooks[webhookName]!, actor);
}

async function updateWebhookNow(agent: AgentConfig, name: string, body: unknown, actor: WebhookAdminActor): Promise<WebhookSettings> {
  findWebhook(agent, name, actor);
  const patch = parsePatch(body, false);
  const webhooks = await write(agent, (doc, parsed) => {
    const current = existing(parsed, name);
    requireOwner(current, actor);
    checkReferences(patch, current);
    return applyPatch(doc, parsed.webhooks as Record<string, Raw>, name, current, patch, actor);
  });
  return settings(agent.id, name, webhooks[name]!, actor);
}

async function deleteWebhookNow(agent: AgentConfig, name: string, actor: WebhookAdminActor): Promise<void> {
  findWebhook(agent, name, actor);
  await write(agent, (doc, parsed) => {
    const current = existing(parsed, name);
    requireOwner(current, actor);
    const envName = webhookSigningSecretEnvName(name);
    const webhooks = parsed.webhooks as Record<string, Raw>;
    doc.deleteIn(["webhooks", name]);
    const stale = current.signingSecret === `$env:${envName}` && !references(webhooks, envName, name);
    return { staleEnv: stale ? [envName] : [] };
  });
  const secrets = loadWebhookSecrets(CONFIG_DIR);
  const key = webhookSecretKey(agent.id, name);
  if (key in secrets) {
    delete secrets[key];
    saveWebhookSecrets(CONFIG_DIR, secrets);
  }
}

async function rotateWebhookNow(agent: AgentConfig, name: string, actor: WebhookAdminActor): Promise<WebhookSettings> {
  const raw = findWebhook(agent, name, actor);
  const secrets = loadWebhookSecrets(CONFIG_DIR);
  secrets[webhookSecretKey(agent.id, name)] = generateWebhookSecret();
  saveWebhookSecrets(CONFIG_DIR, secrets);
  return settings(agent.id, name, raw, actor);
}

// One admin change per agent at a time, so a delete's secret cleanup can't race a recreate or rotate.
const queues = new Map<string, Promise<unknown>>();
function serialized<T>(agentId: string, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(agentId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(run);
  const settled = next.catch(() => undefined);
  queues.set(agentId, settled);
  void settled.then(() => { if (queues.get(agentId) === settled) queues.delete(agentId); });
  return next;
}

export function createWebhook(agent: AgentConfig, body: unknown, actor: WebhookAdminActor): Promise<WebhookSettings> {
  return serialized(agent.id, () => createWebhookNow(agent, body, actor));
}

export function updateWebhook(agent: AgentConfig, name: string, body: unknown, actor: WebhookAdminActor): Promise<WebhookSettings> {
  return serialized(agent.id, () => updateWebhookNow(agent, name, body, actor));
}

export function deleteWebhook(agent: AgentConfig, name: string, actor: WebhookAdminActor): Promise<void> {
  return serialized(agent.id, () => deleteWebhookNow(agent, name, actor));
}

export function rotateWebhook(agent: AgentConfig, name: string, actor: WebhookAdminActor): Promise<WebhookSettings> {
  return serialized(agent.id, () => rotateWebhookNow(agent, name, actor));
}

/** Dispatch one admin request; used by the extension context method behind the webhooks.* tools. */
export async function runWebhookAdmin(agent: AgentConfig, actor: WebhookAdminActor, request: WebhookAdminRequest): Promise<unknown> {
  switch (request.action) {
    case "list": return listWebhooks(agent, actor);
    case "create": return createWebhook(agent, request.input, actor);
    case "update": return updateWebhook(agent, request.name, request.patch, actor);
    case "delete": return deleteWebhook(agent, request.name, actor);
    case "rotate": return rotateWebhook(agent, request.name, actor);
  }
}
