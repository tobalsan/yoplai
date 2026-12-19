import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import yaml from "js-yaml";
import { isMap, Scalar, type Document, type YAMLMap } from "yaml";
import {
  ensureWebhookSecrets,
  generateWebhookSecret,
  getWebhookCallStore,
  loadWebhookSecrets,
  resolveWebhookBaseUrl,
  saveWebhookSecrets,
  webhookSecretKey,
} from "@mage/extension-webhooks";
import { WebhookConfigSchema, type AgentConfig, type WebhookAdminActor, type WebhookAdminRequest, type WebhookSettings } from "@mage/shared";
import { CONFIG_DIR, loadConfig, resolveWorkspaceDir } from "../config/index.js";
import { secretEnvName, updateAgentConfig, withAgentConfigLock } from "../extensions/agent-config-writer.js";
import { isExtensionLoaded } from "../extensions/registry.js";
import { reloadAfterExtensionWrite } from "../extensions/reload.js";

/**
 * One place for every webhook admin rule (REST routes and the webhooks.* agent
 * tools both call it): validation, ownership, approval, the agent.yaml and
 * .env writes, the URL-secret store, and the config reload.
 */

export type { WebhookAdminActor, WebhookAdminRequest, WebhookSettings };
/** Resolve live eligibility and permissions after a mutation acquires the workspace lock. */
export type AuthorizeWebhookActor = () => WebhookAdminActor | Promise<WebhookAdminActor>;

export function isSingleUserWebhookMode(): boolean {
  return !loadConfig().extensions?.multiUser?.enabled && !isExtensionLoaded("multiUser");
}

export type WebhookAdminField = "name" | "prompt" | "credentialMode" | "enabled" | "langfuseTracing" | "maxPayloadSize" | "verification" | "signingSecret";

export class WebhookAdminError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string, readonly field?: WebhookAdminField) {
    super(message);
  }
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const OWNER_ONLY = "Only the webhook owner can change its credentials";
const TEAM_ONLY = "Only agent managers can change team webhooks";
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
  return raw.credentialMode === "owner"
    ? actor.multiUser === false || (actor.userId !== undefined && raw.ownerUserId === actor.userId)
    : actor.canManageTeam;
}

function webhookWorkspace(agent: AgentConfig) {
  return resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace);
}

function readRawWebhooks(agent: AgentConfig): Record<string, Raw> {
  const file = path.join(webhookWorkspace(agent), "agent.yaml");
  const parsed = yaml.load(fs.readFileSync(file, "utf8"));
  const webhooks = isRecord(parsed) && isRecord(parsed.webhooks) ? parsed.webhooks : {};
  return Object.fromEntries(Object.entries(webhooks).filter((entry): entry is [string, Raw] => isRecord(entry[1])));
}

async function ownerName(id: string): Promise<string | undefined> {
  if (!isExtensionLoaded("multiUser")) return undefined;
  const { getMultiUserRuntime } = await import("@mage/extension-multi-user");
  const owner = getMultiUserRuntime()?.db.prepare("SELECT name FROM user WHERE id = ?").get(id) as { name?: string } | undefined;
  return owner?.name || "Unknown user";
}

