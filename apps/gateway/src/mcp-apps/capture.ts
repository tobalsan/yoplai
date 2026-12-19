import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ExtensionFrameViewSchema, McpAppFileSchema, type ArtifactItem, isExtensionPageUrl, type Extension, type ExtensionAgentToolContext, type McpToolMetadata, type McpAppViewReference, type McpAppView, type McpAppFile } from "@mage/shared";
import { getUserHistoryDir } from "@mage/extension-multi-user/isolation";
import { CONFIG_DIR } from "../config/index.js";
import { logWarn } from "../logging.js";

export type McpAppRecord = {
  recordId: string;
  agentId: string;
  sessionId: string;
  ownerUserId: string | null;
  toolCallId: string;
  server: string;
  tool: string;
  resourceUri: string;
  args: unknown;
  result: Record<string, unknown>;
  createdAt: number;
  entryId?: string;
  title?: string;
};

type RecordScope = { agentId: string; sessionId: string; ownerUserId?: string | null };
type CaptureIdentity = { agentId: string; sessionId: string; userId?: string; sessionOwnerId?: string | null };
type CaptureContext = CaptureIdentity & { toolCallId?: string; signal?: AbortSignal };
// These server and resource IDs are stored in chat history and shared with linked gateways.
export const mageFileView: McpAppView = { server: "yoplai", tool: "send_file", resourceUri: "ui://yoplai/file-viewer" };
export const mageDashboardView: McpAppView = { server: "yoplai", tool: "dashboard", resourceUri: "ui://yoplai/dashboard" };
export const mageExtensionFrameView: McpAppView = { server: "yoplai", tool: "extension-frame", resourceUri: "ui://yoplai/extension-frame" };
type ViewExtras = Pick<McpAppViewReference, "file" | "key" | "title">;
const referenceLifetime = 15 * 60 * 1000;
const references = new Map<string, { scope: string; view: McpAppViewReference; createdAt: number }>();
const recordFiles = new Map<string, Map<string, string>>();
const warnedReservedServers = new Set<string>();

function identityScope(identity: CaptureIdentity): string {
  return JSON.stringify([identity.agentId, identity.sessionId, identity.sessionOwnerId === undefined ? identity.userId ?? null : identity.sessionOwnerId]);
}

const sweep = setInterval(() => {
  for (const [key, entry] of references) {
    if (entry.createdAt <= Date.now() - referenceLifetime) references.delete(key);
  }
}, 60_000);
sweep.unref();

export function getMcpAppView(identity: CaptureIdentity, toolCallId: string): McpAppViewReference | undefined {
  const key = `${identityScope(identity)}:${toolCallId}`;
  const entry = references.get(key);
  if (entry && entry.createdAt > Date.now() - referenceLifetime) return entry.view;
  references.delete(key);
}

export function clearMcpAppViews(identity: CaptureIdentity): void {
  const scope = identityScope(identity);
  for (const [key, entry] of references) {
    if (entry.scope === scope) references.delete(key);
  }
}

function recordDirectory(scope: RecordScope): string | undefined {
  if (![scope.agentId, scope.sessionId, ...(scope.ownerUserId ? [scope.ownerUserId] : [])].every(safeScopePart)) return;
  return path.join(getUserHistoryDir(scope.ownerUserId ?? undefined, CONFIG_DIR), "mcp-apps", scope.agentId, scope.sessionId);
}

const safeScopePart = (part: string) => /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(part);
const recordName = (name: string) => /^[a-f0-9]{32,128}\.json$/.test(name);

async function readRecord(dir: string, name: string, scope: RecordScope): Promise<McpAppRecord | undefined> {
  try {
    const record = JSON.parse(await fs.readFile(path.join(dir, name), "utf8")) as McpAppRecord;
    if (record.recordId === name.slice(0, -5) && record.agentId === scope.agentId &&
      record.sessionId === scope.sessionId && record.ownerUserId === (scope.ownerUserId ?? null) &&
      typeof record.toolCallId === "string" && typeof record.server === "string" &&
      typeof record.tool === "string" && typeof record.resourceUri === "string" &&
      record.result && Array.isArray(record.result.content)) return record;
  } catch { /* An incomplete or unreadable record cannot authorize a view. */ }
}

