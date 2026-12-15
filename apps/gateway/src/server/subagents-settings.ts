import fs from "node:fs/promises";
import path from "node:path";
import { SubagentRuntimeCliSchema, SubagentRuntimeProfileSchema, type SettingsAuditChange, type SubagentRuntimeCli, type SubagentRuntimeProfile } from "@yoplai/shared";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { withAgentsLock } from "../agent-management/files.js";
import { diffSettings } from "../audit/diff.js";
import { getAuditActor, recordSettingsChange } from "../audit/store.js";
import { CONFIG_DIR, getConfigPath } from "../config/index.js";
import { modelListResponse, type createModelAccess } from "../desktop/model-access.js";
import { ExtensionOperationBusyError, isExtensionLoaded } from "../extensions/registry.js";
import { reloadAfterExtensionWrite } from "../extensions/reload.js";
import { readRuntimeStatuses } from "../extensions/runtime-status.js";
import { credentialedPiSubagentModels } from "../sdk/pi/subagent.js";
import { writeFileAtomic, writeJsonAtomic } from "../util/atomic-write.js";

type Profile = SubagentRuntimeProfile & Record<string, unknown>;
type Settings = { enabled?: boolean; builtinModels?: boolean; profiles?: Profile[] };
type RawConfig = { extensions?: { subagents?: Settings } };
type InstallState = "installed" | "not-installed" | "unknown";

const cliRuntimes = {
  codex: "codex",
  claude: "claude-code",
  pi: "pi-cli",
  opencode: "opencode",
  antigravity: "antigravity",
  grok: "grok",
} satisfies Record<SubagentRuntimeCli, string>;

async function cliInstallStates() {
  const statuses = await readRuntimeStatuses({ refresh: false });
  const state = (id: string): InstallState => {
    const current = statuses.find((runtime) => runtime.id === id)?.state;
    if (current === "not-installed") return "not-installed";
    if (!current || current === "unknown") return "unknown";
    return "installed";
  };
  return Object.fromEntries(SubagentRuntimeCliSchema.options.map((cli) => [cli, state(cliRuntimes[cli])]));
}

async function builtInModels() {
  type Model = { model: string; name: string };
  const providers = new Map<string, { provider: string; fast?: Model; strong?: Model }>();
  for (const { provider, model, name, tier } of await credentialedPiSubagentModels()) {
    if (!tier) continue;
    const entry = providers.get(provider) ?? { provider };
    if (tier.includes("fast")) entry.fast = { model, name };
    if (tier.includes("strong")) entry.strong = { model, name };
    providers.set(provider, entry);
  }
  return [...providers.values()];
}

async function readRawConfig(file: string) {
  const text = await fs.readFile(file, "utf8");
  return { text, config: JSON.parse(text) as RawConfig };
}

async function readSettings() {
  const { config } = await readRawConfig(getConfigPath());
  const subagents = config.extensions?.subagents;
  const available = isExtensionLoaded("subagents");
  const [builtin, clis] = await Promise.all([builtInModels(), cliInstallStates()]);
  return { available, builtinModels: subagents?.builtinModels !== false, profiles: subagents?.profiles ?? [], builtin, clis };
}

class SubagentsOff extends Error {}
class ProfileNotFound extends Error {}
class InvalidProfile extends Error {
  constructor(readonly fields: { name?: string; model?: string }) { super("Invalid profile"); }
}

function reasoningOf(profile: Profile | undefined) {
  return profile?.reasoningEffort ?? (profile?.cli ? profile.reasoning : undefined) ?? profile?.thinking;
}

const reasoningLevels = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

function updateProfile(input: Record<string, unknown>, profiles: Profile[], index: number): Profile {
  const previous = profiles[index];
  const { name, description, runtime, provider, cli, model, reasoningEffort } = input;
  const fields: InvalidProfile["fields"] = {};
  if (typeof name !== "string" || !name.trim()) fields.name = "Give the profile a name.";
  else if (name !== previous?.name && !/^[A-Za-z0-9_-]+$/.test(name)) fields.name = "Use letters, digits, - and _ only.";
  else if (profiles.some((profile, i) => i !== index && profile.name === name)) fields.name = `A profile named ${name} already exists.`;
  const result: Record<string, unknown> = { ...previous, name };
  if (typeof description === "string" && description.trim()) result.description = description;
  else delete result.description;

  if (runtime === "pi-sdk" && cli === undefined && typeof provider === "string" && provider.trim() && typeof model === "string" && model.trim()) {
    result.runtime = runtime;
    result.provider = provider;
    result.model = model;
    delete result.cli;
  } else if (runtime === undefined && SubagentRuntimeCliSchema.safeParse(cli).success && (model === undefined || typeof model === "string" && model.trim())) {
    result.cli = cli;
    if (model === undefined) delete result.model;
    else result.model = model;
    delete result.runtime;
    delete result.provider;
  } else {
    fields.model = "Pick a model.";
  }

  if (reasoningEffort !== reasoningOf(previous)) {
    delete result.reasoningEffort;
    delete result.reasoning;
    delete result.thinking;
    if (typeof reasoningEffort === "string" && reasoningLevels.has(reasoningEffort)) result.reasoningEffort = reasoningEffort;
    else if (reasoningEffort !== undefined) fields.model = "Pick a model.";
  } else if (result.runtime === "pi-sdk" && result.reasoningEffort === undefined && result.reasoning !== undefined && reasoningEffort !== undefined) {
    // Preserve the effective value when moving from a CLI-only alias to Pi SDK.
    result.reasoningEffort = reasoningEffort;
  }
  if (fields.name || fields.model || description !== undefined && typeof description !== "string") {
    throw new InvalidProfile(fields);
  }
  if (!SubagentRuntimeProfileSchema.safeParse(result).success) throw new InvalidProfile({ model: "Pick a model." });
  return result as Profile;
}