/** The settings item. Editable fields come from the raw agent.yaml so a `$env:` reference is never resolved to its value. */
async function settings(agentId: string, name: string, raw: Raw, actor: WebhookAdminActor): Promise<WebhookSettings> {
  const defaults = WebhookConfigSchema.safeParse(raw);
  const webhook = defaults.success ? defaults.data : WebhookConfigSchema.parse({ prompt: "" });
  const ownerUserId = webhook.credentialMode === "owner" ? webhook.ownerUserId : undefined;
  const editable = mayChange(raw, actor);
  const lastCall = editable ? getWebhookCallStore(CONFIG_DIR)?.readCall(agentId, name) : undefined;
  let url: string | undefined;
  if (editable) {
    const { secrets } = ensureWebhookSecrets(CONFIG_DIR, [{ id: agentId, webhooks: { [name]: webhook } } as unknown as AgentConfig]);
    url = `${resolveWebhookBaseUrl(loadConfig())}/hooks/${agentId}/${name}/${secrets[webhookSecretKey(agentId, name)]}`;
  }
  const ownerDisplayName = ownerUserId ? await ownerName(ownerUserId) : undefined;
  const attribution = editable ? webhook.askedBy : undefined;
  let askedBy: WebhookSettings["askedBy"];
  if (attribution) {
    const { conversation, ...provenance } = attribution;
    const userDisplayName = actor.multiUser && provenance.userId ? await ownerName(provenance.userId) : undefined;
    askedBy = {
      ...provenance,
      ...(userDisplayName && { userDisplayName }),
      ...(conversation && (!actor.multiUser || (actor.userId !== undefined && actor.userId === provenance.userId)) && { conversation }),
    };
  }
  return {
    name,
    credentialMode: webhook.credentialMode,
    enabled: webhook.enabled,
    pendingApproval: raw.pendingApproval === true,
    ...(url ? { url } : {}),
    ...(ownerUserId ? { ownerUserId } : {}),
    ...(ownerDisplayName ? { ownerDisplayName } : {}),
    ...(askedBy && { askedBy }),
    ...(lastCall && { lastCall }),
    ...(editable ? {
      prompt: typeof raw.prompt === "string" ? raw.prompt : "",
      langfuseTracing: webhook.langfuseTracing,
      maxPayloadSize: webhook.maxPayloadSize,
      verification: webhook.verification ?? null,
      hasSigningSecret: typeof raw.signingSecret === "string",
    } : {}),
  };
}

/** Tools keep other owners' webhooks out of their lists. */
function visible(raw: Raw, actor: WebhookAdminActor) {
  return actor.kind !== "tool" || raw.credentialMode !== "owner" || mayChange(raw, actor);
}

function references(webhooks: Record<string, Raw>, envName: string, except: string) {
  return Object.entries(webhooks).some(([name, raw]) => name !== except && raw.signingSecret === `$env:${envName}`);
}

function yamlMutationConflict() {
  return new WebhookAdminError(409, "This change cannot be applied safely to the webhook YAML. Edit agent.yaml directly.");
}

function writableMap(value: unknown): YAMLMap {
  if (!isMap(value)) throw yamlMutationConflict();
  return value;
}

type WebhookChanges = { next: Raw | undefined; envVars?: Record<string, string>; staleEnv?: string[] };

async function write(
  agent: AgentConfig,
  name: string,
  authorize: AuthorizeWebhookActor,
  mutate: (doc: Document, parsed: Raw, actor: WebhookAdminActor) => WebhookChanges,
) {
  let actor!: WebhookAdminActor;
  const result = await updateAgentConfig(webhookWorkspace(agent), async (doc, _parsed, source) => {
    actor = await authorize();
    let parsed: unknown;
    try {
      parsed = yaml.load(source);
    } catch {
      throw yamlMutationConflict();
    }
    if (!isRecord(parsed)) throw yamlMutationConflict();
    const { next, ...changes } = mutate(doc, parsed, actor);
    const webhooks = { ...(isRecord(parsed.webhooks) ? parsed.webhooks : {}), [name]: next };
    if (next === undefined) delete webhooks[name];

    // Use discovery's parser before the writer touches YAML or .env. A merge can
    // restore a deleted key, and editing an anchor can affect other entries.
    let reloaded: unknown;
    try {
      reloaded = yaml.load(doc.toString());
    } catch {
      throw yamlMutationConflict();
    }
    if (!isDeepStrictEqual(reloaded, { ...parsed, webhooks })) throw yamlMutationConflict();
    return changes;
  });
  await reloadAfterExtensionWrite();
  const webhooks = isRecord(result.webhooks) ? result.webhooks : {};
  return { webhooks: webhooks as Record<string, Raw>, actor };
}

function existing(parsed: Raw, name: string): Raw {
  const raw = isRecord(parsed.webhooks) && Object.hasOwn(parsed.webhooks, name) ? parsed.webhooks[name] : undefined;
  if (!isRecord(raw)) throw new WebhookAdminError(404, "Webhook not found");
  return raw;
}

function requireManage(raw: Raw, actor: WebhookAdminActor) {
  if (!visible(raw, actor)) throw new WebhookAdminError(404, "Webhook not found");
  if (!mayChange(raw, actor)) throw new WebhookAdminError(403, raw.credentialMode === "owner" ? OWNER_ONLY : TEAM_ONLY);
}

function requireTeamManagement(mode: Patch["credentialMode"], actor: WebhookAdminActor) {
  if (mode !== "owner" && !actor.canManageTeam) throw new WebhookAdminError(403, TEAM_ONLY, "credentialMode");
}