export async function readMcpAppRecord(scope: RecordScope, toolCallId: string): Promise<McpAppRecord | undefined> {
  const dir = recordDirectory(scope);
  if (!dir) return;
  const files = recordFiles.get(dir) ?? new Map<string, string>();
  recordFiles.set(dir, files);
  const cached = files.get(toolCallId);
  if (cached) {
    const record = await readRecord(dir, cached, scope);
    if (record?.toolCallId === toolCallId) return record;
    files.delete(toolCallId);
  }
  const names = await fs.readdir(dir).catch(() => []);
  for (const name of names) {
    if (!recordName(name)) continue;
    const record = await readRecord(dir, name, scope);
    if (!record) continue;
    files.set(record.toolCallId, name);
    if (record.toolCallId === toolCallId) return record;
  }
}

export async function deleteMcpAppRecords(scope: RecordScope): Promise<void> {
  const dir = recordDirectory(scope);
  if (!dir) return;
  clearMcpAppViews({ agentId: scope.agentId, sessionId: scope.sessionId, sessionOwnerId: scope.ownerUserId ?? null });
  recordFiles.delete(dir);
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } finally {
    artifactIndex.delete(scope.ownerUserId ?? undefined);
  }
}

export async function captureMcpApp(
  mcp: McpToolMetadata | undefined,
  context: ExtensionAgentToolContext,
  args: unknown,
  result: unknown
): Promise<void> {
  if (mcp?.server === "yoplai") {
    if (mcp.tool === mageDashboardView.tool && mcp.ui?.resourceUri === mageDashboardView.resourceUri) return;
    if (!warnedReservedServers.has(mcp.server)) {
      warnedReservedServers.add(mcp.server);
      logWarn("[mcp-apps] external app server name is reserved", { server: mcp.server, outcome: "reserved_server" });
    }
    return;
  }
  if (!mcp?.ui?.resourceUri || !context.sessionId || !context.toolCallId || context.signal?.aborted ||
    !result || typeof result !== "object" || Array.isArray(result) ||
    !("content" in result) || !Array.isArray(result.content)) return;
  await captureMageView({ ...context, agentId: context.agent.id, sessionId: context.sessionId },
    { server: mcp.server, tool: mcp.tool, resourceUri: mcp.ui.resourceUri }, args, result as Record<string, unknown>);
}

export async function captureSendFile(context: CaptureContext, args: unknown, file: McpAppFile): Promise<void> {
  await captureMageView(context, mageFileView, args, {
    content: [{ type: "text", text: "File sent to user" }],
    structuredContent: { uri: `yoplai-file://${file.fileId}`, ...file },
  }, { file });
}

export async function captureExtensionFrame(extension: Pick<Extension, "id" | "registerPageRoutes">, context: ExtensionAgentToolContext, args: unknown, result: unknown): Promise<boolean> {
  if (!extension.registerPageRoutes || !result || typeof result !== "object" || !("frameView" in result)) return false;
  const parsed = ExtensionFrameViewSchema.safeParse(result.frameView);
  if (!parsed.success || !context.sessionId) return false;
  const frame = parsed.data;
  if (!isExtensionPageUrl(frame.url, extension.id)) return false;
  await captureMageView({ ...context, agentId: context.agent.id, sessionId: context.sessionId }, mageExtensionFrameView, args, {
    content: [{ type: "text", text: frame.title }],
    structuredContent: { ...frame, extensionId: extension.id },
  }, { key: `${extension.id}:${frame.key}`, title: frame.title });
  return true;
}