function auditProfile(profile?: Profile) {
  return profile && { name: profile.name, cli: profile.cli, runtime: profile.runtime, provider: profile.provider,
    model: profile.model, description: profile.description, reasoningEffort: reasoningOf(profile) };
}

async function saveSettings(c: Context, change: (settings: Settings) => SettingsAuditChange[]) {
  try {
    const actor = await getAuditActor(c);
    let changes: SettingsAuditChange[] = [];
    await withAgentsLock(path.join(CONFIG_DIR, "agents"), () => reloadAfterExtensionWrite(undefined, async () => {
      const file = await fs.realpath(getConfigPath());
      const [{ text, config }, stat] = await Promise.all([readRawConfig(file), fs.stat(file)]);
      const settings = { ...config.extensions?.subagents };
      if (!isExtensionLoaded("subagents") || settings.enabled === false) throw new SubagentsOff();
      changes = change(settings);
      config.extensions = { ...config.extensions, subagents: settings };
      const mode = { exact: stat.mode & 0o7777 };
      await writeJsonAtomic(file, config, mode);
      return () => writeFileAtomic(file, text, mode);
    }));
    if (changes.length) {
      recordSettingsChange({ ...actor, actorUserId: actor.actorUserId ?? "local", action: "subagents.update",
        targetType: "subagents", changes });
    }
    return c.json({ ok: true });
  } catch (error) {
    if (error instanceof SubagentsOff) return c.json({ error: "subagents_off" }, 409);
    if (error instanceof ExtensionOperationBusyError) return c.json({ error: error.message }, 409);
    if (error instanceof ProfileNotFound) return c.json({ error: "profile_not_found" }, 404);
    if (error instanceof InvalidProfile) return c.json({ error: "invalid_profile", fields: error.fields }, 400);
    return c.json({ error: "Could not save subagent settings." }, 500);
  }
}

async function saveProfile(c: Context) {
  const isAdd = c.req.method === "POST";
  const name = c.req.query("name");
  const input = c.req.method === "DELETE" ? undefined : await c.req.json<{ profile?: Record<string, unknown> }>().catch(() => null);
  return saveSettings(c, (settings) => {
    const profiles = [...settings.profiles ?? []];
    const index = isAdd ? profiles.length : profiles.findIndex((profile) => profile.name === name);
    if (index < 0) throw new ProfileNotFound();
    const previous = profiles[index];
    const next = c.req.method === "DELETE" ? undefined : updateProfile(input?.profile ?? {}, profiles, index);
    profiles.splice(index, 1, ...(next ? [next] : []));
    settings.profiles = profiles;
    return diffSettings({ profile: auditProfile(previous) }, { profile: auditProfile(next) });
  });
}

export function createSubagentsSettingsRoutes(deps: {
  isSuperadmin: (c: Context) => Promise<boolean>;
  checkWriteOrigin: MiddlewareHandler;
  showsLocalClis: (c: Context) => Promise<boolean>;
  listModels: ReturnType<typeof createModelAccess>["listModels"];
}) {
  const routes = new Hono().basePath("/admin/subagents");
  routes.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!await deps.isSuperadmin(c)) return c.json({ error: "forbidden" }, 403);
    await next();
  });
  routes.use("*", deps.checkWriteOrigin);
  routes.get("/", async (c) => c.json(await readSettings()));
  routes.get("/models", async (c) => {
    const singleUserOnly = await deps.showsLocalClis(c);
    const [models, clis] = await Promise.all([deps.listModels({ singleUserOnly }), cliInstallStates()]);
    const installed = new Set<string>(SubagentRuntimeCliSchema.options
      .filter((cli) => clis[cli] === "installed")
      .map((cli) => cliRuntimes[cli]));
    return c.json(modelListResponse(models.filter(({ runtime }) => !runtime || singleUserOnly && installed.has(runtime))));
  });
  routes.put("/builtin-models", async (c) => {
    const body = await c.req.json<{ enabled?: unknown }>().catch(() => null);
    const enabled = body?.enabled;
    if (typeof enabled !== "boolean") return c.json({ error: "invalid_body" }, 400);
    return saveSettings(c, (settings) => {
      const before = settings.builtinModels !== false;
      if (enabled) delete settings.builtinModels;
      else settings.builtinModels = false;
      return diffSettings({ builtinModels: before }, { builtinModels: enabled });
    });
  });
  routes.on(["POST", "PUT", "DELETE"], "/profiles", saveProfile);
  return routes;
}