function findWebhook(agent: AgentConfig, name: string, actor: WebhookAdminActor): Raw {
  const webhooks = readRawWebhooks(agent);
  const raw = Object.hasOwn(webhooks, name) ? webhooks[name] : undefined;
  if (!raw) throw new WebhookAdminError(404, "Webhook not found");
  requireManage(raw, actor);
  return raw;
}

export async function listWebhooks(agent: AgentConfig, actor: WebhookAdminActor): Promise<WebhookSettings[]> {
  const raws = Object.entries(readRawWebhooks(agent)).filter(([, raw]) => visible(raw, actor));
  return Promise.all(raws.map(([name, raw]) => settings(agent.id, name, raw, actor)));
}

/** Apply a patch to both the YAML node and the intended effective entry. */
function applyPatch(
  doc: Document,
  entry: YAMLMap,
  webhooks: Record<string, Raw>,
  name: string,
  current: Raw,
  patch: Patch,
  actor: WebhookAdminActor,
) {
  const next = { ...current };
  const set = (key: string, value: string | number | boolean | Verification) => {
    entry.set(key, typeof value === "object" ? doc.createNode(value) : value);
    next[key] = value;
  };
  const clear = (key: string) => {
    entry.delete(key);
    delete next[key];
  };
  if (patch.prompt !== undefined) set("prompt", patch.prompt);
  if (patch.credentialMode) {
    if (patch.credentialMode === "owner") {
      if (!actor.userId) throw bad("Owner credentials require an authenticated user", "credentialMode");
      set("ownerUserId", actor.userId);
    } else clear("ownerUserId");
    set("credentialMode", patch.credentialMode);
  }
  if (patch.enabled !== undefined) {
    if (actor.kind === "tool") throw bad("Only a person can turn a webhook on or off, on the agent's Webhooks page.", "enabled");
    if (patch.enabled) clear("enabled");
    else set("enabled", false);
    clear("pendingApproval");
  }
  if (patch.langfuseTracing !== undefined) set("langfuseTracing", patch.langfuseTracing);
  if (patch.maxPayloadSize !== undefined) set("maxPayloadSize", patch.maxPayloadSize);
  if (patch.verification === null) clear("verification");
  else if (patch.verification) set("verification", patch.verification);
  const envVars: Record<string, string> = {};
  const staleEnv: string[] = [];
  if (patch.signingSecret !== undefined) {
    const envName = webhookSigningSecretEnvName(name);
    if (patch.signingSecret === "") {
      clear("signingSecret");
      if (current.signingSecret === `$env:${envName}` && !references(webhooks, envName, name)) staleEnv.push(envName);
    } else {
      if (references(webhooks, envName, name)) {
        throw bad(`Another webhook already uses the signing secret variable ${envName}. Pick a different name.`, "signingSecret");
      }
      envVars[envName] = patch.signingSecret;
      set("signingSecret", `$env:${envName}`);
    }
  }
  return { next, envVars, staleEnv };
}

async function createWebhookNow(agent: AgentConfig, body: unknown, authorize: AuthorizeWebhookActor): Promise<WebhookSettings> {
  const { name, ...patch } = parsePatch(body, true);
  const webhookName = name!;
  const { webhooks, actor } = await write(agent, webhookName, authorize, (doc, parsed, actor) => {
    requireTeamManagement(patch.credentialMode, actor);
    if (actor.kind === "tool" && patch.enabled === true) throw bad("Only a person can turn a webhook on, on the agent's Webhooks page.", "enabled");
    checkReferences(patch, undefined);
    const current = isRecord(parsed.webhooks) ? parsed.webhooks : {};
    if (Object.hasOwn(current, webhookName)) throw new WebhookAdminError(409, "A webhook with this name already exists.", "name");
    if (!isRecord(parsed.webhooks)) doc.set("webhooks", doc.createNode({}));
    const webhooks = writableMap(doc.get("webhooks", true));
    const { userId, conversation, source } = actor;
    const initial = actor.kind === "tool" ? {
      enabled: false,
      pendingApproval: true,
      askedBy: {
        at: new Date().toISOString(),
        ...(userId && { userId }),
        ...(conversation && { conversation }),
        ...(source && { source }),
      },
    } : {};
    const entry = doc.createNode(initial);
    if (initial.askedBy) {
      // Discovery also reads this YAML with a parser that treats bare dates as timestamps.
      const at = new Scalar(initial.askedBy.at);
      at.type = Scalar.QUOTE_DOUBLE;
      entry.setIn(["askedBy", "at"], at);
    }
    webhooks.set(webhookName, entry);
    return applyPatch(doc, entry, current as Record<string, Raw>, webhookName, initial,
      { ...patch, enabled: actor.kind !== "tool" && patch.enabled === false ? false : undefined }, actor);
  });
  return settings(agent.id, webhookName, webhooks[webhookName]!, actor);
}

