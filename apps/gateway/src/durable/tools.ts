import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { AgentDoc, defineExtension, hook, NestedCallDoc, ToolTask, type ConversationId, type HookApi, type Registry, type TaskId, type ToolNamespace } from "@earendil-works/pi-durable";
import { renderToolSignature } from "@earendil-works/pi-codemode";
import { createToolDeferralCatalog } from "@mage/shared/tool-deferral";
import { DURABLE_MAIN_SESSION_ID, type ExtensionAgentTool, type ExtensionAgentToolContext, type McpAppViewReference } from "@mage/shared";
import { isSafeChatProjectId } from "../chat-projects/store.js";
import { getAgent, loadConfig } from "../config/index.js";
import { durableAgentEligible, durableModeFor } from "../durable-mode/resolve.js";
import { requireActorExecution, type ExtensionRuntime } from "../extensions/runtime.js";
import { createSubagentToolScope } from "../extensions/subagent-tool-scope.js";
import { executeExtensionAgentTool, getExtensionAgentTools } from "../extensions/tools.js";
import { oneLine } from "../history/condense.js";
import { getMcpAppView, mageFileView } from "../mcp-apps/capture.js";
import { withRoomFileSource } from "./room-file-source.js";
import { roomFileTools, roomNotesTool } from "../rooms/file-tools.js";
import type { RuntimeTool } from "../runtime-tools/server.js";
import type { RoomStore } from "../rooms/store.js";
import { durableCoreTools, executeDurableCoreTool } from "./core-tools.js";
import { durableExtensionEnv } from "./env.js";
import { ContainerExecutionEnv } from "./sandbox/container-env.js";
import { mainPrincipal } from "./principal.js";
import { claimToolDescriptor, defineGatewayTool, gatewayToolResult } from "./tool-definition.js";
import { TURN_PLAN, turnPlanNudge } from "./turn-plan.js";

export class DurableAccessDenied extends Error {
  constructor() { super("Agent access denied"); }
}

