import { platformName } from "@mage/shared/branding";
import { decodeRibbonAvatar } from "@mage/shared/ribbon-avatar";
import { readCliRuntimesMode } from "./cli-runtimes.js";
import fs from "node:fs/promises";
import path from "node:path";
import { isPiSdk, ThinkLevelSchema, type AgentConfig } from "@mage/shared";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { getAuditActor, recordSettingsChange } from "../audit/store.js";
import { getAgent, isAgentActive, loadConfig, resolveWorkspaceDir } from "../config/index.js";
import type { createModelAccess } from "../desktop/model-access.js";
import { updateAgentConfig } from "../extensions/agent-config-writer.js";
import { getExtensionRuntime } from "../extensions/registry.js";
import { reloadAfterExtensionWrite } from "../extensions/reload.js";
import { MAX_UPLOAD_SIZE_BYTES } from "../media/upload.js";
import { getSkillContext } from "../skills/context.js";
import { defaultsForAgent, isPersonalSkill } from "../skills/resolver.js";
import { enabledAgentSkills, SkillError, type SkillActor } from "../skills/types.js";
import { configuredPiOnlySettings, validateAgentRuntime } from "../sdk/runtime-features.js";
import { readWorkspaceSkills } from "../skills/workspace.js";
import { writeFileAtomic } from "../util/atomic-write.js";
import { serializeByKey } from "../util/serialize.js";
import { readManagementBody } from "./body.js";
import {
  AgentManagementError, avatarChoiceSchema, isReservedText, matchesModelChoice, modelChoiceSchema, modelSelection, readAgentOwner, readAvatarState,
  removeManagedAvatar, stageAvatar, writeAvatarState, type ManagedAvatarFile, type UploadedAvatar,
} from "./files.js";
import type { agentManagementRequest } from "./request.js";

const settingsPatch = z.object({
  name: z.string().trim().min(1).max(60),
  role: z.string().trim(),
  description: z.string().trim(),
  model: modelChoiceSchema,
  fallbackModel: modelChoiceSchema.omit({ source: true }).nullable(),
  reasoning: ThinkLevelSchema.nullable(),
  instructions: z.string(),
  avatar: avatarChoiceSchema,
  public: z.boolean(),
}).partial().strict();
type SettingsPatch = z.infer<typeof settingsPatch>;

const userSkillsBody = z.object({ ids: z.array(z.string().min(1)) }).strict();
const agentSkillsBody = z.object({ disabled: z.array(z.string().min(1)) }).strict();

type Requester = Awaited<ReturnType<typeof agentManagementRequest>>;
type Deps = {
  requester(c: Context): Promise<Requester>;
  canChat(c: Context, id: string): Promise<boolean>;
  canManageVisibility(c: Context, id: string): Promise<boolean>;
  listModels: ReturnType<typeof createModelAccess>["listModels"];
};

const mutations = new Map<string, Promise<void>>();
const notFound = () => new AgentManagementError("not_found", 404, "Agent not found.");
const forbidden = () => new AgentManagementError("forbidden", 403, "You do not have permission to make this change.");
const invalid = () => new AgentManagementError("invalid_request", 400, "Check the agent fields.");