async function updateWebhookNow(agent: AgentConfig, name: string, body: unknown, authorize: AuthorizeWebhookActor): Promise<WebhookSettings> {
  const { webhooks, actor } = await write(agent, name, authorize, (doc, parsed, actor) => {
    const current = existing(parsed, name);
    requireManage(current, actor);
    const patch = parsePatch(body, false);
    if (patch.credentialMode === "team") requireTeamManagement(patch.credentialMode, actor);
    checkReferences(patch, current);
    const webhooks = writableMap(doc.get("webhooks", true));
    const entry = writableMap(webhooks.get(name, true));
    return applyPatch(doc, entry, parsed.webhooks as Record<string, Raw>, name, current, patch, actor);
  });
  return settings(agent.id, name, webhooks[name]!, actor);
}

async function deleteWebhookNow(agent: AgentConfig, name: string, authorize: AuthorizeWebhookActor): Promise<void> {
  await write(agent, name, authorize, (doc, parsed, actor) => {
    const current = existing(parsed, name);
    requireManage(current, actor);
    const envName = webhookSigningSecretEnvName(name);
    const webhooks = parsed.webhooks as Record<string, Raw>;
    if (!writableMap(doc.get("webhooks", true)).delete(name)) throw yamlMutationConflict();
    const stale = current.signingSecret === `$env:${envName}` && !references(webhooks, envName, name);
    return { next: undefined, staleEnv: stale ? [envName] : [] };
  });
  getWebhookCallStore(CONFIG_DIR)?.forgetCall(agent.id, name);
  const secrets = loadWebhookSecrets(CONFIG_DIR);
  const key = webhookSecretKey(agent.id, name);
  if (key in secrets) {
    delete secrets[key];
    saveWebhookSecrets(CONFIG_DIR, secrets);
  }
}

async function rotateWebhookNow(agent: AgentConfig, name: string, authorize: AuthorizeWebhookActor): Promise<WebhookSettings> {
  return withAgentConfigLock(webhookWorkspace(agent), async () => {
    const actor = await authorize();
    const raw = findWebhook(agent, name, actor);
    const secrets = loadWebhookSecrets(CONFIG_DIR);
    secrets[webhookSecretKey(agent.id, name)] = generateWebhookSecret();
    saveWebhookSecrets(CONFIG_DIR, secrets);
    return settings(agent.id, name, raw, actor);
  });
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

export function createWebhook(agent: AgentConfig, body: unknown, authorize: AuthorizeWebhookActor): Promise<WebhookSettings> {
  return serialized(agent.id, () => createWebhookNow(agent, body, authorize));
}

export function updateWebhook(agent: AgentConfig, name: string, body: unknown, authorize: AuthorizeWebhookActor): Promise<WebhookSettings> {
  return serialized(agent.id, () => updateWebhookNow(agent, name, body, authorize));
}

export function deleteWebhook(agent: AgentConfig, name: string, authorize: AuthorizeWebhookActor): Promise<void> {
  return serialized(agent.id, () => deleteWebhookNow(agent, name, authorize));
}

export function rotateWebhook(agent: AgentConfig, name: string, authorize: AuthorizeWebhookActor): Promise<WebhookSettings> {
  return serialized(agent.id, () => rotateWebhookNow(agent, name, authorize));
}

/** Dispatch one admin request; used by the extension context method behind the webhooks.* tools. */
export async function runWebhookAdmin(agent: AgentConfig, authorize: AuthorizeWebhookActor, request: WebhookAdminRequest): Promise<unknown> {
  switch (request.action) {
    case "list": return listWebhooks(agent, await authorize());
    case "create": return createWebhook(agent, request.input, authorize);
    case "update": return updateWebhook(agent, request.name, request.patch, authorize);
    case "delete": return deleteWebhook(agent, request.name, authorize);
    case "rotate": return rotateWebhook(agent, request.name, authorize);
  }
}