export function createDurableTools(
  agentId: string,
  runtime: ExtensionRuntime,
  registry: Registry,
  ownerOf: (id: ConversationId) => string | undefined,
  sessionRef: (id: ConversationId) => string,
  isBackground: (id: ConversationId) => boolean,
  isPersonal: (id: ConversationId) => boolean,
  deviceTurnToken: (id: ConversationId) => string | undefined,
  roomMembership: (id: ConversationId) => boolean | undefined,
  onInterrupted: () => void,
  sessionHistory: (id: ConversationId, args: unknown) => Promise<unknown>,
  rooms?: RoomStore,
  teamMembership?: (id: ConversationId) => boolean | undefined,
  /** Whether the running turn includes an input no person typed (extension input, subagent report). */
  runHasNonHumanInput?: (id: ConversationId) => Promise<boolean>,
  reportConversationRef?: (id: ConversationId) => Promise<string | undefined>,
  containerEnvironment?: (id: ConversationId) => Promise<ContainerExecutionEnv | undefined>,
) {
  async function authority(id: ConversationId) {
    const owner = ownerOf(id);
    const agent = getAgent(agentId);
    const room = roomMembership(id);
    const team = room ?? teamMembership?.(id);
    if (!agent || (team === undefined
      ? owner === undefined || !await durableModeFor(owner === "local" ? undefined : owner, agent)
      : !team || !durableAgentEligible(agent))) {
      throw new DurableAccessDenied();
    }
    const config = loadConfig();
    const sessionId = sessionRef(id);
    const background = isBackground(id);
    const shared = team === true && !background;
    const sandboxed = agent.sandbox?.enabled === true;
    const principal = team
      ? mainPrincipal(agentId, "local", config, background, sessionId, sandboxed)
      : { ...mainPrincipal(agentId, owner!, config, background, DURABLE_MAIN_SESSION_ID, sandboxed), sessionId };
    if (principal.background) {
      await requireActorExecution(agentId, config, principal.userId, principal).catch(() => { throw new DurableAccessDenied(); });
    }
    const legacyHistoryEnabled = !shared && isPersonal(id) && config.sessionHistory?.enabled !== false &&
      runtime.isEnabled("sessionHistory", config) && agent.extensions?.sessionHistory?.enabled !== false;
    const roomId = room && sessionId.startsWith("room:") ? sessionId.slice("room:".length) : "";
    const roomProject = rooms && owner !== undefined && isSafeChatProjectId(roomId) ? rooms.projectAccess(roomId, owner, agentId, sandboxed ? "container" : "host") : undefined;
    return { agent, config, principal, legacyHistoryEnabled, roomProject, room, shared };
  }

  async function describe(id: ConversationId) {
    const { agent, config, principal, legacyHistoryEnabled, roomProject, room, shared } = await authority(id);
    const descriptors = await getExtensionAgentTools(agent, config, runtime, principal.userId, { ...principal, env: durableExtensionEnv(agent, config) });
    const names = new Set(["read", "write", "edit", "bash", "tool_search", "codemode", "topics_get", "topics_update", "plan_get", "plan_update", TURN_PLAN]);
    const all: Array<Omit<ExtensionAgentTool, "execute"> & { extensionId: string; extensionDescription?: string; kind: "extension" | "core" | "room" }> = [
      ...(roomProject ? [...roomFileTools, roomNotesTool] : []).map((tool) => ({ ...tool, kind: "room" as const, extensionId: "roomFiles" })),
      ...descriptors.filter(({ extensionId }) =>
        !(shared && extensionId === "deviceTools") &&
        runtime.isEnabled(extensionId, config) && agent.extensions?.[extensionId]?.enabled !== false)
        .map((tool) => {
          const descriptor = { ...tool, kind: "extension" as const };
          if (tool.extensionId !== "sessionHistory" || tool.name !== "session_history") return descriptor;
          if (room) return {
            ...descriptor,
            description: "Read-only history for this room only. List the room, search with a case-insensitive substring and role/date filters, or read by r_<n> message IDs. Use from/to for an inclusive range, around+n for neighbors, or full for one message. Follow more: lines to continue.",
            parameters: {
              ...tool.parameters,
              properties: {
                ...tool.parameters.properties as Record<string, unknown>,
                session: { type: "string", description: "Optional room:<roomId> reference. Defaults to this room." },
                from: { type: "string", description: "read: first r_<n> message ID, inclusive" },
                to: { type: "string", description: "read: last r_<n> message ID, inclusive" },
                around: { type: "string", description: "read: center r_<n> message ID" },
                full: { type: "string", description: "read: expand the text of one r_<n> message ID" },
              },
            },
          };
          if (legacyHistoryEnabled) descriptor.description += " Older chats from before Durable are in legacy_history.";
          return descriptor;
        }),
      ...durableCoreTools(config, legacyHistoryEnabled)
        .map((tool) => ({ ...tool, kind: "core" as const, extensionId: "core", core: true })),
    ];
    return all.map(({ name, description, parameters, outputSchema, extensionId, kind, core, namespace, extensionDescription, mcp }) => claimToolDescriptor(
      { name, description, parameters, outputSchema, extensionId, kind, core, namespace, extensionDescription, mcp }, names,
    ));
  }

  type Descriptor = Awaited<ReturnType<typeof describe>>[number];
  type Registered = Descriptor & { deferred: boolean };
  const registered = new Map<string, Registered[]>();

  async function execute(id: ConversationId, tool: Descriptor, args: unknown, {
    callId, signal, emitProgress, sandboxFileAccess, inheritedBackground,
  }: {
    callId: string;
    signal?: AbortSignal;
    emitProgress?: ExtensionAgentToolContext["emitProgress"];
    sandboxFileAccess?: () => ReturnType<ContainerExecutionEnv["fileAccess"]> | undefined;
    inheritedBackground?: boolean;
  }) {
    const { agent, config, principal, legacyHistoryEnabled, roomProject, shared } = await authority(id);
    const { kind, canonicalName, extensionId } = tool;
    if (kind === "room") {
      if (!roomProject) return { isError: true, error: "Tool is no longer available." };
      signal?.throwIfAborted();
      const mayWrite = () => roomMembership(id) === true && !signal?.aborted;
      if (canonicalName === "room_file_attach") {
        try {
          return await withRoomFileSource(args, {
            workspace: agent.workspaceDir ?? agent.workspace,
            conversationFiles: principal.conversationFiles.hostPath,
            sandbox: sandboxFileAccess?.(),
            sandboxRequired: agent.sandbox?.enabled === true,
            signal,
          }, (source, name) => roomProject.attach(source, name, mayWrite, signal));
        } catch (error) {
          return { isError: true, error: error instanceof Error ? error.message : "Could not attach the file." };
        }
      }
      return roomProject.execute(canonicalName, args, agent.name, mayWrite);
    }
    if (kind === "core") {
      if (canonicalName === "legacy_history" && !legacyHistoryEnabled) {
        return { isError: true, error: "Tool is no longer available." };
      }
      const instructionEdit = canonicalName === "agent_update_instructions" || canonicalName === "shared_update_system_file";
      if (instructionEdit && shared && config.extensions?.multiUser?.enabled !== true) {
        throw new Error("Instruction changes require a human chat requester.");
      }
      const nonHumanInput = instructionEdit ? await runHasNonHumanInput?.(id) : undefined;
      return executeDurableCoreTool(canonicalName, args, config, { ...principal, nonHumanInput }, agent.id, callId, signal);
    }
    if (!runtime.isEnabled(extensionId, config) || agent.extensions?.[extensionId]?.enabled === false) {
      return { isError: true, error: "Tool is no longer available." };
    }
    if (extensionId === "sessionHistory" && canonicalName === "session_history") {
      signal?.throwIfAborted();
      return sessionHistory(id, args);
    }
    const sandboxFiles = sandboxFileAccess?.();
    if (agent.sandbox?.enabled && !sandboxFiles) return { isError: true, error: "Sandbox container is unavailable." };
    // The Harness may have resolved a container before the current config was read.
    const sandboxed = sandboxFiles !== undefined || agent.sandbox?.enabled === true;
    const environment = sandboxed && containerEnvironment ? () => containerEnvironment(id) : undefined;
    const { found, result } = await executeExtensionAgentTool(
      agent, canonicalName, args, config, runtime, principal.sessionId, principal.userId,
      emitProgress, signal,
      { ...principal, sandboxFiles, env: durableExtensionEnv(agent, config), toolCallId: callId, expectedExtensionId: extensionId,
        ...(inheritedBackground ? { background: true } : { deviceTurnToken: deviceTurnToken(id) }),
        ...((extensionId === "webhooks" || extensionId === "subagents") && { reportConversationRef: await reportConversationRef?.(id) }),
        ...(extensionId === "subagents" && {
          reportConversationOwner: ownerOf(id),
          subagent: { sandboxed, environment, parentTools: (mode: "sync" | "async") => inheritedTools(id, mode === "async", environment, signal) },
        }),
        ...(await runHasNonHumanInput?.(id) ? { nonHumanInput: true } : {}) },
    );
    return found ? result : { isError: true, error: "Tool is no longer available." };
  }

  async function checkCall(id: ConversationId, descriptor?: Descriptor) {
    if (roomMembership(id) === false) return { block: "Room agent membership changed." };
    const { agent, config, principal } = await authority(id);
    await requireActorExecution(agent.id, config, principal.userId, principal);
    if (descriptor && !(await describe(id)).some(({ canonicalName, extensionId, kind }) =>
      canonicalName === descriptor.canonicalName && extensionId === descriptor.extensionId && kind === descriptor.kind)) {
      return { block: "Tool is no longer available." };
    }
    return { agent };
  }

  function inheritedTools(
    id: ConversationId, background: boolean,
    environment: (() => Promise<ContainerExecutionEnv | undefined>) | undefined,
    parentSignal?: AbortSignal,
  ) {
    return createSubagentToolScope(
      async () => (await describe(id)).filter(({ kind }) => kind === "extension"),
      async (tool, args, call) => {
        const signal = !background && parentSignal ? AbortSignal.any([parentSignal, call.signal]) : call.signal;
        const { block } = await checkCall(id, tool);
        if (block) return { isError: true, error: block };
        signal.throwIfAborted();
        const env = await environment?.().catch(() => undefined);
        if (environment && !env) return { isError: true, error: "Sandbox container is unavailable." };
        return execute(id, tool, args, {
          callId: call.toolCallId, signal, inheritedBackground: background,
          sandboxFileAccess: () => env?.fileAccess(withAbortSignal(signal, BACKGROUND_CONTEXT)),
        });
      },
      background,
    );
  }

  async function runtimeTools(
    id: ConversationId,
    emitProgress: (id: string, event: Parameters<NonNullable<ExtensionAgentToolContext["emitProgress"]>>[0]) => void,
  ) {
    const { principal } = await authority(id);
    const descriptors = await describe(id);
    const { tools: metadata } = createToolDeferralCatalog(descriptors.filter(({ kind }) => kind !== "room"));
    return {
      tools: descriptors.map((tool): RuntimeTool => {
        const meta = metadata.get(tool.name);
        return {
          name: tool.name, description: tool.description, inputSchema: tool.parameters,
          deferred: meta?.exposure === "deferred",
          group: meta?.namespace?.aliases?.[0] ?? tool.extensionId,
          aliases: meta?.namespace && [meta.namespace.name, ...meta.namespace.aliases ?? []],
          hidden: tool.extensionId === "taskLifecycle",
          view: tool.kind === "core" && tool.canonicalName === "send_file" ? mageFileView
            : tool.mcp?.ui?.resourceUri ? { server: tool.mcp.server, tool: tool.mcp.tool, resourceUri: tool.mcp.ui.resourceUri } : undefined,
          async call(args, callId, signal) {
            const { block } = await checkCall(id, tool);
            if (block) throw new Error(block);
            signal.throwIfAborted();
            const result = await execute(id, tool, args, {
              callId, signal, emitProgress: (event) => { if (!signal.aborted) emitProgress(callId, event); },
            });
            const { output, isError } = gatewayToolResult(result);
            return { content: output, isError };
          },
        };
      }),
      resultView: (callId: string) => getMcpAppView({ ...principal, agentId }, callId),
    };
  }

  async function extensions(id: ConversationId) {
    const { agent } = await authority(id);
    const descriptors = await describe(id);
    const catalog = createToolDeferralCatalog(descriptors.filter(({ kind }) => kind !== "room"), agent.toolDeferral, { codemode: agent.codemode });
    const groups = new Map<string, { namespace: ToolNamespace; tools: Registered[] }>();
    for (const tool of descriptors) {
      const meta = catalog.tools.get(tool.name);
      const key = meta?.namespace?.name ?? tool.extensionId;
      const group = groups.get(key) ?? {
        namespace: { name: key, description: meta?.namespace?.description ?? tool.extensionDescription ?? "", instructions: meta?.namespace?.instructions },
        tools: [],
      };
      group.tools.push({ ...tool, deferred: meta?.exposure === "deferred" });
      groups.set(key, group);
    }
    const installed = [...groups.values()].map(({ namespace, tools: descriptors }) => {
      // A change to a descriptor must leave other conversations' selections intact.
      const name = "mage-tools-" + createHash("sha256").update(JSON.stringify({ namespace, descriptors })).digest("hex");
      const existing = registry.snapshot().extension(name);
      if (existing) return existing;
      const extension = defineExtension({
        name,
        namespace,
        tools: descriptors.map((tool) => defineGatewayTool(tool, async (args, api, context) => {
          let reportedProgress = false;
          let acceptingProgress = true;
          try {
            return await execute(api.conversationId, tool, args, {
              callId: api.callId, signal: context.abortSignal,
              emitProgress: ({ label }) => {
                if (!acceptingProgress) return;
                reportedProgress = true;
                const progress = [...oneLine(label)].slice(0, 100).join("");
                void api.details({ progress }, context).catch(() => undefined);
              },
              sandboxFileAccess: () => api.env instanceof ContainerExecutionEnv ? api.env.fileAccess(context) : undefined,
            });
          } catch (error) {
            acceptingProgress = false;
            // A thrown tool has no result details to replace the running details.
            if (reportedProgress) await api.details({}, context).catch(() => undefined);
            throw error;
          } finally {
            acceptingProgress = false;
          }
        })),
      });
      registered.set(name, descriptors);
      registry.install(extension);
      return extension;
    });
    return { installed, summary: catalog.summary };
  }

  async function selectedDescriptors(api: HookApi, context: Context) {
    const selected = (await api.snapshot(AgentDoc, api.conversationId, context))?.extensions;
    return Array.isArray(selected) ? selected.flatMap((name) => registered.get(name) ?? []) : [];
  }

  // Durable keeps nested results out of the transcript. The parent records their public trace.
  type NestedCall = {
    task: TaskId; id: string; name: string; startedAt?: number; endedAt: number; view?: McpAppViewReference; preview?: string;
  };
  const nestedCalls = new Map<TaskId, { starts: Map<string, number>; calls: Map<string, NestedCall> }>();
  const gate = defineExtension({
    name: "mage-tool-permission",
    hooks: [hook(ToolTask, {
      async beforeTool(call, api, context) {
        const descriptor = (await selectedDescriptors(api, context)).find(({ name }) => name === call.name);
        const access = await checkCall(api.conversationId, descriptor);
        if (access.block !== undefined) return { block: access.block };
        const { agent } = access;
        if ((call.name === "codemode" && !agent.codemode) || (call.name === "tool_search" && agent.toolDeferral?.enabled === false)) {
          return { block: "Tool is no longer available." };
        }
        if (call.parent) {
          const starts = nestedCalls.get(call.parent.taskId)?.starts;
          if (starts && !starts.has(call.id)) starts.set(call.id, api.now());
        } else if (call.name === "codemode" && !nestedCalls.has(api.taskId)) {
          nestedCalls.set(api.taskId, { starts: new Map(), calls: new Map() });
        }
      },
      async afterTool(call, result, api, context) {
        const endedAt = api.now();
        if (!call.parent && result.diagnostics?.some(({ code }) => code === "interrupted")) onInterrupted();
        const unloaded = result.diagnostics?.some(({ code }) => code === "tool_unavailable");
        const descriptors = await selectedDescriptors(api, context);
        const descriptor = descriptors.find(({ name }) => name === call.name);
        const owner = roomMembership(api.conversationId) === undefined ? ownerOf(api.conversationId) : undefined;
        const userId = owner === "local" ? undefined : owner;
        const view = descriptor && !result.isError && owner !== undefined && getMcpAppView({ agentId, sessionId: sessionRef(api.conversationId), userId }, call.id);
        const hidden = descriptor?.extensionId === "taskLifecycle";
        const parent = call.parent && nestedCalls.get(call.parent.taskId);
        if (parent && !hidden) {
          const startedAt = parent.starts.get(call.id);
          const details = result.details;
          const content = details && typeof details === "object" && "content" in details && Array.isArray(details.content)
            ? details.content : result.output ?? [];
          const text = content.flatMap((block) => block && typeof block === "object" && "type" in block &&
            block.type === "text" && "text" in block && typeof block.text === "string" ? [block.text] : []).join("\n");
          const preview = text.length > 2_000 ? text.slice(0, 2_000) + "…" : text;
          parent.calls.set(call.id, { task: api.taskId, id: call.id, name: call.name, endedAt,
            ...(startedAt !== undefined ? { startedAt } : {}), ...(preview ? { preview } : {}), ...(view ? { view } : {}),
          });
        }
        const nested = nestedCalls.get(api.taskId);
        nestedCalls.delete(api.taskId);
        const settledNested = await Promise.all([...(nested?.calls.values() ?? [])].sort((a, b) => a.task - b.task).map(async ({ task, view, preview, ...row }) => {
          // The nested hook runs before Durable validates structured output.
          const key = row.id.slice(call.id.length + 1);
          const settled = (await api.snapshot(NestedCallDoc, api.taskId, key, context))?.result;
          const isError = settled?.taskId !== task || settled.isError;
          return { ...row, isError, ...(!isError && view ? { view } : {}), ...(!isError && preview ? { preview } : {}) };
        }));
        let projected = !call.parent && (descriptor || settledNested.length) ? {
          ...result,
          // Durable stores persist these identifiers across upgrades.
          details: {
            kind: "yoplai.tool", result: result.details ?? null,
            ...(hidden ? { hidden } : {}),
            ...(view ? { view } : {}),
            ...(settledNested.length ? { nested: settledNested } : {}),
          },
        } : result;
        if (!call.parent && call.name !== TURN_PLAN && sessionRef(api.conversationId) === DURABLE_MAIN_SESSION_ID) {
          const nudge = await turnPlanNudge(api, context);
          if (nudge) projected = { ...projected, diagnostics: [...(projected.diagnostics ?? []), nudge] };
        }
        if (!unloaded && call.name !== "codemode") return projected === result ? undefined : projected;
        const catalog = createToolDeferralCatalog(descriptors.filter(({ deferred }) => deferred));
        const message = {
          role: "toolResult", toolName: call.name, isError: result.isError, details: result.details,
          content: unloaded ? [{ type: "text" as const, text: `Tool ${call.name} not found` }] : result.output,
        };
        const hinted = catalog.hintUnloadedToolResult(message) ?? catalog.hintCodemodeSignatures(message, (name) => {
          const tool = descriptors.find((item) => item.name === name);
          if (tool) return renderToolSignature({ name, inputSchema: tool.parameters, outputSchema: tool.outputSchema });
        });
        if (hinted) return { ...projected, output: hinted.content, diagnostics: projected.diagnostics?.filter(({ code }) => code !== "tool_unavailable") };
        return projected === result ? undefined : projected;
      },
    })],
  });

  return {
    authority, extensions, gate, runtimeTools,
    invisibleNames(selected: readonly string[]) {
      return new Set([TURN_PLAN, ...selected.flatMap((name) => registered.get(name) ?? [])
        .filter(({ extensionId }) => extensionId === "taskLifecycle")
        .map(({ name }) => name)]);
    },
  };
}