async function readInstructions(directory: string) {
  try {
    return await fs.readFile(path.join(directory, "AGENTS.md"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  }
}

async function workspaceSkills(agent: AgentConfig, actor: SkillActor, multiUser: boolean) {
  if (!isPiSdk(agent.sdk)) return [];
  const { store } = await getSkillContext();
  const hidden = new Set(multiUser && actor.role !== "superadmin" ? await store.systemAgentSkills() : []);
  return (await readWorkspaceSkills({
    id: agent.id, name: agent.name, directory: path.join(resolveWorkspaceDir(agent.workspace), "skills"),
  })).filter((skill) => !hidden.has(skill.id));
}

async function userSkills(actor: SkillActor) {
  const { store, policy } = await getSkillContext();
  const personal = await policy.filterVisible((await store.list()).filter((row) => isPersonalSkill(row, actor.userId)), actor);
  return { store, personal };
}

function presentSkill(skill: { id: string; name: string; description: string }) {
  return { id: skill.id, name: skill.name, description: skill.description };
}

async function readSkills(agent: AgentConfig, actor: SkillActor, multiUser: boolean) {
  const { store, personal } = await userSkills(actor);
  const enabled = new Set(enabledAgentSkills(await store.getState(actor.userId), agent.id));
  const disabled = new Set(agent.skills?.disabled);
  const global = [...await store.builtins(), ...await defaultsForAgent(store, agent.id)];
  return {
    global: global.map(presentSkill),
    agent: (await workspaceSkills(agent, actor, multiUser)).map((skill) => ({ ...presentSkill(skill), enabled: !disabled.has(skill.name) })),
    user: personal.map((skill) => ({ ...presentSkill(skill), enabled: enabled.has(skill.id) })),
  };
}

async function writeSettings(agentId: string, directory: string, patch: SettingsPatch, upload?: UploadedAvatar) {
  const { instructions, avatar: choice } = patch;
  const editsYaml = (["name", "role", "description", "model", "fallbackModel", "reasoning", "avatar"] as const)
    .some((field) => patch[field] !== undefined);
  const nextAvatar = choice === undefined ? undefined : await stageAvatar(directory, choice, upload);
  let obsolete: ManagedAvatarFile[] = [];
  if (editsYaml) {
    try {
      await updateAgentConfig(directory, (doc, raw) => {
        for (const key of ["name", "role", "description"] as const) {
          if (patch[key] !== undefined) doc.set(key, patch[key]);
        }
        if (patch.model) {
          const { sdk, model } = modelSelection(patch.model);
          if (sdk) doc.set("sdk", sdk);
          else doc.delete("sdk");
          doc.setIn(["model", "provider"], model.provider);
          doc.setIn(["model", "model"], model.model);
          if (model.source) doc.setIn(["model", "source"], model.source);
          else doc.deleteIn(["model", "source"]);
        }
        if (patch.fallbackModel === null) {
          doc.delete("fallback_model");
        } else if (patch.fallbackModel) {
          doc.setIn(["fallback_model", "provider"], patch.fallbackModel.provider);
          doc.setIn(["fallback_model", "model"], patch.fallbackModel.model);
        }
        if (patch.reasoning === null) {
          doc.delete("reasoning");
          doc.delete("thinkLevel");
        } else if (patch.reasoning !== undefined) {
          doc.set("reasoning", patch.reasoning);
        }
        if (nextAvatar) {
          const previous = readAvatarState(directory, typeof raw.avatar === "string" ? raw.avatar : undefined);
          obsolete = previous.obsolete ?? [];
          if (previous.managedFile) obsolete.push(previous.managedFile);
          if (nextAvatar.filename) doc.set("avatar", nextAvatar.filename);
          else doc.delete("avatar");
        }
      });
    } catch (error) {
      if (nextAvatar?.filename && nextAvatar.digest) {
        removeManagedAvatar(directory, { filename: nextAvatar.filename, digest: nextAvatar.digest });
      }
      throw error;
    }
    if (nextAvatar) await writeAvatarState(directory, { ...nextAvatar, obsolete });
  }
  if (instructions !== undefined) await writeFileAtomic(path.join(directory, "AGENTS.md"), instructions);
  if (editsYaml || instructions !== undefined) {
    await reloadAfterExtensionWrite(nextAvatar && (async () => {
      const agent = getAgent(agentId);
      if (!agent || agent.avatar !== (nextAvatar.filename ?? undefined)) throw new Error("Could not reload the agent avatar.");
    }));
  }
  if (nextAvatar && obsolete.length) {
    for (const file of obsolete) {
      if (file.filename !== nextAvatar.filename) removeManagedAvatar(directory, file);
    }
    await writeAvatarState(directory, nextAvatar);
  }
}

export function createAgentSettingsRoutes(deps: Deps) {
  const routes = new Hono();
  const prefix = "/agents/:id/settings";
  const limit = bodyLimit({
    maxSize: MAX_UPLOAD_SIZE_BYTES,
    onError: (c) => c.json({ error: "body_too_large", message: "The request is too large." }, 413),
  });
  routes.onError((error, c) => {
    if (error instanceof AgentManagementError) return c.json({ error: error.code, message: error.message }, error.status);
    if (error instanceof SkillError) return c.json({ error: error.code }, error.status === 404 ? 404 : 400);
    return c.json({ error: "settings_failed", message: `${platformName(loadConfig().branding)} could not read or save the agent settings.` }, 500);
  });

  async function resolve(c: Context) {
    const id = c.req.param("id");
    const agent = id && isAgentActive(id) ? getAgent(id) : undefined;
    if (!agent) throw notFound();
    if (!await deps.canChat(c, agent.id)) throw forbidden();
    const requester = await deps.requester(c);
    if (!requester.actor) throw forbidden();
    const directory = resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace);
    const owner = readAgentOwner(directory);
    const canEditAgent = requester.canEditAgent(owner);
    const runtime = requester.multiUser ? (await import("@mage/extension-multi-user")).getMultiUserRuntime() : undefined;
    const canSetPublic = !!runtime && canEditAgent && (requester.actor.userId === owner || await deps.canManageVisibility(c, agent.id));
    return { agent, actor: requester.actor, multiUser: requester.multiUser, cliRuntimes: requester.cliRuntimes, canEditAgent, canSetPublic, directory, runtime };
  }

  routes.get(prefix, async (c) => {
    c.header("Cache-Control", "no-store");
    const { agent, actor, directory, multiUser, canEditAgent, canSetPublic, runtime } = await resolve(c);
    const avatar = readAvatarState(directory, agent.avatar);
    const runtimeId = isPiSdk(agent.sdk) ? undefined : agent.sdk;
    return c.json({
      canEditAgent, name: agent.name, role: agent.role, description: agent.description,
      hasCustomAvatar: avatar.custom, defaultFace: avatar.face, ribbonAvatars: true, ribbonAvatar: decodeRibbonAvatar(agent.avatar),
      ...(multiUser ? { public: runtime?.forks.getForkByAgentId(agent.id)?.public ?? true, canSetPublic } : {}),
      ...(canEditAgent ? {
        model: {
          provider: runtimeId ?? agent.model.provider, model: agent.model.model,
          ...(runtimeId ? { runtime: runtimeId } : { source: agent.model.source }),
        },
        fallbackModel: agent.fallback_model
          ? { provider: agent.fallback_model.provider, model: agent.fallback_model.model }
          : null,
        reasoning: agent.reasoning ?? agent.thinkLevel ?? null,
        piOnlySettings: configuredPiOnlySettings(agent),
        instructions: await readInstructions(directory),
      } : {}),
      skills: await readSkills(agent, actor, multiUser),
    });
  });

  function saveSettings(avatarOnly = false, resetAvatar = false) {
    return async (c: Context) => {
      const { agent, actor, directory, multiUser, cliRuntimes, canEditAgent, canSetPublic, runtime } = await resolve(c);
      if (!canEditAgent) throw forbidden();
      const { json, upload } = await readManagementBody(c);
      const parsed = settingsPatch.safeParse(json);
      if (!parsed.success || (upload && parsed.data.avatar === undefined)) throw invalid();
      const patch = parsed.data;
      if (avatarOnly && (patch.avatar === undefined || Object.keys(patch).length !== 1 || (resetAvatar && upload))) throw invalid();
      if (patch.public !== undefined && !canSetPublic) throw forbidden();
      if ([patch.name, patch.role, patch.description, patch.instructions].some(isReservedText)) {
        throw new AgentManagementError("reserved_prefix", 400, "Remove the $env: or $secret: prefix.");
      }
      if (patch.model || patch.fallbackModel) {
        // A CLI row's provider is its runtime id: read that CLI again rather than trust the picker cache.
        const choices = await deps.listModels({ fresh: patch.model ? [patch.model.provider] : [], singleUserOnly: cliRuntimes });
        const model = patch.model;
        const selected = model && choices.find((choice) => matchesModelChoice(choice, model));
        const fallback = patch.fallbackModel;
        if ((model && !selected) || (fallback && !choices.some((choice) => !choice.runtime && matchesModelChoice(choice, fallback)))) {
          throw new AgentManagementError("unavailable_model", 400, "Select a model from the list.");
        }
        if (model && selected) model.runtime = selected.runtime;
      }
      const audit = patch.public !== undefined ? await getAuditActor(c) : undefined;
      await serializeByKey(mutations, directory, async () => {
        if (patch.model || patch.fallbackModel !== undefined) {
          const current = getAgent(agent.id) ?? agent;
          const selection = patch.model && modelSelection(patch.model);
          const next = {
            ...current,
            ...selection,
            name: patch.name ?? current.name,
            role: patch.role ?? current.role,
            description: patch.description ?? current.description,
            reasoning: patch.reasoning === undefined ? current.reasoning : patch.reasoning ?? undefined,
            thinkLevel: patch.reasoning === null ? undefined : current.thinkLevel,
            model: { ...current.model, ...selection?.model },
            fallback_model: patch.fallbackModel === undefined ? current.fallback_model : patch.fallbackModel ?? undefined,
          };
          if (!isPiSdk(next.sdk)) {
            const entry = getExtensionRuntime().getAgentRuntimes().get(next.sdk);
            const validation = validateAgentRuntime(next, entry, multiUser, readCliRuntimesMode().mode !== "off");
            if (!validation.valid) {
              throw new AgentManagementError("invalid_request", 400, validation.errors[0] ?? "Check the agent runtime settings.");
            }
          } else if (next.fallback_model?.provider === next.model.provider && next.fallback_model?.model === next.model.model) {
            throw new AgentManagementError("invalid_request", 400, "Select a fallback model different from the main model.");
          }
        }
        await writeSettings(agent.id, directory, patch, upload);
        if (patch.public !== undefined && runtime) {
          const before = runtime.forks.getForkByAgentId(agent.id)?.public ?? true;
          const after = runtime.forks.setPublic(agent.id, patch.public, actor.userId).public;
          if (before !== after) recordSettingsChange({
            ...audit, actorUserId: actor.userId, action: "admin.fork_visibility", targetType: "fork",
            targetId: agent.id, agentId: agent.id, changes: [{ field: "public", before, after }],
          });
          runtime.notifyAgentListChanged?.();
        }
      });
      return c.json({ ok: true });
    };
  }

  routes.patch(prefix, limit, saveSettings());
  routes.put(`${prefix}/avatar`, limit, saveSettings(true));
  routes.delete(`${prefix}/avatar`, limit, saveSettings(true, true));

  routes.put(`${prefix}/agent-skills`, limit, async (c) => {
    const { agent, actor, directory, canEditAgent, multiUser } = await resolve(c);
    if (!canEditAgent) throw forbidden();
    const body = agentSkillsBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) throw invalid();
    const visible = new Set((await workspaceSkills(agent, actor, multiUser)).map((skill) => skill.name));
    if (body.data.disabled.some((name) => !visible.has(name))) throw invalid();
    await serializeByKey(mutations, directory, async () => {
      await updateAgentConfig(directory, (doc, raw) => {
        const disabled = z.object({ disabled: z.array(z.string()) }).safeParse(raw.skills);
        const hidden = (disabled.data?.disabled ?? []).filter((name) => !visible.has(name));
        doc.setIn(["skills", "disabled"], [...new Set([...hidden, ...body.data.disabled])]);
      });
      await reloadAfterExtensionWrite();
    });
    return c.json({ ok: true });
  });

  routes.put(`${prefix}/user-skills`, limit, async (c) => {
    const { agent, actor } = await resolve(c);
    const body = userSkillsBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) throw invalid();
    const { store, personal } = await userSkills(actor);
    const readable = new Set(personal.map((row) => row.id));
    if (body.data.ids.some((id) => /^(?:builtin|default|agent):/.test(id))) throw new SkillError("skill_locked");
    if (body.data.ids.some((id) => !readable.has(id))) throw new SkillError("not_found", 404);
    await store.setAgentSkills(actor.userId, agent.id, body.data.ids);
    return c.json({ ok: true });
  });

  return routes;
}