export async function captureMageView(context: CaptureContext, view: McpAppView, args: unknown, result: Record<string, unknown>, extras: ViewExtras = {}): Promise<void> {
  if (!context.sessionId || !context.toolCallId || context.signal?.aborted) return;
  const ownerUserId = context.sessionOwnerId === undefined ? context.userId ?? null : context.sessionOwnerId;
  const record: McpAppRecord = {
    recordId: randomBytes(24).toString("hex"), agentId: context.agentId,
    sessionId: context.sessionId, ownerUserId, toolCallId: context.toolCallId,
    ...view, args, result, createdAt: Date.now(), ...(extras.title ? { title: extras.title } : {}),
  };
  const dir = recordDirectory(record);
  if (!dir) return;
  const target = path.join(dir, `${record.recordId}.json`);
  const temporary = `${target}.tmp`;
  let published = false;
  try {
    const serialized = JSON.stringify(record);
    if (Buffer.byteLength(serialized, "utf8") > 5 * 1024 * 1024) {
      logWarn("[mcp-apps] capture unavailable", { agentId: record.agentId, sessionId: record.sessionId, toolCallId: record.toolCallId, outcome: "too_large" });
      return;
    }
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(temporary, serialized, { mode: 0o600 });
    await fs.rename(temporary, target);
    published = true;
    if (context.signal?.aborted) {
      await fs.rm(target, { force: true });
      return;
    }
    const files = recordFiles.get(dir) ?? new Map<string, string>();
    files.set(record.toolCallId, `${record.recordId}.json`);
    recordFiles.set(dir, files);
    const scope = identityScope({ agentId: record.agentId, sessionId: record.sessionId, sessionOwnerId: ownerUserId });
    references.set(`${scope}:${record.toolCallId}`, { scope, createdAt: record.createdAt, view: {
      recordId: record.recordId, server: record.server, tool: record.tool, resourceUri: record.resourceUri,
      ...extras,
    } });
  } catch {
    await fs.rm(temporary, { force: true }).catch(() => {});
    logWarn("[mcp-apps] capture unavailable", { agentId: record.agentId, sessionId: record.sessionId, toolCallId: record.toolCallId, outcome: "write_failed" });
  } finally {
    if (published) artifactIndex.delete(ownerUserId ?? undefined);
  }
}

type CapturedArtifact = Exclude<ArtifactItem, { kind: "room-file" }>;
const artifactIndex = new Map<string | undefined, Promise<readonly CapturedArtifact[]>>();

export async function listCapturedArtifacts(userId?: string): Promise<readonly CapturedArtifact[]> {
  if (userId !== undefined && !safeScopePart(userId)) return [];
  let pending = artifactIndex.get(userId);
  if (!pending) {
    pending = scanCapturedArtifacts(userId);
    artifactIndex.set(userId, pending);
  }
  return pending;
}

async function scanCapturedArtifacts(userId?: string): Promise<CapturedArtifact[]> {
  const root = path.join(getUserHistoryDir(userId, CONFIG_DIR), "mcp-apps");
  const entries = (dir: string) => fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const items: CapturedArtifact[] = [];
  for (const agent of await entries(root)) {
    if (!agent.isDirectory() || !safeScopePart(agent.name)) continue;
    for (const session of await entries(path.join(root, agent.name))) {
      if (!session.isDirectory() || !safeScopePart(session.name)) continue;
      const dir = path.join(root, agent.name, session.name);
      for (const file of await entries(dir)) {
        if (!file.isFile() || !recordName(file.name)) continue;
        const record = await readRecord(dir, file.name, { agentId: agent.name, sessionId: session.name, ownerUserId: userId });
        const item = record && summarizeArtifact(record);
        if (item) items.push(item);
      }
    }
  }
  return items;
}

function summarizeArtifact(record: McpAppRecord): CapturedArtifact | undefined {
  const { recordId, agentId, sessionId, toolCallId, createdAt, resourceUri, server, tool, title, entryId } = record;
  if (!Number.isFinite(createdAt) || resourceUri === mageDashboardView.resourceUri ||
    resourceUri === mageExtensionFrameView.resourceUri) return;
  const base = { id: recordId, recordId, agentId, sessionId, toolCallId, createdAt,
    ...(typeof entryId === "string" ? { entryId } : {}) };
  if (server === mageFileView.server && tool === mageFileView.tool && resourceUri === mageFileView.resourceUri) {
    const file = McpAppFileSchema.safeParse(record.result.structuredContent);
    if (!file.success) return;
    return { ...base, ...file.data, kind: "file", title: file.data.title || file.data.filename };
  }
  return { ...base, kind: "app", server, tool, resourceUri, title: typeof title === "string" && title ? title : tool };
}
