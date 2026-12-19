import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { parse } from "yaml";
import { z } from "zod";
import { defineToolExtension } from "@mage/shared";
import type { AgentRuntime, Extension, QuotaSnapshot } from "@mage/shared";
import type { ExtensionRuntime } from "../extensions/runtime.js";

let extensionRuntime: ExtensionRuntime;

function publishRuntimes(...runtimes: AgentRuntime[]) {
  const extension: Extension = {
    id: "local-tools", displayName: "Local tools", description: "Test runtimes", dependencies: [],
    configSchema: z.object({}), routePrefixes: [],
    validateConfig: () => ({ valid: true, errors: [] }),
    registerRoutes: () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
    capabilities: () => [],
    getRuntimes: () => runtimes,
  };
  extensionRuntime.publish([extension]);
}

function cliRuntime(id: string, displayName: string, status?: AgentRuntime["status"]): AgentRuntime {
  return {
    id, displayName, status,
    capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: false, fullHistory: false },
    resolveDisplayModel: ({ model }) => model,
    run: async ({ message }) => ({ text: message }),
  };
}

const getAgent = vi.fn();
const quota = vi.hoisted(() => ({ list: vi.fn<() => QuotaSnapshot[]>(() => []), poll: vi.fn(), token: vi.fn(), write: vi.fn(async (change: { enabled?: boolean; display?: "used" | "left" }) => {
  const before = { enabled: true, display: "used" as "used" | "left" };
  return { before, after: { ...before, ...change } };
}) }));
vi.mock("../model-quota/runtime.js", () => ({ modelQuotaStore: { list: quota.list }, startModelQuotaPollers: quota.poll, readQuotaCredential: quota.token, modelQuotaEnabled: (config: { modelQuota?: { enabled?: boolean } }) => config.modelQuota?.enabled !== false,
  modelQuotaDisplay: (config: { modelQuota?: { display?: string } }) => (config.modelQuota?.display === "left" ? "left" : "used") }));
vi.mock("../model-quota/settings.js", () => ({ writeModelQuotaSettings: quota.write }));
const getActiveAgents = vi.fn();
const isAgentActive = vi.fn();
const resolveWorkspaceDir = vi.fn((workspace: string) => workspace);
let configDir: string;
let loadConfigValue: Record<string, unknown> = {
  branding: undefined,
  agents: [],
};

const runAgent = vi.fn();
const getAllSessionsForAgent = vi.fn();
const getAgentStatuses = vi.fn();
const getSessionHistory = vi.fn();
const getFullSessionHistory = vi.fn();
const compactAgentSession = vi.fn();

const resolveSessionId = vi.fn();
const getSessionEntry = vi.fn();
const isAbortTrigger = vi.fn();
const multiUserState = vi.hoisted(() => ({
  loaded: false,
  agentAccess: true,
  eligible: true,
  liveRole: undefined as string | undefined,
  authContext: null as null | {
    user: { id: string; name?: string; role?: string | string[] | null };
    session: { id: string; userId: string };
  },
}));

const reloadConfig = vi.fn(() => loadConfigValue);
const setLoadedConfig = vi.fn();
const resolveStartupConfig = vi.fn(async (config) => config);
const reconcileExternal = vi.fn();

vi.mock("../config/index.js", () => ({
  get CONFIG_DIR() { return configDir; },
  getAgent,
  getActiveAgents,
  getRawLoadedConfig: () => loadConfigValue,
  isAgentActive,
  resolveWorkspaceDir,
  loadConfig: () => loadConfigValue,
  reloadConfig,
  resolveAgentEnv: () => ({}),
  setLoadedConfig,
}));

vi.mock("../config/validate.js", () => ({
  resolveStartupConfig,
}));

vi.mock("../extensions/registry.js", () => ({
  getLoadedExtensions: () => [],
  getExternalExtensionDir: () => undefined,
  reconcileExternal,
  withExtensionMutation: (run: () => Promise<unknown>) => run(),
  isExtensionLoaded: (extensionId: string) =>
    extensionId === "multiUser" && multiUserState.loaded,
  getExtensionRuntime: () => ({
    getAgentRuntimes: () => extensionRuntime.getAgentRuntimes(),
    getLoadedExtensions: () => extensionRuntime.getLoadedExtensions(),
    getCapabilities: () => ({
      extensions: {},
      capabilities: {},
      multiUser: multiUserState.loaded,
      home: undefined,
    }),
  }),
}));

vi.mock("@mage/extension-multi-user", () => ({
  getMultiUserRuntime: () => ({ db: { prepare: () => ({ get: () => ({ name: "Alice" }) }) } }),
  getEligibleAccount: vi.fn((_db: unknown, userId: string) => {
    const user = multiUserState.authContext?.user;
    if (!multiUserState.eligible || !user || user.id !== userId) return undefined;
    return { id: userId, email: `${userId}@example.test`, role: multiUserState.liveRole ?? user.role };
  }),
  getForwardedAuthContext: vi.fn(() => multiUserState.authContext),
  getAgentFilter: vi.fn(() => (agents: unknown[]) => agents),
  hasAgentAccess: vi.fn(async () => multiUserState.agentAccess),
  canManageAgent: vi.fn((auth: typeof multiUserState.authContext) => {
    const role = auth?.user.role;
    const roles = Array.isArray(role) ? role : [role];
    return multiUserState.agentAccess && roles.some((value) => value === "admin" || value === "superadmin");
  }),
}));

const buildExtensionCatalog = vi.fn();
const resolveExtensionDefinition = vi.fn();

vi.mock("../extensions/catalog.js", () => ({
  buildExtensionCatalog,
  resolveExtensionDefinition,
  resolveIconDataUri: () => undefined,
}));

const updateAgentExtensionConfig = vi.fn();
const audit = vi.hoisted(() => ({ record: vi.fn(), list: vi.fn(() => ({ entries: [], nextCursor: null })) }));
vi.mock("../audit/store.js", () => ({
  recordSettingsChange: audit.record,
  listSettingsChanges: audit.list,
  getAuditActor: async () => {
    const auth = multiUserState.authContext;
    return auth ? { actorUserId: auth.user.id } : {};
  },
}));
const credentialState = vi.hoisted(() => ({ records: new Map<string, unknown>(), failSave: false }));
vi.mock("../credentials/store.js", () => ({
  CredentialStore: class {
    get<T>(key: unknown): T | undefined { return credentialState.records.get(JSON.stringify(key)) as T | undefined; }
    save(key: unknown, value: unknown) {
      if (credentialState.failSave) throw new Error("encryption key missing");
      credentialState.records.set(JSON.stringify(key), value);
    }
  },
}));

vi.mock("../extensions/agent-config-writer.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../extensions/agent-config-writer.js")>(),
  updateAgentExtensionConfig,
}));

vi.mock("../agents/index.js", () => ({
  runAgent,
  getAllSessionsForAgent,
  getAgentStatuses,
  getSessionHistory,
  getFullSessionHistory,
  isStreaming: () => false,
  getSessionCurrentTurn: () => null,
}));

vi.mock("../agents/compact.js", () => ({
  compactAgentSession,
}));

vi.mock("../sessions/index.js", () => ({
  resolveSessionId,
  getSessionEntry,
  isAbortTrigger,
}));

vi.mock("../media/upload.js", () => ({
  saveUploadedFile: vi.fn(),
  isAllowedMimeType: vi.fn(() => true),
  resolveUploadMimeType: vi.fn((mimeType: string) => mimeType),
  getAllowedMimeTypes: vi.fn(() => []),
  MAX_UPLOAD_SIZE_BYTES: 25 * 1024 * 1024,
  UploadTooLargeError: class UploadTooLargeError extends Error {},
  UploadTypeError: class UploadTypeError extends Error {},
}));

beforeEach(async ({ onTestFinished }) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mage-api-core-"));
  configDir = directory;
  onTestFinished(() => fs.rm(directory, { recursive: true, force: true }));
});

describe("api core session resolution", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const { ExtensionRuntime } = await import("../extensions/runtime.js");
    extensionRuntime = new ExtensionRuntime();
    credentialState.records.clear();
    credentialState.failSave = false;
    getAgent.mockImplementation((agentId: string) =>
      agentId === "alpha"
        ? {
            id: "alpha",
            name: "Alpha",
            model: { provider: "anthropic", model: "claude" },
          }
        : null
    );
    getActiveAgents.mockReturnValue([]);
    loadConfigValue = {
      branding: undefined,
      agents: [],
    };
    isAgentActive.mockReturnValue(true);
    isAbortTrigger.mockReturnValue(false);
    multiUserState.loaded = false;
    multiUserState.agentAccess = true;
    multiUserState.eligible = true;
    multiUserState.liveRole = undefined;
    multiUserState.authContext = null;
    buildExtensionCatalog.mockResolvedValue([]);
    runAgent.mockResolvedValue({
      payloads: [],
      meta: { durationMs: 0, sessionId: "resolved-1" },
    });
    compactAgentSession.mockResolvedValue({
      sessionId: "resolved-1",
      summary: "Compacted summary",
      keptMessages: 8,
    });
    resolveSessionId.mockResolvedValue({
      sessionId: "resolved-1",
      message: "hello",
      isNew: true,
      createdAt: 1,
    });
  });

  describe("dashboard chat links", () => {
    let api: typeof import("./api.core.js").api;
    let registry: import("../canvas/store.js").DashboardRegistry;

    beforeEach(async () => {
      getAgent.mockReturnValue({ id: "alpha", name: "Alpha", workspace: configDir });
      const { getDashboardRegistry } = await import("../canvas/store.js");
      registry = getDashboardRegistry(path.join(configDir, "canvas", "registry.json"));
      // Give the cold gateway import its own setup deadline before writing fixtures.
      ({ api } = await import("./api.core.js"));
    }, 20_000);

    it("agent dashboard rows resume local history and fall back when that conversation is removed", async () => {
      const history = path.join(configDir, "history", "alpha-alg657-local.jsonl");
      const entry = await registry.createOwned("alpha", "alg657-harbor.html", "local", "HARBOR", { sessionId: "alg657-local", userId: "local" });
      await fs.mkdir(path.dirname(history), { recursive: true });
      await fs.writeFile(history, "{}\n");
      expect(await (await api.request("/agents/alpha/dashboards")).json()).toContainEqual(expect.objectContaining({
        id: entry.id, chatHref: `/chat/alpha?session=alg657-local&dashboard=${entry.id}`,
      }));
      expect(await (await api.request("/dashboards")).json()).toMatchObject({ owned: [expect.objectContaining({
        id: entry.id, chatHref: `/chat/alpha?session=alg657-local&dashboard=${entry.id}`,
      })] });
      await fs.rm(history);
      expect(await (await api.request("/agents/alpha/dashboards")).json()).toContainEqual(expect.objectContaining({
        id: entry.id, chatHref: `/chat/alpha?dashboard=${entry.id}&new=1`,
      }));
    });

    it("opens local Durable Main for owned and legacy dashboard rows", async () => {
      const { DurableModeStore } = await import("../durable-mode/store.js");
      await new DurableModeStore(configDir).set(true);
      const entry = await registry.createOwned("alpha", "cedar-count.html", "local", "CEDAR", { sessionId: "old-cedar", userId: "local" });
      const legacy = await registry.link("alpha", "maple-count.html");
      expect(await (await api.request("/agents/alpha/dashboards")).json()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: entry.id, chatHref: `/chat/alpha?dashboard=${entry.id}` }),
        expect.objectContaining({ id: legacy.id, chatHref: `/chat/alpha?dashboard=${legacy.id}` }),
      ]));
      expect(await (await api.request("/dashboards")).json()).toMatchObject({
        owned: [expect.objectContaining({ id: entry.id, chatHref: `/chat/alpha?dashboard=${entry.id}` })],
      });
    });
  });

  it("pages full history without dropping timestamp ties and reports active usage outside the archive", async () => {
    getAgent.mockReturnValue({ id: "alpha", name: "Alpha", workspace: "/tmp" });
    const originals = Array.from({ length: 250 }, (_, i) => ({ role: "user", timestamp: Math.floor(i / 3), content: [{ type: "text", text: `message ${i}` }] }));
    const summary = { role: "system", timestamp: 100, content: [{ type: "text", text: "[COMPACTED CONTEXT SUMMARY]\nsummary" }], compaction: { id: "c1", coveredThrough: 83 } };
    getFullSessionHistory.mockResolvedValue([...originals, summary]);
    const { api } = await import("./api.core.js");
    let cursor: string | undefined;
    const loaded: unknown[] = [];
    do {
      const response = await api.request(`/agents/alpha/history?sessionId=s1&view=full&limit=100${cursor ? `&before=${cursor}` : ""}`);
      expect(response.status).toBe(200);
      const body = await response.json() as { messages: unknown[]; nextCursor?: string; activeContextUsage: { inputTokens: number } };
      expect(body.messages.length).toBeLessThanOrEqual(100);
      expect(body.activeContextUsage.inputTokens).toBe(0);
      loaded.unshift(...body.messages);
      cursor = body.nextCursor;
    } while (cursor);
    expect(loaded).toEqual([...originals, summary]);
    expect((await api.request("/agents/alpha/history?sessionId=s1&view=full&limit=201")).status).toBe(400);
    expect((await api.request("/agents/alpha/history?sessionId=s1&view=full&limit=100&before=bad")).status).toBe(400);
  });

  it("reports whether each flaggable extension is built in", async () => {
    buildExtensionCatalog.mockResolvedValue([
      { id: "webhooks", builtIn: true },
      { id: "notion", builtIn: false },
    ]);
    const { api } = await import("./api.core.js");
    const response = await api.request("/admin/top-extensions");
    expect(response.status).toBe(200);
    expect((await response.json()).candidates.extensions).toEqual([
      { id: "webhooks", builtIn: true },
      { id: "notion", builtIn: false },
    ]);
  });

  it("keeps Top stars despite stored system flags in single-user mode", async () => {
    buildExtensionCatalog.mockResolvedValue([{ id: "webhooks" }]);
    const { api } = await import("./api.core.js");
    const save = (body: unknown) => api.request("/admin/top-extensions", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    await save({ extensions: [], mcp: [], system: { extensions: ["webhooks"], mcp: ["https://a.test/mcp"] } });
    const response = await save({ extensions: ["webhooks"], mcp: ["https://a.test/mcp"] });
    expect(response.status).toBe(200);
    const expected = { extensions: ["webhooks"], mcp: ["https://a.test/mcp"], system: { extensions: ["webhooks"], mcp: ["https://a.test/mcp"] } };
    expect(await response.json()).toEqual(expected);
    expect(await (await api.request("/top-extensions")).json()).toEqual(expected);
  });

  it("reports quota polling off only when the config sets enabled to false", async () => {
    const { api } = await import("./api.core.js");
    loadConfigValue.modelQuota = { enabled: false };
    expect(await (await api.request("/admin/model-quota")).json()).toMatchObject({ pollingEnabled: false, display: "used" });
    loadConfigValue.modelQuota = { display: "left" };
    expect(await (await api.request("/admin/model-quota")).json()).toMatchObject({ pollingEnabled: true, display: "left" });
  });

  it("lets only the owner or superadmin turn quota polling on or off", async () => {
    const { api } = await import("./api.core.js");
    const put = (body: unknown) => api.request("/admin/model-quota", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const off = await put({ enabled: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ pollingEnabled: false, display: "used" });
    expect(quota.write).toHaveBeenLastCalledWith({ enabled: false });
    const left = await put({ display: "left" });
    expect(await left.json()).toEqual({ pollingEnabled: true, display: "left" });
    expect(quota.write).toHaveBeenLastCalledWith({ display: "left" });
    expect((await put({ enabled: "no" })).status).toBe(400);
    expect((await put({ display: "remaining" })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    expect((await put({ enabled: true, extra: 1 })).status).toBe(400);
    multiUserState.loaded = true;
    multiUserState.authContext = { user: { id: "u", role: "admin" }, session: { id: "s", userId: "u" } };
    expect((await put({ enabled: true })).status).toBe(403);
    expect(quota.write).toHaveBeenCalledTimes(2);
    expect(quota.poll).not.toHaveBeenCalled();
  });

  it("allows only the owner or superadmin to read quota without caching", async () => {
    quota.list.mockReturnValue([]);
    const { api } = await import("./api.core.js");
    const owner = await api.request("/admin/model-quota");
    expect(owner.status).toBe(200);
    expect(owner.headers.get("cache-control")).toBe("no-store");
    expect(await owner.json()).toMatchObject({ pollingEnabled: true, logins: [] });
    multiUserState.loaded = true;
    for (const role of [null, "user", "admin", ["user", "admin"]]) {
      multiUserState.authContext = role === null ? null : { user: { id: "u", role }, session: { id: "s", userId: "u" } };
      const denied = await api.request("/admin/model-quota");
      expect(denied.status).toBe(403);
      expect(denied.headers.get("cache-control")).toBe("no-store");
    }
    for (const role of ["superadmin", ["user", "superadmin"]]) {
      multiUserState.authContext = { user: { id: "u", role }, session: { id: "s", userId: "u" } };
      expect((await api.request("/admin/model-quota")).status).toBe(200);
    }
    expect(quota.list).toHaveBeenCalledTimes(3);
    expect(quota.poll).not.toHaveBeenCalled();
    expect(quota.token).not.toHaveBeenCalled();
  });

  it("returns sanitized stored windows and real pace while retaining stale readings", async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const vendor = vi.spyOn(globalThis, "fetch");
    loadConfigValue.modelQuota = { enabled: true };
    const reading = { provider: "openai-codex", accountRef: "hash", status: "known" as const, stale: false, planLabel: "Plus", source: "wham-usage" as const, updatedAt: now, windows: [
      { kind: "five-hour" as const, usedPercent: 25, resetAt: now + 9000, windowSeconds: 18000 },
      { kind: "weekly" as const, usedPercent: 40, resetAt: now + 302400, windowSeconds: 604800 },
    ], accessToken: "must-not-leak", accountId: "raw-account-must-not-leak", headers: { authorization: "Bearer must-not-leak" } };
    quota.list.mockReturnValue([reading, { ...reading, accountRef: "stale", stale: true, errorKind: "network" }, { provider: "anthropic", accountRef: "error-only", status: "unknown", stale: true, errorKind: "invalid_payload", windows: [] }]);
    try {
      const { api } = await import("./api.core.js");
      for (let i = 0; i < 2; i++) {
        const response = await api.request("/admin/model-quota");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ generatedAt: now, pollingEnabled: true, display: "used", logins: [
          { provider: "openai-codex", accountRef: "hash", plan: "Plus", source: "wham-usage", updatedAt: now, stale: false, error: null, fiveHour: { usedPercent: 25, resetAt: now + 9000 }, weekly: { usedPercent: 40, resetAt: now + 302400 }, monthly: null, weeklyPace: 0.8, fiveHourState: "ok" },
          { provider: "openai-codex", accountRef: "stale", plan: "Plus", source: "wham-usage", updatedAt: now, stale: true, error: "network", fiveHour: { usedPercent: 25, resetAt: now + 9000 }, weekly: { usedPercent: 40, resetAt: now + 302400 }, monthly: null, weeklyPace: null, fiveHourState: "unknown" },
          { provider: "anthropic", accountRef: "error-only", source: null, updatedAt: null, stale: true, error: "invalid_payload", fiveHour: null, weekly: null, monthly: null, weeklyPace: null, fiveHourState: "unknown" },
        ] });
      }
      expect(vendor).not.toHaveBeenCalled();
      expect(quota.poll).not.toHaveBeenCalled();
      expect(quota.token).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); vendor.mockRestore(); }
  });

  it("exposes the monthly window with its status for an OpenCode Go login", async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    loadConfigValue.modelQuota = { enabled: true };
    quota.list.mockReturnValue([{ provider: "opencode-go", accountRef: "0123456789abcdef", status: "known" as const, stale: false, source: "opencode-go-usage" as const, updatedAt: now, windows: [
      { kind: "five-hour" as const, usedPercent: 10, resetAt: now + 3600, windowSeconds: 18000, status: "allowed" as const },
      { kind: "monthly" as const, usedPercent: 100, resetAt: now + 864000, windowSeconds: 2592000, status: "limited" as const },
    ] }]);
    try {
      const { api } = await import("./api.core.js");
      const body = await (await api.request("/admin/model-quota")).json();
      expect(body.logins[0]).toMatchObject({
        provider: "opencode-go",
        source: "opencode-go-usage",
        fiveHour: { usedPercent: 10, resetAt: now + 3600, status: "allowed" },
        weekly: null,
        monthly: { usedPercent: 100, resetAt: now + 864000, status: "limited" },
      });
    } finally { clock.mockRestore(); }
  });

  it("lists Antigravity groups with their windows and a weekly-only group without a 5-hour window", async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    loadConfigValue.modelQuota = { enabled: true };
    const base = { provider: "antigravity", status: "known" as const, stale: false, source: "agy-usage" as const, updatedAt: now };
    quota.list.mockReturnValue([
      { ...base, accountRef: "gemini", planLabel: "Gemini", windows: [
        { kind: "five-hour" as const, usedPercent: 10, resetAt: now + 3600, windowSeconds: 18000 },
        { kind: "weekly" as const, usedPercent: 20, resetAt: now + 302400, windowSeconds: 604800 },
      ] },
      { ...base, accountRef: "claude-gpt", planLabel: "Claude/GPT", windows: [
        { kind: "weekly" as const, usedPercent: 5, resetAt: now + 302400, windowSeconds: 604800 },
      ] },
    ]);
    try {
      const { api } = await import("./api.core.js");
      const body = await (await api.request("/admin/model-quota")).json();
      expect(body.logins[0]).toMatchObject({ provider: "antigravity", accountRef: "gemini", plan: "Gemini", source: "agy-usage", fiveHour: { usedPercent: 10, resetAt: now + 3600 }, weekly: { usedPercent: 20, resetAt: now + 302400 } });
      expect(body.logins[1]).toMatchObject({ accountRef: "claude-gpt", plan: "Claude/GPT", fiveHour: null, fiveHourState: "absent", weekly: { usedPercent: 5 } });
    } finally { clock.mockRestore(); }
  });

  it("keeps an unused Antigravity window with no reset deadline as a live ok reading", async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    loadConfigValue.modelQuota = { enabled: true };
    quota.list.mockReturnValue([{ provider: "antigravity", accountRef: "claude-gpt", planLabel: "Claude/GPT", status: "known" as const, stale: false, source: "agy-usage" as const, updatedAt: now, windows: [
      { kind: "five-hour" as const, usedPercent: 0, resetAt: 0, windowSeconds: 18000 },
      { kind: "weekly" as const, usedPercent: 0, resetAt: 0, windowSeconds: 604800 },
    ] }]);
    try {
      const { api } = await import("./api.core.js");
      const body = await (await api.request("/admin/model-quota")).json();
      expect(body.logins[0]).toMatchObject({ fiveHourState: "ok", fiveHour: { usedPercent: 0, resetAt: 0 }, weekly: { usedPercent: 0, resetAt: 0 } });
    } finally { clock.mockRestore(); }
  });

  it("returns a monthly-only Grok login with fiveHourState absent", async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    loadConfigValue.modelQuota = { enabled: true };
    quota.list.mockReturnValue([{ provider: "grok", accountRef: "c6c289e49e9c05b2", status: "known" as const, stale: false, source: "grok-billing" as const, updatedAt: now, windows: [
      { kind: "monthly" as const, usedPercent: 42, resetAt: now + 864000, windowSeconds: 2592000 },
    ] }]);
    try {
      const { api } = await import("./api.core.js");
      const body = await (await api.request("/admin/model-quota")).json();
      expect(body.logins[0]).toMatchObject({
        provider: "grok",
        source: "grok-billing",
        fiveHour: null,
        fiveHourState: "absent",
        weekly: null,
        monthly: { usedPercent: 42, resetAt: now + 864000 },
      });
    } finally { clock.mockRestore(); }
  });

  it("reports Pro absence, reset uncertainty and exhausted limits without refreshing providers", async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const vendor = vi.spyOn(globalThis, "fetch");
    const oauthTokens = await import("../sdk/container/oauth-tokens.js");
    const token = vi.spyOn(oauthTokens, "resolveOAuthToken");
    const base = { provider: "openai-codex", status: "known" as const, stale: false, source: "wham-usage" as const, updatedAt: now };
    const weekly = { kind: "weekly" as const, usedPercent: 40, resetAt: now + 302400, windowSeconds: 604800 };
    try {
      const { api } = await import("./api.core.js");
      quota.list.mockReturnValue([]);
      for (let i = 0; i < 2; i++) {
        expect(await (await api.request("/admin/model-quota")).json()).toEqual({ generatedAt: now, pollingEnabled: true, display: "used", logins: [] });
      }
      quota.list.mockReturnValue([
        { ...base, accountRef: "pro", planLabel: "Pro", windows: [weekly] },
        { ...base, accountRef: "reset", windows: [{ ...weekly, resetAt: now }] },
        { ...base, accountRef: "limited", windows: [weekly, { kind: "five-hour", usedPercent: 10, resetAt: now + 9000, windowSeconds: 18000, status: "limited" }] },
        { ...base, accountRef: "stale", stale: true, errorKind: "timeout", windows: [weekly] },
        { ...base, accountRef: "weekly-rejected", windows: [{ ...weekly, status: "rejected" }] },
      ]);
      for (let i = 0; i < 2; i++) {
        const response = await api.request("/admin/model-quota");
        const { logins } = await response.json();
        expect(logins).toEqual([
          { provider: "openai-codex", accountRef: "pro", plan: "Pro", source: "wham-usage", updatedAt: now, stale: false, error: null, fiveHour: null, weekly: { usedPercent: 40, resetAt: now + 302400 }, monthly: null, weeklyPace: 0.8, fiveHourState: "absent" },
          { provider: "openai-codex", accountRef: "reset", source: "wham-usage", updatedAt: now, stale: false, error: null, fiveHour: null, weekly: { usedPercent: 40, resetAt: now }, monthly: null, weeklyPace: null, fiveHourState: "unknown" },
          { provider: "openai-codex", accountRef: "limited", source: "wham-usage", updatedAt: now, stale: false, error: null, fiveHour: { usedPercent: 10, resetAt: now + 9000, status: "limited" }, weekly: { usedPercent: 40, resetAt: now + 302400 }, monthly: null, weeklyPace: 0.8, fiveHourState: "exhausted" },
          { provider: "openai-codex", accountRef: "stale", source: "wham-usage", updatedAt: now, stale: true, error: "timeout", fiveHour: null, weekly: { usedPercent: 40, resetAt: now + 302400 }, monthly: null, weeklyPace: null, fiveHourState: "unknown" },
          { provider: "openai-codex", accountRef: "weekly-rejected", source: "wham-usage", updatedAt: now, stale: false, error: null, fiveHour: null, weekly: { usedPercent: 40, resetAt: now + 302400, status: "rejected" }, monthly: null, weeklyPace: 0.8, fiveHourState: "absent" },
        ]);
      }
      expect(vendor).not.toHaveBeenCalled();
      expect(token).not.toHaveBeenCalled();
      expect(quota.poll).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); vendor.mockRestore(); token.mockRestore(); }
  });

  it("returns a generic uncached error when quota storage fails", async () => {
    quota.list.mockImplementationOnce(() => { throw new Error("sensitive credential detail"); });
    const { api } = await import("./api.core.js");
    const response = await api.request("/admin/model-quota");
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Failed to read model quota" });
  });

  it("reports the status of each published CLI runtime in display-name order", async () => {
    publishRuntimes(
      cliRuntime("provider", "Provider CLI", async () => ({ installed: true })),
      cliRuntime("missing", "Missing CLI", async () => ({ installed: false })),
      cliRuntime("no-hook", "No Hook CLI"),
      cliRuntime("broken", "Broken CLI", async () => { throw new Error("Cannot check"); }),
      cliRuntime("login", "Login CLI", async () => ({ installed: true, signedIn: false, loginCommand: "login-cli auth" })),
      cliRuntime("example", "Example CLI", async () => ({
        installed: true, signedIn: true, binaryPath: "/opt/example/bin/tool", version: "2.3.4",
      })),
    );
    const { api } = await import("./api.core.js");

    const response = await api.request("/runtimes/status");

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual([
      { id: "broken", displayName: "Broken CLI", state: "unknown" },
      { id: "example", displayName: "Example CLI", state: "signed-in", installed: true, signedIn: true, path: "/opt/example/bin/tool", version: "2.3.4" },
      { id: "login", displayName: "Login CLI", state: "signed-out", installed: true, signedIn: false, loginCommand: "login-cli auth" },
      { id: "missing", displayName: "Missing CLI", state: "not-installed", installed: false },
      { id: "no-hook", displayName: "No Hook CLI", state: "unknown" },
      { id: "provider", displayName: "Provider CLI", state: "installed", installed: true },
    ]);
  });

  it("shares current CLI checks and refreshes the cache after a forced check or runtime change", async () => {
    let version = "1.0.0";
    const status = vi.fn(async () => ({ installed: true, version }));
    publishRuntimes(cliRuntime("example", "Example CLI", status));
    const { api } = await import("./api.core.js");
    const read = async (query = "") => (await api.request(`/runtimes/status${query}`)).json();

    const replies = await Promise.all([read(), read()]);
    for (const reply of replies) expect(reply).toMatchObject([{ version: "1.0.0" }]);
    version = "2.0.0";
    expect(await read()).toMatchObject([{ version: "1.0.0" }]);
    expect(status).toHaveBeenCalledTimes(1);
    expect(await read("?refresh=1")).toMatchObject([{ version: "2.0.0" }]);
    expect(await read()).toMatchObject([{ version: "2.0.0" }]);
    expect(status).toHaveBeenCalledTimes(2);

    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(Date.now() + 31_000);
    try {
      version = "3.0.0";
      expect(await read()).toMatchObject([{ version: "3.0.0" }]);
      publishRuntimes(cliRuntime("example", "Updated CLI", async () => ({ installed: false })));
      expect(await read()).toEqual([{ id: "example", displayName: "Updated CLI", installed: false, state: "not-installed" }]);
      extensionRuntime.publish([]);
      expect(await read()).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("conceals CLI status on multi-user gateways without probing the host", async () => {
    multiUserState.loaded = true;
    const status = vi.fn(async () => ({ installed: true }));
    publishRuntimes(cliRuntime("example", "Example CLI", status));
    const { api } = await import("./api.core.js");

    const response = await api.request("/runtimes/status?refresh=1");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found" });
    expect(status).not.toHaveBeenCalled();
  });

  it("reports a stalled CLI as unavailable while keeping the result from a fast CLI", async () => {
    const fast = vi.fn(async () => ({ installed: true, signedIn: true }));
    publishRuntimes(
      cliRuntime("slow", "A Slow CLI", () => new Promise(() => {})),
      cliRuntime("fast", "Fast CLI", fast),
    );
    const { api } = await import("./api.core.js");

    vi.useFakeTimers();
    try {
      const request = api.request("/runtimes/status");
      await vi.advanceTimersByTimeAsync(1);
      expect(fast).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(7_999);
      expect(await (await request).json()).toEqual([
        { id: "slow", displayName: "A Slow CLI", state: "unknown" },
        { id: "fast", displayName: "Fast CLI", installed: true, signedIn: true, state: "signed-in" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns an empty agent list without default resolution errors", async () => {
    const { api } = await import("./api.core.js");

    const response = await api.request(new Request("http://localhost/agents"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("names the runtime of non-Pi agents even when their extension is unavailable", async () => {
    publishRuntimes(cliRuntime("example", "Example CLI"));
    getActiveAgents.mockReturnValue([
      { id: "local", name: "Local", sdk: "example" },
      { id: "offline", name: "Offline", sdk: "offline-cli" },
      { id: "built-in", name: "Built-in", sdk: "pi" },
      { id: "default", name: "Default" },
    ]);
    const { api } = await import("./api.core.js");

    const response = await api.request("/agents");

    expect(response.status).toBe(200);
    const agents = await response.json();
    expect(agents).toMatchObject([
      { id: "local", runtimeName: "Example CLI" },
      { id: "offline", runtimeName: "offline-cli" },
      { id: "built-in", sdk: "pi" },
      { id: "default", sdk: "pi" },
    ]);
    expect(agents[2]).not.toHaveProperty("runtimeName");
    expect(agents[3]).not.toHaveProperty("runtimeName");
  });

  it("returns fresh workspace suggestions on every request", async () => {
    const workspace = await fs.mkdtemp(path.join("/tmp", "mage-api-suggestions-"));
    getAgent.mockReturnValue({ id: "alpha", name: "Alpha", workspace });
    const { api } = await import("./api.core.js");
    const missing = await api.request(
      new Request("http://localhost/agents/alpha/suggestions")
    );
    expect(await missing.json()).toEqual([]);
    await fs.writeFile(
      path.join(workspace, "suggestions.yaml"),
      "- title: First\n  prompt: First prompt\n"
    );

    const first = await api.request(
      new Request("http://localhost/agents/alpha/suggestions")
    );
    expect(await first.json()).toEqual([{ title: "First", prompt: "First prompt" }]);

    await fs.writeFile(
      path.join(workspace, "suggestions.yaml"),
      "- title: Updated\n  prompt: Updated prompt\n"
    );
    const second = await api.request(
      new Request("http://localhost/agents/alpha/suggestions")
    );
    expect(await second.json()).toEqual([
      { title: "Updated", prompt: "Updated prompt" },
    ]);
    await fs.rm(workspace, { recursive: true });
  });

  it("marks the configured default project manager on visible agents", async () => {
    const agents = [
      {
        id: "alpha",
        name: "Alpha",
        model: { provider: "anthropic", model: "claude" },
      },
      {
        id: "beta",
        name: "Beta",
        model: { provider: "anthropic", model: "claude" },
      },
    ];
    getActiveAgents.mockReturnValue(agents);
    loadConfigValue = {
      branding: undefined,
      agents,
      defaultProjectManager: "beta",
    };
    const { api } = await import("./api.core.js");

    const response = await api.request(new Request("http://localhost/agents"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      expect.objectContaining({
        id: "alpha",
        isDefaultProjectManager: false,
      }),
      expect.objectContaining({
        id: "beta",
        isDefaultProjectManager: true,
      }),
    ]);
  });

  it("redacts model and workspace from non-admin multi-user agent lists", async () => {
    const agents = [
      {
        id: "alpha",
        name: "Alpha",
        model: { provider: "anthropic", model: "claude" },
        workspace: "/tmp/alpha",
      },
    ];
    getActiveAgents.mockReturnValue(agents);
    loadConfigValue = {
      branding: undefined,
      agents,
    };
    multiUserState.loaded = true;
    multiUserState.authContext = {
      user: { id: "user-1", role: "user" },
      session: { id: "session-1", userId: "user-1" },
    };
    const { api } = await import("./api.core.js");

    const response = await api.request(new Request("http://localhost/agents"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      expect.not.objectContaining({
        model: expect.anything(),
        workspace: expect.anything(),
      }),
    ]);
  });

  it("keeps model and workspace for admin multi-user agent lists", async () => {
    const agents = [
      {
        id: "alpha",
        name: "Alpha",
        model: { provider: "anthropic", model: "claude" },
        workspace: "/tmp/alpha",
      },
    ];
    getActiveAgents.mockReturnValue(agents);
    loadConfigValue = {
      branding: undefined,
      agents,
    };
    multiUserState.loaded = true;
    multiUserState.authContext = {
      user: { id: "admin-1", role: "admin" },
      session: { id: "session-1", userId: "admin-1" },
    };
    const { api } = await import("./api.core.js");

    const response = await api.request(new Request("http://localhost/agents"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      expect.objectContaining({
        model: { provider: "anthropic", model: "claude" },
        workspace: "/tmp/alpha",
      }),
    ]);
  });


  it("searches the caller's sidebar sessions, including project and CLI histories, without tool text", async () => {
    multiUserState.loaded = true;
    multiUserState.authContext = { user: { id: "alice" }, session: { id: "s", userId: "alice" } };
    getActiveAgents.mockReturnValue([{ id: "alpha", name: "Alpha", avatar: "🦊" }]);
    getSessionEntry.mockResolvedValue(null);
    const seed = async (owner: string, agent: string, session: string, metadata: unknown[] = []) => {
      const dir = path.join(configDir, "sessions", "users", owner, "history");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, `${agent}-${session}.jsonl`), [
        "malformed history line",
        JSON.stringify({ type: "history", role: "user", content: [{ type: "text", text: "PgBouncer question" }], timestamp: 1000 }),
        JSON.stringify({ type: "history", role: "assistant", content: [{ type: "thinking", thinking: "privatekeyword" }, { type: "toolCall", name: "tool", arguments: { query: "privatekeyword" } }, { type: "text", text: "The deep answer describes pooling." }], timestamp: 2000 }),
        ...metadata.map((entry) => JSON.stringify(entry)),
      ].join("\n"));
    };
    await seed("alice", "alpha", "project-chat", [{ type: "meta", key: "project", value: "project-1" }]);
    await seed("alice", "alpha", "cli-current");
    await seed("alice", "alpha", "subagent-current");
    await seed("alice", "alpha", "archived", [{ type: "meta", key: "archived", value: 3000 }]);
    await seed("alice", "alpha", "scheduler-nightly");
    await seed("alice", "hidden", "private");
    await seed("bob", "alpha", "teammate");
    const { api } = await import("./api.core.js");
    const response = await api.request("/agents/sessions/search?q=POOLING%20pgbouncer");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.items.map((item: { sessionId: string }) => item.sessionId).sort()).toEqual(["cli-current", "project-chat", "subagent-current"]);
    expect(body.items.find((item: { sessionId: string }) => item.sessionId === "project-chat")).toMatchObject({ agentId: "alpha", projectId: "project-1", avatar: "🦊", match: "content", snippet: "PgBouncer question", messageCount: 2 });
    expect(await (await api.request("/agents/sessions/search?q=privatekeyword")).json()).toEqual({ items: [] });
  });

  it("puts title matches first, orders both groups by activity and limits search to 50", async () => {
    const dir = path.join(configDir, "history");
    await fs.mkdir(dir, { recursive: true });
    getActiveAgents.mockReturnValue([{ id: "alpha", name: "Alpha" }]);
    getSessionEntry.mockResolvedValue(null);
    for (let i = 0; i < 55; i++) {
      const lines = [
        { type: "history", role: "user", content: [{ type: "text", text: "Ordinary opening" }], timestamp: Date.UTC(2026, 5, 1) + i * 1000 },
        { type: "history", role: "assistant", content: [{ type: "text", text: "The needle is deep in the answer" }], timestamp: Date.UTC(2026, 5, 1) + i * 1000 },
        ...(i < 2 ? [{ type: "meta", key: "title", value: "Needle title" }] : []),
      ];
      await fs.writeFile(path.join(dir, `2026-01-01T00-00-00-000Z_alpha-rank${i}.jsonl`), lines.map((entry) => JSON.stringify(entry)).join("\n"));
    }
    const { api } = await import("./api.core.js");
    const body = await (await api.request("/agents/sessions/search?q=needle")).json();
    expect(body.items).toHaveLength(50);
    expect(body.items.slice(0, 3).map((item: { sessionId: string; match: string }) => [item.sessionId, item.match])).toEqual([["rank1", "title"], ["rank0", "title"], ["rank54", "content"]]);
    expect(body.items[49].sessionId).toBe("rank7");
  });

  it("uses the session id label for assistant-only history and returns no results for blank queries", async () => {
    const dir = path.join(configDir, "history");
    await fs.mkdir(dir, { recursive: true });
    getActiveAgents.mockReturnValue([{ id: "alpha", name: "Alpha" }]);
    getSessionEntry.mockResolvedValue(null);
    await fs.writeFile(path.join(dir, "alpha-assistant-only-42.jsonl"), JSON.stringify({ type: "history", role: "assistant", content: [{ type: "text", text: "An answer without a question" }], timestamp: 1000 }));
    const { api } = await import("./api.core.js");
    for (const query of ["", "?q=", "?q=%20%09%0A"]) {
      expect(await (await api.request(`/agents/sessions/search${query}`)).json()).toEqual({ items: [] });
    }
    const body = await (await api.request("/agents/sessions/search?q=ONLY-42")).json();
    expect(body.items).toEqual([expect.objectContaining({ sessionId: "assistant-only-42", firstUserMessage: "", match: "title" })]);
  });

  it("does not sort renamed sessions by file mtime", async () => {
    const sessionsDir = path.join(configDir, "history");
    await fs.mkdir(sessionsDir, { recursive: true });
    getActiveAgents.mockReturnValue([
      { id: "alpha", name: "Alpha", avatar: "🦊" },
    ]);
    getSessionEntry.mockResolvedValue(null);
    await fs.writeFile(
      path.join(sessionsDir, "2026-05-29T10-00-00-000Z_alpha-old.jsonl"),
      [
        JSON.stringify({
          type: "history",
          role: "user",
          content: [{ type: "text", text: "old" }],
          timestamp: 1000,
        }),
        JSON.stringify({
          type: "meta",
          key: "title",
          value: "renamed",
          timestamp: 3000,
        }),
      ].join("\n") + "\n"
    );
    await fs.writeFile(
      path.join(sessionsDir, "2026-05-29T10-01-00-000Z_alpha-new.jsonl"),
      JSON.stringify({
        type: "history",
        role: "user",
        content: [{ type: "text", text: "new" }],
        timestamp: 2000,
      }) + "\n"
    );
    const { api } = await import("./api.core.js");

    const response = await api.request(
      new Request("http://localhost/agents/sessions")
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(
      body.items.map((item: { sessionId: string }) => item.sessionId)
    ).toEqual(["new", "old"]);
    expect(body.items[1]).toMatchObject({ title: "renamed", avatar: "🦊" });
  });

  it("round-trips append-only pins and reads the latest metadata without changing recency", async () => {
    const sessionsDir = path.join(configDir, "history");
    await fs.mkdir(sessionsDir, { recursive: true });
    getActiveAgents.mockReturnValue([{ id: "alpha", name: "Alpha" }]);
    getSessionEntry.mockResolvedValue(null);
    const file = path.join(sessionsDir, "alpha-pinnable.jsonl");
    const history = JSON.stringify({
      type: "history", role: "user", timestamp: Date.now(),
      content: [{ type: "text", text: "Keep this chat" }],
    }) + "\n";
    await fs.writeFile(file, history);
    const { api } = await import("./api.core.js");
    const list = async () => {
      const response = await api.request(new Request("http://localhost/agents/sessions"));
      return (await response.json()).items[0];
    };
    const initial = await list();
    expect(initial.pinned).toBeNull();
    const patch = (body: unknown) => api.request(new Request(
      "http://localhost/agents/alpha/sessions/pinnable", {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }
    ));
    const pin = await patch({ pinned: true, title: "Saved" });
    expect(pin.status).toBe(200);
    expect((await pin.json()).pinned).toEqual(expect.any(Number));
    expect(await list()).toMatchObject({ title: "Saved", pinned: expect.any(Number), lastActivity: initial.lastActivity });
    expect((await patch({ pinned: false })).status).toBe(200);
    expect(await list()).toMatchObject({ title: "Saved", pinned: null, lastActivity: initial.lastActivity });
    expect((await patch({ pinned: true })).status).toBe(200);
    expect((await list()).pinned).toEqual(expect.any(Number));
    const raw = await fs.readFile(file, "utf8");
    expect(raw.startsWith(history)).toBe(true);
    expect(raw.trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.key === "pinned").map((entry) => entry.value)).toEqual([expect.any(Number), null, expect.any(Number)]);
    expect((await patch({ pinned: "yes" })).status).toBe(400);
    expect(await fs.readFile(file, "utf8")).toBe(raw);
  });

  it("archives sessions, guards MAIN, and filters with includeArchived query param", async () => {
    const sessionsDir = path.join(configDir, "history");
    await fs.mkdir(sessionsDir, { recursive: true });
    getActiveAgents.mockReturnValue([{ id: "alpha", name: "Alpha" }]);
    const history = JSON.stringify({
      type: "history", role: "user", timestamp: Date.now(),
      content: [{ type: "text", text: "Archive test" }],
    }) + "\n";
    await fs.writeFile(path.join(sessionsDir, "alpha-archivable.jsonl"), history);
    await fs.writeFile(path.join(sessionsDir, "alpha-main.jsonl"), history);
    getSessionEntry.mockImplementation(async (agentId: string, key: string) => {
      if (key === "main") return { sessionId: "main", updatedAt: Date.now() };
      return null;
    });
    const { api } = await import("./api.core.js");
    const list = async (includeArchived = false) => {
      const url = includeArchived ? "http://localhost/agents/sessions?includeArchived=1" : "http://localhost/agents/sessions";
      const response = await api.request(new Request(url));
      return (await response.json()).items;
    };
    const patch = (sessionId: string, body: unknown) => api.request(new Request(
      `http://localhost/agents/alpha/sessions/${sessionId}`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }
    ));
    const initial = await list();
    expect(initial.length).toBe(2);
    expect(initial.every((s: { archived: unknown }) => s.archived === null)).toBe(true);
    const archive = await patch("archivable", { archived: true });
    expect(archive.status).toBe(200);
    expect((await archive.json()).archived).toEqual(expect.any(Number));
    const afterArchive = await list();
    expect(afterArchive.length).toBe(1);
    expect(afterArchive[0].sessionId).toBe("main");
    const withArchived = await list(true);
    expect(withArchived.length).toBe(2);
    const archivedSession = withArchived.find((s: { sessionId: string }) => s.sessionId === "archivable");
    expect(archivedSession?.archived).toEqual(expect.any(Number));
    const restore = await patch("archivable", { archived: false });
    expect(restore.status).toBe(200);
    expect((await restore.json()).archived).toBeNull();
    expect((await list()).length).toBe(2);
    const archiveMain = await patch("main", { archived: true });
    expect(archiveMain.status).toBe(400);
    expect((await archiveMain.json()).error).toBe("Main session cannot be archived");
    expect((await patch("archivable", { archived: "yes" })).status).toBe(400);
  });

  it("supports main-agent preferences through the single-user API without an auth user", async () => {
    getActiveAgents.mockReturnValue([{ id: "alpha", name: "Alpha" }]);
    const { api } = await import("./api.core.js");
    expect(await (await api.request("/me/main-agent")).json()).toEqual({ mainAgentId: null, accessible: false, pickerDismissedAt: null });
    const saved = await api.request("/me/main-agent", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mainAgentId: "alpha" }) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ mainAgentId: "alpha", accessible: true, pickerDismissedAt: null });
    expect(await (await api.request("/me/main-agent")).json()).toEqual({ mainAgentId: "alpha", accessible: true, pickerDismissedAt: null });
    expect((await api.request("/me/main-agent", { method: "DELETE" })).status).toBe(200);
  });

  it("scopes project CRUD and session membership to the requester, preserving chats on deletion", async () => {
    const { api } = await import("./api.core.js");
    multiUserState.loaded = true;
    const asUser = (id: string) => {
      multiUserState.authContext = { user: { id }, session: { id: `session-${id}`, userId: id } };
    };
    const request = (url: string, method = "GET", body?: unknown) => api.request(new Request(`http://localhost${url}`, {
      method, headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
    asUser("alice");
    expect((await request("/chat-projects", "POST", { name: " " })).status).toBe(400);
    const { setProjectInstructionsDepsForTests, resetProjectInstructionsDepsForTests } = await import("../maintenance/project-instructions.js");
    setProjectInstructionsDepsForTests({ complete: async () => "Drafted instructions" });
    asUser("purpose-user");
    const purposeProject = await (await request("/chat-projects", "POST", { name: "Purposeful" })).json();
    expect(purposeProject.instructions).toBeUndefined();
    expect((await request(`/chat-projects/${purposeProject.id}/instructions/draft`, "POST", { purpose: 5 })).status).toBe(400);
    expect((await request(`/chat-projects/${purposeProject.id}/instructions/draft`, "POST", { purpose: "  " })).status).toBe(400);
    expect((await request("/chat-projects/missing/instructions/draft", "POST", { purpose: "Q3 deck" })).status).toBe(404);
    const drafted = await request(`/chat-projects/${purposeProject.id}/instructions/draft`, "POST", { purpose: "Q3 deck" });
    expect(drafted.status).toBe(200);
    expect(await drafted.json()).toMatchObject({ id: purposeProject.id, instructions: "Drafted instructions" });
    asUser("alice");
    expect((await request(`/chat-projects/${purposeProject.id}/instructions/draft`, "POST", { purpose: "Q3 deck" })).status).toBe(404);
    resetProjectInstructionsDepsForTests();
    const created = await request("/chat-projects", "POST", { name: "Research" });
    expect(created.status).toBe(201);
    const project = await created.json();
    expect(await (await request(`/chat-projects/${project.id}`)).json()).toEqual(project);
    expect(await (await request(`/chat-projects/${project.id}`, "PATCH", { name: "Work" })).json()).toMatchObject({ name: "Work" });
    expect(await (await request(`/chat-projects/${project.id}`, "PATCH", { instructions: "Use primary sources." })).json()).toMatchObject({ name: "Work", instructions: "Use primary sources." });
    expect((await request(`/chat-projects/${project.id}`, "PATCH", { instructions: 5 })).status).toBe(400);
    expect(await (await request(`/chat-projects/${project.id}`, "PATCH", { instructions: "" })).json()).toMatchObject({ instructions: "" });
    loadConfigValue.agents = [{ id: "alpha" }];
    getActiveAgents.mockReturnValue([{ id: "alpha", name: "Alpha" }]);
    getSessionEntry.mockResolvedValue(null);
    const dir = path.join(configDir, "sessions", "users", "alice", "history");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "alpha-groupable.jsonl");
    await fs.writeFile(file, JSON.stringify({ type: "history", role: "user", timestamp: 1000, content: [{ type: "text", text: "Hello" }] }) + "\n");
    const sessionUrl = "/agents/alpha/sessions/groupable";
    const list = async () => (await (await request("/agents/sessions")).json()).items[0];
    const initial = await list();
    expect(initial).toMatchObject({ projectId: null });
    expect((await request(sessionUrl, "PATCH", { projectId: project.id })).status).toBe(200);
    expect(await list()).toMatchObject({ projectId: project.id, lastActivity: initial.lastActivity });
    expect((await request(sessionUrl, "PATCH", { projectId: "../escape", title: "Wrong" })).status).toBe(400);
    expect((await request(sessionUrl, "PATCH", { projectId: "missing" })).status).toBe(404);
    expect((await request(sessionUrl, "PATCH", { projectId: 42 })).status).toBe(400);
    expect((await request(sessionUrl, "PATCH", { projectId: null })).status).toBe(200);
    expect(await list()).toMatchObject({ projectId: null });
    expect((await request(sessionUrl, "PATCH", { projectId: project.id })).status).toBe(200);
    asUser("bob");
    expect(await (await request("/chat-projects")).json()).toEqual({ items: [] });
    for (const method of ["GET", "PATCH", "DELETE"]) {
      expect((await request(`/chat-projects/${project.id}`, method, method === "PATCH" ? { name: "Stolen" } : undefined)).status).toBe(404);
    }
    const otherHistory = path.join(configDir, "sessions", "users", "bob", "history");
    const otherFile = path.join(otherHistory, "alpha-groupable.jsonl");
    await fs.mkdir(otherHistory, { recursive: true });
    await fs.writeFile(otherFile, await fs.readFile(file));
    expect((await request(sessionUrl, "PATCH", { projectId: project.id })).status).toBe(404);
    asUser("alice");
    const removedAgentFile = path.join(dir, "removed-agent-archived.jsonl");
    await fs.writeFile(removedAgentFile, await fs.readFile(file));
    expect((await request(`/chat-projects/${project.id}`, "DELETE")).status).toBe(200);
    expect(await list()).toMatchObject({ projectId: null, lastActivity: initial.lastActivity, messageCount: 1 });
    expect((await fs.readFile(removedAgentFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).at(-1)).toMatchObject({ key: "project", value: null });
    expect(await fs.readFile(otherFile, "utf8")).toContain(project.id);
    expect(await (await request("/chat-projects")).json()).toEqual({ items: [] });
    multiUserState.loaded = false;
    multiUserState.authContext = null;
    expect((await request("/chat-projects", "POST", { name: "Personal" })).status).toBe(201);
    expect((await (await request("/chat-projects")).json()).items).toHaveLength(1);
  });

  it("excludes ephemeral compact sessions from the sidebar listing", async () => {
    const sessionsDir = path.join(configDir, "history");
    await fs.mkdir(sessionsDir, { recursive: true });
    getActiveAgents.mockReturnValue([
      { id: "alpha", name: "Alpha", avatar: "🦊" },
    ]);
    getSessionEntry.mockResolvedValue(null);
    await fs.writeFile(
      path.join(sessionsDir, "2026-05-29T10-00-00-000Z_alpha-real.jsonl"),
      JSON.stringify({
        type: "history",
        role: "user",
        content: [{ type: "text", text: "real" }],
        timestamp: 1000,
      }) + "\n"
    );
    await fs.writeFile(
      path.join(
        sessionsDir,
        "2026-05-29T10-01-00-000Z_alpha-compact:real:abc123.jsonl"
      ),
      [
        JSON.stringify({
          type: "history",
          role: "user",
          content: [{ type: "text", text: "Summarize the conversation" }],
          timestamp: 2000,
        }),
        JSON.stringify({
          type: "history",
          role: "assistant",
          content: [{ type: "text", text: "summary" }],
          timestamp: 2001,
        }),
      ].join("\n") + "\n"
    );
    const { api } = await import("./api.core.js");

    const response = await api.request(
      new Request("http://localhost/agents/sessions")
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(
      body.items.map((item: { sessionId: string }) => item.sessionId)
    ).toEqual(["real"]);
  });

  it("rejects unsafe explicit session ids", async () => {
    const { api } = await import("./api.core.js");

    const historyResponse = await api.request(
      new Request("http://localhost/agents/alpha/history?sessionId=../bad")
    );
    const compactResponse = await api.request(
      new Request("http://localhost/agents/alpha/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "../bad" }),
      })
    );
    const dotDotResponse = await api.request(
      new Request("http://localhost/agents/alpha/history?sessionId=..")
    );
    const delimitedDotDotResponse = await api.request(
      new Request("http://localhost/agents/alpha/history?sessionId=foo:..:bar")
    );
    const renameResponse = await api.request(
      new Request("http://localhost/agents/alpha/sessions/..%2Fbad", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "bad" }),
      })
    );

    expect(historyResponse.status).toBe(400);
    expect(dotDotResponse.status).toBe(400);
    expect(delimitedDotDotResponse.status).toBe(400);
    expect(compactResponse.status).toBe(400);
    expect(renameResponse.status).toBe(400);
  });

  it.each(["low", "bogus"])("accepts a legacy HTTP effort of %s without forwarding it", async (thinkLevel) => {
    const { api } = await import("./api.core.js");
    const response = await api.request("/agents/alpha/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello", sessionId: "synthetic", thinkLevel }),
    });
    expect(response.status).toBe(200);
    expect(runAgent).toHaveBeenCalledOnce();
    expect(runAgent.mock.calls[0][0]).not.toHaveProperty("thinkLevel");
  });

  it("strips a caller device token at the REST boundary", async () => {
    const { api } = await import("./api.core.js");
    const response = await api.request(new Request("http://localhost/agents/alpha/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hello", sessionId: "synthetic", deviceTurnToken: "synthetic-token" }),
    }));
    expect(response.status).toBe(200);
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ deviceTurnToken: undefined }));
  });

  it("passes a resolved session through to runAgent", async () => {
    const { api } = await import("./api.core.js");

    const response = await api.request(
      new Request("http://localhost/agents/alpha/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: "/new hello",
          sessionKey: "main",
        }),
      })
    );

    expect(response.status).toBe(200);
    expect(resolveSessionId).toHaveBeenCalledTimes(1);
    expect(runAgent).toHaveBeenCalledWith({
      agentId: "alpha",
      userId: undefined,
      message: "/new hello",
      sessionId: undefined,
      sessionKey: undefined,
      resolvedSession: {
        sessionId: "resolved-1",
        sessionKey: "main",
        message: "hello",
        isNew: true,
      },
      context: undefined,
      extensionRuntime: expect.any(Object),
      source: "web",
    });
  });

  it("passes web user context to runAgent in multi-user mode", async () => {
    multiUserState.loaded = true;
    multiUserState.authContext = {
      user: { id: "user-1", name: "Thinh" },
      session: { id: "session-1", userId: "user-1" },
    };
    const { api } = await import("./api.core.js");

    const response = await api.request(
      new Request("http://localhost/agents/alpha/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: "hello",
          sessionKey: "main",
        }),
      })
    );

    expect(response.status).toBe(200);
    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        context: { kind: "web", name: "Thinh" },
        source: "web",
      })
    );
  });

  it("compacts an explicit web session without resolving main", async () => {
    const { api } = await import("./api.core.js");

    const response = await api.request(
      new Request("http://localhost/agents/alpha/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionKey: "main", sessionId: "past-1" }),
      })
    );

    expect(response.status).toBe(200);
    expect(getSessionEntry).not.toHaveBeenCalled();
    expect(compactAgentSession).toHaveBeenCalledWith({
      agentId: "alpha",
      sessionKey: "main",
      sessionId: "past-1",
      userId: undefined,
      extensionRuntime: expect.any(Object),
      context: undefined,
    });
  });

  it("compacts the resolved web session", async () => {
    getSessionEntry.mockResolvedValue({
      sessionId: "resolved-1",
      updatedAt: 1,
      createdAt: 1,
    });
    const { api } = await import("./api.core.js");

    const response = await api.request(
      new Request("http://localhost/agents/alpha/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionKey: "main" }),
      })
    );

    expect(response.status).toBe(200);
    expect(compactAgentSession).toHaveBeenCalledWith({
      agentId: "alpha",
      sessionKey: "main",
      sessionId: "resolved-1",
      userId: undefined,
      extensionRuntime: expect.any(Object),
      context: undefined,
    });
    expect(await response.json()).toEqual({
      sessionId: "resolved-1",
      summary: "Compacted summary",
      keptMessages: 8,
    });
  });

  describe("webhook credential settings", () => {
    let workspace: string;
    const signIn = (id: string, role = "user") => {
      multiUserState.loaded = true;
      multiUserState.authContext = { user: { id, name: id, role }, session: { id: `session-${id}`, userId: id } };
    };
    beforeEach(async () => {
      workspace = await fs.mkdtemp(path.join(os.tmpdir(), "webhook-api-"));
      await fs.writeFile(path.join(workspace, "agent.yaml"), "id: alpha\nname: Alpha\nmodel:\n  provider: openai\n  model: test\nwebhooks:\n  incoming:\n    prompt: private prompt\n    signingSecret: $env:INCOMING_SECRET\n");
      const agent = { ...parse(await fs.readFile(path.join(workspace, "agent.yaml"), "utf8")), workspaceDir: workspace, workspace: "/wrong/template" };
      loadConfigValue = { agents: [agent], extensions: { multiUser: { enabled: true } }, server: { baseUrl: "https://hooks.example.test/" } };
      reloadConfig.mockImplementation(() => loadConfigValue);
      await fs.writeFile(path.join(configDir, "webhook-secrets.json"), JSON.stringify({ "alpha:incoming": "abc123" }));
      signIn("alice", "admin");
    });
    afterEach(async () => {
      await fs.rm(workspace, { recursive: true, force: true });
      reloadConfig.mockImplementation(() => loadConfigValue);
    });
    const URL_ALPHA = "https://hooks.example.test/hooks/alpha/incoming/abc123";
    const EDITABLE = { prompt: "private prompt", langfuseTracing: true, maxPayloadSize: 1048576, verification: null, hasSigningSecret: true };
    it("lists settings, the URL and the editable fields, never a signing secret", async () => {
      const { api } = await import("./api.core.js");
      const response = await api.request("/agents/alpha/webhooks");
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual([{ name: "incoming", credentialMode: "team", enabled: true, pendingApproval: false, url: URL_ALPHA, ...EDITABLE }]);
      expect(text).not.toContain("INCOMING_SECRET");
    });
    it("falls back to the gateway host and port when no baseUrl is set", async () => {
      loadConfigValue = { ...loadConfigValue, server: undefined, gateway: { host: "127.0.0.1", port: 4100 } };
      const { api } = await import("./api.core.js");
      const [item] = await (await api.request("/agents/alpha/webhooks")).json() as { url: string }[];
      expect(item.url).toBe("http://127.0.0.1:4100/hooks/alpha/incoming/abc123");
    });
    it("persists enabled false and true and returns them", async () => {
      reloadConfig.mockImplementation(() => {
        loadConfigValue = { ...loadConfigValue, agents: [{ ...parse(readFileSync(path.join(workspace, "agent.yaml"), "utf8")), workspaceDir: workspace }] };
        return loadConfigValue;
      });
      const { api } = await import("./api.core.js");
      const patch = (body: unknown) => api.request("/agents/alpha/webhooks/incoming", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const off = await patch({ enabled: false });
      expect(off.status).toBe(200);
      expect(await off.json()).toEqual({ name: "incoming", credentialMode: "team", enabled: false, pendingApproval: false, url: URL_ALPHA, ...EDITABLE });
      expect(parse(await fs.readFile(path.join(workspace, "agent.yaml"), "utf8")).webhooks.incoming.enabled).toBe(false);
      expect(await (await api.request("/agents/alpha/webhooks")).json()).toMatchObject([{ enabled: false }]);
      const on = await patch({ enabled: true });
      expect(await on.json()).toMatchObject({ enabled: true });
      expect(parse(await fs.readFile(path.join(workspace, "agent.yaml"), "utf8")).webhooks.incoming).not.toHaveProperty("enabled");
      const both = await patch({ enabled: false, credentialMode: "owner" });
      expect(await both.json()).toMatchObject({ enabled: false, credentialMode: "owner", ownerUserId: "alice" });
    });
    it("rejects invalid or empty webhook patches", async () => {
      const { api } = await import("./api.core.js");
      for (const body of [{}, { enabled: "no" }, { credentialMode: "x" }, { enabled: true, nickname: "x" }, { prompt: "" }, { maxPayloadSize: 0 }, { maxPayloadSize: 1.5 }, { verification: { location: "body", fieldName: "x" } }, { langfuseTracing: "yes" }]) {
        const response = await api.request("/agents/alpha/webhooks/incoming", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        expect(response.status).toBe(400);
      }
    });
    it("forbids non-owners from toggling an owned webhook", async () => {
      await fs.appendFile(path.join(workspace, "agent.yaml"), "    credentialMode: owner\n    ownerUserId: alice\n");
      signIn("bob", "superadmin");
      const { api } = await import("./api.core.js");
      const response = await api.request("/agents/alpha/webhooks/incoming", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
      expect(response.status).toBe(403);
      expect(parse(await fs.readFile(path.join(workspace, "agent.yaml"), "utf8")).webhooks.incoming).not.toHaveProperty("enabled");
    });
    it("claims the fork webhook for the authenticated session user and reloads it", async () => {
      reloadConfig.mockImplementation(() => {
        loadConfigValue = { ...loadConfigValue, agents: [{ ...parse(readFileSync(path.join(workspace, "agent.yaml"), "utf8")), workspaceDir: workspace }] };
        return loadConfigValue;
      });
      const { api } = await import("./api.core.js");
      const response = await api.request("/agents/alpha/webhooks/incoming", {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ credentialMode: "owner" }),
      });
      expect(response.status).toBe(200);
      const owned = { name: "incoming", credentialMode: "owner", enabled: true, pendingApproval: false, url: URL_ALPHA, ownerUserId: "alice", ownerDisplayName: "Alice", ...EDITABLE };
      expect(await response.json()).toEqual(owned);
      expect(await (await api.request("/agents/alpha/webhooks")).json()).toEqual([owned]);
      expect(parse(await fs.readFile(path.join(workspace, "agent.yaml"), "utf8")).webhooks.incoming).toMatchObject({ credentialMode: "owner", ownerUserId: "alice" });
      expect(reconcileExternal).toHaveBeenCalledOnce();
    });
    it("rejects owner requests without an authenticated user in either install mode", async () => {
      const { api } = await import("./api.core.js");
      multiUserState.authContext = null;
      for (const loaded of [true, false]) {
        multiUserState.loaded = loaded;
        const response = await api.request("/agents/alpha/webhooks/incoming", {
          method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ credentialMode: "owner" }),
        });
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "Owner credentials require an authenticated user" });
      }
      expect(parse(await fs.readFile(path.join(workspace, "agent.yaml"), "utf8")).webhooks.incoming.ownerUserId).toBeUndefined();
    });
    it("rejects a client-supplied owner without changing the webhook", async () => {
      const original = await fs.readFile(path.join(workspace, "agent.yaml"), "utf8");
      const { api } = await import("./api.core.js");
      const response = await api.request("/agents/alpha/webhooks/incoming", {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ credentialMode: "owner", ownerUserId: "bob" }),
      });
      expect(response.status).toBe(400);
      expect(await fs.readFile(path.join(workspace, "agent.yaml"), "utf8")).toBe(original);
      expect(reloadConfig).not.toHaveBeenCalled();
    });
    it("forbids non-owners including superadmins from changing or taking over an owned webhook", async () => {
      await fs.appendFile(path.join(workspace, "agent.yaml"), "    credentialMode: owner\n    ownerUserId: alice\n");
      const original = await fs.readFile(path.join(workspace, "agent.yaml"), "utf8");
      const { api } = await import("./api.core.js");
      for (const role of ["user", "superadmin"]) {
        signIn("bob", role);
        for (const credentialMode of ["team", "owner"]) {
          const response = await api.request("/agents/alpha/webhooks/incoming", {
            method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ credentialMode }),
          });
          expect(response.status).toBe(403);
          expect(await response.json()).toEqual({ error: "Only the webhook owner can change its credentials" });
        }
      }
      expect(await fs.readFile(path.join(workspace, "agent.yaml"), "utf8")).toBe(original);
    });
    it("lets the owner restore Team credentials and clears the persisted owner", async () => {
      await fs.appendFile(path.join(workspace, "agent.yaml"), "    credentialMode: owner\n    ownerUserId: alice\n");
      const { api } = await import("./api.core.js");
      const response = await api.request("/agents/alpha/webhooks/incoming", {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ credentialMode: "team" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ name: "incoming", credentialMode: "team", enabled: true, pendingApproval: false, url: URL_ALPHA, ...EDITABLE });
      expect(parse(await fs.readFile(path.join(workspace, "agent.yaml"), "utf8")).webhooks.incoming).toEqual({ prompt: "private prompt", signingSecret: "$env:INCOMING_SECRET", credentialMode: "team" });
    });
    it("requires agent configuration access on both endpoints", async () => {
      multiUserState.agentAccess = false;
      const { api } = await import("./api.core.js");
      expect((await api.request("/agents/alpha/webhooks")).status).toBe(403);
      expect((await api.request("/agents/alpha/webhooks/incoming", {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ credentialMode: "owner" }),
      })).status).toBe(403);
      expect(reloadConfig).not.toHaveBeenCalled();
    });
    describe("create, edit, delete and rotate", () => {
      const yamlPath = () => path.join(workspace, "agent.yaml");
      const readHooks = async () => parse(await fs.readFile(yamlPath(), "utf8"), { merge: true }).webhooks as Record<string, Record<string, unknown>>;
      const readEnv = async () => fs.readFile(path.join(workspace, ".env"), "utf8").catch(() => "");
      const readSecretBytes = () => fs.readFile(path.join(configDir, "webhook-secrets.json"));
      const readSecrets = async () => JSON.parse((await readSecretBytes()).toString("utf8")) as Record<string, string>;
      const send = async (method: string, url: string, body?: unknown) => {
        const { api } = await import("./api.core.js");
        return api.request(url, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      };
      beforeEach(() => {
        reloadConfig.mockImplementation(() => {
          const reloaded = yaml.load(readFileSync(yamlPath(), "utf8")) as Record<string, unknown>;
          loadConfigValue = { ...loadConfigValue, agents: [{ ...reloaded, workspaceDir: workspace }] };
          return loadConfigValue;
        });
      });

      it("creates an enabled webhook with its URL and answers 409 for a taken name", async () => {
        const response = await send("POST", "/agents/alpha/webhooks", { name: "github-push", prompt: "Summarise $WEBHOOK_PAYLOAD" });
        expect(response.status).toBe(201);
        const item = await response.json() as Record<string, unknown>;
        expect(item).toMatchObject({ name: "github-push", enabled: true, pendingApproval: false, credentialMode: "team", prompt: "Summarise $WEBHOOK_PAYLOAD", hasSigningSecret: false });
        expect(item.url).toMatch(/^https:\/\/hooks\.example\.test\/hooks\/alpha\/github-push\/[0-9a-f]{64}$/);
        expect((await readSecrets())["alpha:github-push"]).toBe(String(item.url).split("/").pop());
        expect((await readHooks())["github-push"]).toEqual({ prompt: "Summarise $WEBHOOK_PAYLOAD" });
        expect(reconcileExternal).toHaveBeenCalled();
        const duplicate = await send("POST", "/agents/alpha/webhooks", { name: "github-push", prompt: "again" });
        expect(duplicate.status).toBe(409);
      });

      it("refuses bad names and a missing prompt without writing", async () => {
        const original = await fs.readFile(yamlPath(), "utf8");
        for (const body of [{ name: "a:b", prompt: "x" }, { name: "a/b", prompt: "x" }, { name: "-lead", prompt: "x" }, { name: "x".repeat(65), prompt: "x" }, { name: "ok" }, { name: "ok", prompt: "  " }, { name: "ok", prompt: "x", ownerUserId: "bob" }]) {
          const response = await send("POST", "/agents/alpha/webhooks", body);
          expect(response.status).toBe(400);
        }
        expect(await (await send("POST", "/agents/alpha/webhooks", { name: "a:b", prompt: "x" })).json()).toMatchObject({ field: "name" });
        expect(await fs.readFile(yamlPath(), "utf8")).toBe(original);
      });

      it("edits every editable field through one PATCH", async () => {
        const response = await send("PATCH", "/agents/alpha/webhooks/incoming", {
          prompt: "prompts/incoming.md", langfuseTracing: false, maxPayloadSize: 2048, verification: { location: "header", fieldName: "x-setup-token" },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ prompt: "prompts/incoming.md", langfuseTracing: false, maxPayloadSize: 2048, verification: { location: "header", fieldName: "x-setup-token" } });
        expect((await readHooks()).incoming).toEqual({ prompt: "prompts/incoming.md", signingSecret: "$env:INCOMING_SECRET", langfuseTracing: false, maxPayloadSize: 2048, verification: { location: "header", fieldName: "x-setup-token" } });
        await send("PATCH", "/agents/alpha/webhooks/incoming", { verification: null });
        expect((await readHooks()).incoming).not.toHaveProperty("verification");
      });

      it("returns a hand-written $env: prompt as its reference, round-trips it, and refuses other references", async () => {
        await fs.writeFile(yamlPath(), "id: alpha\nname: Alpha\nmodel:\n  provider: openai\n  model: test\nwebhooks:\n  incoming:\n    prompt: $env:HOOK_PROMPT\n");
        await fs.writeFile(path.join(workspace, ".env"), "HOOK_PROMPT=resolved prompt text\n");
        const listed = await (await send("GET", "/agents/alpha/webhooks")).text();
        expect(JSON.parse(listed)).toMatchObject([{ prompt: "$env:HOOK_PROMPT" }]);
        expect(listed).not.toContain("resolved prompt text");
        expect((await send("PATCH", "/agents/alpha/webhooks/incoming", { prompt: "$env:HOOK_PROMPT", maxPayloadSize: 4096 })).status).toBe(200);
        const original = await fs.readFile(yamlPath(), "utf8");
        for (const body of [{ prompt: "$env:GATEWAY_TOKEN" }, { prompt: "$secret:openai" }, { verification: { location: "payload", fieldName: "$env:GATEWAY_TOKEN" } }, { verification: { location: "payload", fieldName: "$secret:x" } }]) {
          const response = await send("PATCH", "/agents/alpha/webhooks/incoming", body);
          expect(response.status).toBe(400);
        }
        expect((await send("POST", "/agents/alpha/webhooks", { name: "other", prompt: "$env:HOOK_PROMPT" })).status).toBe(400);
        expect(await fs.readFile(yamlPath(), "utf8")).toBe(original);
      });

      it("stores a signing secret in .env behind a reference and never returns it", async () => {
        const response = await send("PATCH", "/agents/alpha/webhooks/incoming", { signingSecret: "whsec-test-value" });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("whsec-test-value");
        expect(JSON.parse(text)).toMatchObject({ hasSigningSecret: true });
        expect((await readHooks()).incoming.signingSecret).toBe("$env:WEBHOOK_INCOMING_SIGNING_SECRET");
        expect(await readEnv()).toBe("WEBHOOK_INCOMING_SIGNING_SECRET=whsec-test-value\n");
        expect(await (await send("GET", "/agents/alpha/webhooks")).text()).not.toContain("whsec-test-value");
        const cleared = await send("PATCH", "/agents/alpha/webhooks/incoming", { signingSecret: "" });
        expect(await cleared.json()).toMatchObject({ hasSigningSecret: false });
        expect((await readHooks()).incoming).not.toHaveProperty("signingSecret");
        expect(await readEnv()).not.toContain("WEBHOOK_INCOMING_SIGNING_SECRET");
      });

      it("refuses reference, multi-line and clashing signing secrets without writing", async () => {
        await fs.appendFile(yamlPath(), "  a-b:\n    prompt: first\n    signingSecret: $env:WEBHOOK_A_B_SIGNING_SECRET\n");
        const original = await fs.readFile(yamlPath(), "utf8");
        for (const signingSecret of ["$env:OPENAI_API_KEY", "line one\nline two", "carriage\rreturn"]) {
          const response = await send("PATCH", "/agents/alpha/webhooks/incoming", { signingSecret });
          expect(response.status).toBe(400);
        }
        const clash = await send("POST", "/agents/alpha/webhooks", { name: "a_b", prompt: "second", signingSecret: "whsec-other" });
        expect(clash.status).toBe(400);
        expect(await clash.json()).toMatchObject({ field: "signingSecret" });
        expect(await fs.readFile(yamlPath(), "utf8")).toBe(original);
        expect(await readEnv()).toBe("");
      });

      it("deletes the entry, its derived env var and its URL secret; the same name later gets a new secret", async () => {
        await send("PATCH", "/agents/alpha/webhooks/incoming", { signingSecret: "whsec-test-value" });
        await fs.appendFile(path.join(workspace, ".env"), "KEEP_ME=1\n");
        const response = await send("DELETE", "/agents/alpha/webhooks/incoming");
        expect(response.status).toBe(200);
        expect(await readHooks()).toEqual({});
        expect(await readEnv()).toBe("KEEP_ME=1\n");
        expect(await readSecrets()).not.toHaveProperty("alpha:incoming");
        const again = await (await send("POST", "/agents/alpha/webhooks", { name: "incoming", prompt: "new" })).json() as { url: string };
        expect(again.url).not.toBe(URL_ALPHA);
        expect((await send("DELETE", "/agents/alpha/webhooks/missing")).status).toBe(404);
      });

      it("keeps a signing secret another webhook still uses when deleting an unsigned twin", async () => {
        await fs.writeFile(path.join(workspace, ".env"), "WEBHOOK_A_B_SIGNING_SECRET=whsec-shared\n");
        await fs.appendFile(yamlPath(), "  a-b:\n    prompt: first\n    signingSecret: $env:WEBHOOK_A_B_SIGNING_SECRET\n  a_b:\n    prompt: second\n");
        expect((await send("DELETE", "/agents/alpha/webhooks/a_b")).status).toBe(200);
        expect(await readEnv()).toBe("WEBHOOK_A_B_SIGNING_SECRET=whsec-shared\n");
        expect(Object.keys(await readHooks())).toEqual(["incoming", "a-b"]);
      });

      it("keeps the URL secret of a webhook recreated while its delete is still finishing", async () => {
        const [deleted, created] = await Promise.all([
          send("DELETE", "/agents/alpha/webhooks/incoming"),
          send("POST", "/agents/alpha/webhooks", { name: "incoming", prompt: "recreated" }),
        ]);
        expect(deleted.status).toBe(200);
        expect(created.status).toBe(201);
        const { url } = await created.json() as { url: string };
        expect(url).not.toBe(URL_ALPHA);
        expect(url.split("/").pop()).toBe((await readSecrets())["alpha:incoming"]);
      });

      it("treats inherited object keys such as constructor as ordinary names", async () => {
        expect((await send("POST", "/agents/alpha/webhooks/constructor/rotate")).status).toBe(404);
        expect(await readSecrets()).toEqual({ "alpha:incoming": "abc123" });
        expect((await send("POST", "/agents/alpha/webhooks", { name: "constructor", prompt: "x" })).status).toBe(201);
      });

      it("regenerates the URL secret at once", async () => {
        const original = await fs.readFile(yamlPath(), "utf8");
        const response = await send("POST", "/agents/alpha/webhooks/incoming/rotate");
        expect(response.status).toBe(200);
        const { url } = await response.json() as { url: string };
        expect(url).not.toBe(URL_ALPHA);
        expect(url).toBe(`https://hooks.example.test/hooks/alpha/incoming/${(await readSecrets())["alpha:incoming"]}`);
        expect((await readSecrets())["alpha:incoming"]).not.toBe("abc123");
        expect(await fs.readFile(yamlPath(), "utf8")).toBe(original);
      });

      it.each([
        ["POST", "", { name: "new-hook", prompt: "New", signingSecret: "fixture-signing-value" }, "role"],
        ["PATCH", "/incoming", { signingSecret: "new-fixture-signing-value" }, "role"],
        ["DELETE", "/incoming", undefined, "access"],
        ["POST", "/incoming/rotate", undefined, "eligibility"],
      ] as const)("denies a queued %s %s when live authorization changes", async (method, suffix, body, revoke) => {
        const base = "/agents/alpha/webhooks";
        await send("PATCH", `${base}/incoming`, { signingSecret: "existing-fixture-signing-value" });
        const original = [await fs.readFile(yamlPath(), "utf8"), await readEnv(), await readSecretBytes()];
        const { default: lockfile } = await import("proper-lockfile");
        const release = await lockfile.lock(workspace, { realpath: false });
        const lock = vi.spyOn(lockfile, "lock");
        const response = send(method, `${base}${suffix}`, body);
        try {
          await vi.waitFor(() => expect(lock).toHaveBeenCalledWith(workspace, expect.anything()));
          // Leave the forwarded admin identity unchanged; only the live data changes.
          if (revoke === "role") multiUserState.liveRole = "user";
          else if (revoke === "access") multiUserState.agentAccess = false;
          else multiUserState.eligible = false;
        } finally {
          await release();
          lock.mockRestore();
          await response;
        }
        expect((await response).status).toBe(403);
        expect([await fs.readFile(yamlPath(), "utf8"), await readEnv(), await readSecretBytes()]).toEqual(original);
      });

      it.each([
        ["config", "admission"], ["registry", "admission"],
        ["config", "recheck"], ["registry", "recheck"],
      ] as const)("does not grant local webhook access when only %s signals multi-user at %s", async (signal, phase) => {
        const setMode = (multiUser: boolean) => {
          multiUserState.loaded = multiUser && signal === "registry";
          loadConfigValue = { ...loadConfigValue, extensions: { multiUser: { enabled: multiUser && signal === "config" } } };
        };
        signIn("bob");
        setMode(phase === "admission");
        await fs.appendFile(yamlPath(), "    credentialMode: owner\n    ownerUserId: alice\n");
        const original = [await fs.readFile(yamlPath(), "utf8"), await readSecretBytes()];
        const { default: lockfile } = await import("proper-lockfile");
        const release = await lockfile.lock(workspace, { realpath: false });
        const lock = vi.spyOn(lockfile, "lock");
        const response = send("POST", "/agents/alpha/webhooks/incoming/rotate");
        try {
          await vi.waitFor(() => expect(lock).toHaveBeenCalledWith(workspace, expect.anything()));
          setMode(phase === "recheck");
        } finally {
          await release();
          lock.mockRestore();
          await response;
        }
        expect((await response).status).toBe(403);
        expect([await fs.readFile(yamlPath(), "utf8"), await readSecretBytes()]).toEqual(original);
      });

      it("lets the local user manage an existing Mine webhook without matching its stored owner", async () => {
        multiUserState.loaded = false;
        multiUserState.authContext = null;
        loadConfigValue = { ...loadConfigValue, extensions: { multiUser: { enabled: false } } };
        await fs.appendFile(yamlPath(), "    credentialMode: owner\n    ownerUserId: previous-owner\n");
        const base = "/agents/alpha/webhooks";
        expect(await (await send("GET", base)).json()).toMatchObject([{ url: URL_ALPHA, ...EDITABLE }]);
        expect(await (await send("PATCH", `${base}/incoming`, { enabled: false })).json()).toMatchObject({
          url: URL_ALPHA, enabled: false, credentialMode: "owner", ownerUserId: "previous-owner",
        });
        const rotated = await send("POST", `${base}/incoming/rotate`);
        expect(rotated.status).toBe(200);
        expect(await rotated.json()).toMatchObject({ url: expect.stringMatching(/\/hooks\/alpha\/incoming\/[a-f0-9]{64}$/) });
        expect((await send("DELETE", `${base}/incoming`)).status).toBe(200);
        expect(await readHooks()).toEqual({});
        expect(await readSecrets()).toEqual({});
      });

      it("lets only the owner edit, enable, rotate or delete a Mine webhook, and hides its prompt from others", async () => {
        await fs.appendFile(yamlPath(), "    credentialMode: owner\n    ownerUserId: alice\n");
        const original = await fs.readFile(yamlPath(), "utf8");
        for (const role of ["user", "superadmin"]) {
          signIn("bob", role);
          const listed = await (await send("GET", "/agents/alpha/webhooks")).json() as Record<string, unknown>[];
          expect(listed[0]).not.toHaveProperty("prompt");
          expect(listed[0]).not.toHaveProperty("url");
          expect(listed[0]).toMatchObject({ ownerUserId: "alice" });
          for (const [method, url, body] of [["PATCH", "/agents/alpha/webhooks/incoming", { prompt: "taken over" }], ["PATCH", "/agents/alpha/webhooks/incoming", { enabled: false }], ["DELETE", "/agents/alpha/webhooks/incoming", undefined], ["POST", "/agents/alpha/webhooks/incoming/rotate", undefined]] as const) {
            const response = await send(method, url, body);
            expect(response.status).toBe(403);
          }
        }
        expect(await fs.readFile(yamlPath(), "utf8")).toBe(original);
        expect(await readSecrets()).toEqual({ "alpha:incoming": "abc123" });
      });

      it("saves a tool-created webhook off and pending, and never lets a tool turn one on", async () => {
        const { runWebhookAdmin } = await import("../webhooks/admin.js");
        const authorize = () => ({ kind: "tool" as const, userId: "alice", multiUser: true, canManageTeam: true });
        const created = await runWebhookAdmin((loadConfigValue.agents as never[])[0], authorize, { action: "create", input: { name: "notion-pages", prompt: "File it", signingSecret: "whsec-tool" } }) as Record<string, unknown>;
        expect(created).toMatchObject({ name: "notion-pages", enabled: false, pendingApproval: true, hasSigningSecret: true });
        expect(created.url).toMatch(/\/hooks\/alpha\/notion-pages\/[0-9a-f]{64}$/);
        expect(JSON.stringify(created)).not.toContain("whsec-tool");
        expect((await readHooks())["notion-pages"]).toMatchObject({ enabled: false, pendingApproval: true });
        await expect(runWebhookAdmin((loadConfigValue.agents as never[])[0], authorize, { action: "create", input: { name: "on-hook", prompt: "x", enabled: true } })).rejects.toMatchObject({ status: 400 });
        await expect(runWebhookAdmin((loadConfigValue.agents as never[])[0], authorize, { action: "update", name: "notion-pages", patch: { enabled: true } })).rejects.toMatchObject({ status: 400 });
        await expect(runWebhookAdmin((loadConfigValue.agents as never[])[0], authorize, { action: "update", name: "notion-pages", patch: { enabled: false } })).rejects.toMatchObject({ status: 400 });
        const edited = await runWebhookAdmin((loadConfigValue.agents as never[])[0], authorize, { action: "update", name: "notion-pages", patch: { prompt: "File it twice" } });
        expect(edited).toMatchObject({ enabled: false, pendingApproval: true, prompt: "File it twice" });
        expect((await readHooks())["notion-pages"]).toMatchObject({ enabled: false, pendingApproval: true });
        expect((await readHooks())).not.toHaveProperty("on-hook");
      });

      it("shows another manager who asked for a Team webhook without revealing their thread", async () => {
        const { runWebhookAdmin } = await import("../webhooks/admin.js");
        const authorize = () => ({
          kind: "tool" as const, userId: "alice", conversation: "thread:private-ledger",
          source: "web", multiUser: true, canManageTeam: true,
        });
        const base = "/agents/alpha/webhooks";
        const agent = (loadConfigValue.agents as never[])[0];
        await runWebhookAdmin(agent, authorize, { action: "create", input: { name: "ledger", prompt: "Review ledger" } });
        const read = async () => (await (await send("GET", base)).json() as { name: string; askedBy?: unknown }[]).find(({ name }) => name === "ledger");
        expect((await read())?.askedBy).toMatchObject({
          at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/), userId: "alice", conversation: "thread:private-ledger", source: "web",
        });
        signIn("bob", "superadmin");
        const otherManager = (await read())?.askedBy;
        expect(otherManager).toMatchObject({ userId: "alice", userDisplayName: "Alice", source: "web" });
        expect(otherManager).not.toHaveProperty("conversation");
        signIn("alice", "admin");
        expect((await send("PATCH", base + "/ledger", { credentialMode: "owner" })).status).toBe(200);
        signIn("bob", "superadmin");
        expect(await read()).not.toHaveProperty("askedBy");
      });

      it("hides another user's Mine webhook from tools entirely", async () => {
        await fs.appendFile(yamlPath(), "    credentialMode: owner\n    ownerUserId: alice\n");
        const { runWebhookAdmin } = await import("../webhooks/admin.js");
        const agent = (loadConfigValue.agents as never[])[0];
        expect(await runWebhookAdmin(agent, () => ({ kind: "tool", userId: "bob", multiUser: true, canManageTeam: true }), { action: "list" })).toEqual([]);
        expect(await runWebhookAdmin(agent, () => ({ kind: "tool", userId: "alice", multiUser: true, canManageTeam: false }), { action: "list" })).toMatchObject([{ name: "incoming", url: URL_ALPHA, prompt: "private prompt" }]);
        for (const request of [{ action: "update", name: "incoming", patch: { prompt: "x" } }, { action: "delete", name: "incoming" }, { action: "rotate", name: "incoming" }] as const) {
          await expect(runWebhookAdmin(agent, () => ({ kind: "tool", userId: "bob", multiUser: true, canManageTeam: true }), request)).rejects.toMatchObject({ status: 404 });
        }
      });

      it("keeps an inherited Mine webhook scoped to its owner", async () => {
        await fs.writeFile(yamlPath(), "id: alpha\nname: Alpha\nmodel: { provider: openai, model: test }\nshared: &mine { credentialMode: owner, ownerUserId: alice }\nwebhooks:\n  incoming:\n    <<: *mine\n    prompt: Handle sample\n");
        signIn("bob", "superadmin");
        const [row] = await (await send("GET", "/agents/alpha/webhooks")).json() as Record<string, unknown>[];
        expect(row).toMatchObject({ credentialMode: "owner", ownerUserId: "alice" });
        expect(row).not.toHaveProperty("url");
        expect((await send("PATCH", "/agents/alpha/webhooks/incoming", { enabled: false })).status).toBe(403);
        expect((await send("POST", "/agents/alpha/webhooks/incoming/rotate")).status).toBe(403);
        expect((await send("DELETE", "/agents/alpha/webhooks/incoming")).status).toBe(403);
        expect(await readSecrets()).toEqual({ "alpha:incoming": "abc123" });
        signIn("alice");
        expect((await send("PATCH", "/agents/alpha/webhooks/incoming", { enabled: false })).status).toBe(200);
      });

      describe("YAML merge and alias mutations", () => {
        const base = "/agents/alpha/webhooks";
        const incoming = `${base}/incoming`;
        const writeHooks = (yaml: string) => fs.writeFile(yamlPath(), `id: alpha\nname: Alpha\nmodel: { provider: openai, model: test }\n${yaml}\n`);
        const rawFiles = () => Promise.all([
          fs.readFile(yamlPath()),
          fs.readFile(path.join(workspace, ".env")),
          readSecretBytes(),
        ]);
        async function expectConflict(method: string, url: string, body?: unknown) {
          const before = await rawFiles();
          const effective = await readHooks();
          const response = await send(method, url, body);
          expect(response.status).toBe(409);
          expect(await rawFiles()).toEqual(before);
          expect(await readHooks()).toEqual(effective);
          expect(reloadConfig).not.toHaveBeenCalled();
        }
        beforeEach(async () => {
          await fs.writeFile(path.join(workspace, ".env"), "WEBHOOK_INCOMING_SIGNING_SECRET=fixture-signing-value\n");
        });

        it.each(["", "\n  incoming: { prompt: Override, signingSecret: $env:WEBHOOK_INCOMING_SIGNING_SECRET }"])(
          "rejects DELETE when the webhook would survive a merge (direct override: %j)", async (override) => {
            await writeHooks(`defaults: &hooks\n  incoming: { prompt: Inherited, signingSecret: $env:WEBHOOK_INCOMING_SIGNING_SECRET }\nwebhooks:\n  <<: *hooks${override}`);
            expect((await readHooks()).incoming).toMatchObject({ prompt: override ? "Override" : "Inherited" });
            await expectConflict("DELETE", incoming);
          },
        );

        it.each([
          ["enabled", "enabled: false", "", { enabled: true, signingSecret: "replacement-fixture" }],
          ["pendingApproval", "pendingApproval: true", "    pendingApproval: false\n", { enabled: false }],
          ["verification", "verification: { location: header, fieldName: inherited-header }", "    verification: { location: payload, fieldName: direct-field }\n", { verification: null }],
          ["signingSecret", "signingSecret: inherited-fixture", "    signingSecret: $env:WEBHOOK_INCOMING_SIGNING_SECRET\n", { signingSecret: "" }],
          ["ownerUserId", "ownerUserId: inherited-user", "    credentialMode: owner\n    ownerUserId: alice\n", { credentialMode: "team" }],
        ] as const)("rejects clearing %s when a merge supplies the removed key", async (key, defaults, override, patch) => {
          await writeHooks(`defaults: &fields\n  ${defaults}\nwebhooks:\n  incoming:\n    <<: *fields\n${override}    prompt: Sample`);
          expect(Object.hasOwn((await readHooks()).incoming, key)).toBe(true);
          await expectConflict("PATCH", incoming, patch);
        });

        it("rejects edits to a shared anchor that would change or break another webhook", async () => {
          await writeHooks("webhooks:\n  incoming: &fields { prompt: Sample }\n  sibling: *fields");
          await expectConflict("PATCH", incoming, { prompt: "Changed" });
          await expectConflict("DELETE", incoming);
          await expectConflict("PATCH", `${base}/sibling`, { prompt: "Changed" });
          expect(await readHooks()).toEqual({ incoming: { prompt: "Sample" }, sibling: { prompt: "Sample" } });
        });

        it("rejects values that would change type in the gateway's reload parser", async () => {
          await writeHooks("webhooks: { incoming: { prompt: Sample } }");
          expect(yaml.load("prompt: 2026-01-01")).toEqual({ prompt: new Date("2026-01-01") });
          await expectConflict("PATCH", incoming, { prompt: "2026-01-01", signingSecret: "replacement-fixture" });
        });

        it("updates a direct entry with inherited fields when the effective result matches", async () => {
          await writeHooks("defaults: &fields { enabled: false }\nwebhooks:\n  incoming:\n    <<: *fields\n    prompt: Sample");
          const response = await send("PATCH", incoming, { prompt: "Updated sample" });
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ prompt: "Updated sample", enabled: false });
          expect(await readHooks()).toEqual({ incoming: { prompt: "Updated sample", enabled: false } });
        });

        it.each([
          "defaults: &hooks { incoming: { prompt: Sample } }\nwebhooks: *hooks",
          "defaults: &agent { webhooks: { incoming: { prompt: Sample } } }\n<<: *agent",
        ])("rejects CREATE when the whole map has no writable YAML map (%j)", async (yaml) => {
          await writeHooks(yaml);
          await expectConflict("POST", base, { name: "fresh", prompt: "Fresh", signingSecret: "fixture-value" });
        });

        it("creates a distinct entry alongside merged webhooks and rotates an inherited URL without editing YAML", async () => {
          await writeHooks("defaults: &hooks { incoming: { prompt: Sample } }\nwebhooks:\n  <<: *hooks");
          await expectConflict("POST", base, { name: "incoming", prompt: "Duplicate" });
          const created = await send("POST", base, { name: "fresh", prompt: "Fresh" });
          expect(created.status).toBe(201);
          expect(await created.json()).toMatchObject({ name: "fresh", prompt: "Fresh", enabled: true });
          const effective = { incoming: { prompt: "Sample" }, fresh: { prompt: "Fresh" } };
          expect(await readHooks()).toEqual(effective);
          const [originalYaml, originalEnv] = await rawFiles();
          const rotated = await send("POST", `${incoming}/rotate`);
          expect(rotated.status).toBe(200);
          const secrets = await readSecrets();
          expect(secrets["alpha:incoming"]).not.toBe("abc123");
          expect(await rotated.json()).toMatchObject({ url: `https://hooks.example.test/hooks/alpha/incoming/${secrets["alpha:incoming"]}` });
          expect((await rawFiles()).slice(0, 2)).toEqual([originalYaml, originalEnv]);
          expect(await readHooks()).toEqual(effective);
        });
      });

      it("lets a manager clear a hand-configured empty signing secret", async () => {
        const raw = await fs.readFile(yamlPath(), "utf8");
        await fs.writeFile(yamlPath(), raw.replace("$env:INCOMING_SECRET", '""'));
        expect(await (await send("GET", "/agents/alpha/webhooks")).json()).toMatchObject([{ hasSigningSecret: true }]);
        expect(await (await send("PATCH", "/agents/alpha/webhooks/incoming", { signingSecret: "" })).json()).toMatchObject({ hasSigningSecret: false });
      });

      it("keeps Team URLs and writes scoped to agent managers in REST and tools", async () => {
        signIn("alice");
        const base = "/agents/alpha/webhooks";
        const original = await fs.readFile(yamlPath(), "utf8");
        const response = await send("GET", base);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const rows = [{ name: "incoming", credentialMode: "team", enabled: true, pendingApproval: false }];
        expect(await response.json()).toEqual(rows);
        expect((await send("POST", base, { name: "team-hook", prompt: "Handle sample" })).status).toBe(403);
        expect((await send("PATCH", `${base}/incoming`, { credentialMode: "owner" })).status).toBe(403);
        expect((await send("DELETE", `${base}/incoming`)).status).toBe(403);
        expect((await send("POST", `${base}/incoming/rotate`)).status).toBe(403);
        const { runWebhookAdmin } = await import("../webhooks/admin.js");
        const agent = (loadConfigValue.agents as never[])[0];
        const authorize = () => ({ kind: "tool" as const, userId: "alice", multiUser: true, canManageTeam: false });
        expect(await runWebhookAdmin(agent, authorize, { action: "list" })).toEqual(rows);
        for (const request of [
          { action: "create", input: { name: "team-hook", prompt: "Handle sample" } },
          { action: "update", name: "incoming", patch: { prompt: "Handle sample" } },
          { action: "delete", name: "incoming" },
          { action: "rotate", name: "incoming" },
        ] as const) {
          await expect(runWebhookAdmin(agent, authorize, request)).rejects.toMatchObject({ status: 403 });
        }
        expect(await fs.readFile(yamlPath(), "utf8")).toBe(original);
        expect(await readSecrets()).toEqual({ "alpha:incoming": "abc123" });
        expect((await send("POST", base, { name: "mine", prompt: "Handle sample", credentialMode: "owner" })).status).toBe(201);
        expect((await send("PATCH", `${base}/mine`, { credentialMode: "team" })).status).toBe(403);
        expect((await send("PATCH", `${base}/mine`, { prompt: "Updated" })).status).toBe(200);
        expect((await send("POST", `${base}/mine/rotate`)).status).toBe(200);
        expect((await send("DELETE", `${base}/mine`)).status).toBe(200);
      });

      it("creates the first webhook of an agent that has none", async () => {
        await fs.writeFile(yamlPath(), "id: alpha\nname: Alpha\nmodel:\n  provider: openai\n  model: test\n");
        expect(await (await send("GET", "/agents/alpha/webhooks")).json()).toEqual([]);
        expect((await send("POST", "/agents/alpha/webhooks", { name: "first", prompt: "Hello" })).status).toBe(201);
        expect(await readHooks()).toEqual({ first: { prompt: "Hello" } });
      });

      it("clears pending approval when a person turns the webhook on or off", async () => {
        await fs.appendFile(yamlPath(), "    enabled: false\n    pendingApproval: true\n");
        expect(await (await send("GET", "/agents/alpha/webhooks")).json()).toMatchObject([{ enabled: false, pendingApproval: true }]);
        expect((await send("PATCH", "/agents/alpha/webhooks/incoming", { prompt: "edited" })).status).toBe(200);
        expect((await readHooks()).incoming.pendingApproval).toBe(true);
        const response = await send("PATCH", "/agents/alpha/webhooks/incoming", { enabled: true });
        expect(await response.json()).toMatchObject({ enabled: true, pendingApproval: false });
        expect((await readHooks()).incoming).not.toHaveProperty("pendingApproval");
        expect((await readHooks()).incoming).not.toHaveProperty("enabled");
      });
    });

    it("returns 404 for unknown agents and webhooks", async () => {
      const { api } = await import("./api.core.js");
      expect((await api.request("/agents/unknown/webhooks")).status).toBe(404);
      for (const url of ["/agents/unknown/webhooks/incoming", "/agents/alpha/webhooks/unknown"]) {
        expect((await api.request(url, {
          method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ credentialMode: "team" }),
        })).status).toBe(404);
      }
    });
  });

  describe("GET /agents/:id/extensions (catalog)", () => {
    const catalog = [
      {
        id: "acme",
        displayName: "Acme",
        description: "Acme extension",
        builtIn: false,
        enabled: true,
        configJsonSchema: null,
        requiredSecrets: [],
        tier: "toggle-only",
      },
    ];

    it("returns the agent's extension catalog in single-user mode", async () => {
      loadConfigValue = {
        agents: [{ id: "alpha", name: "Alpha" }],
      };
      buildExtensionCatalog.mockResolvedValue(catalog);
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions")
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        agentId: "alpha",
        extensions: [{ ...catalog[0], canConfigureTeam: true }],
      });
      expect(buildExtensionCatalog).toHaveBeenCalledWith(
        loadConfigValue,
        expect.objectContaining({ id: "alpha" }),
        { configurable: true, rawConfig: loadConfigValue }
      );
    });



    it("404s for an unknown agent", async () => {
      loadConfigValue = { agents: [] };
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/ghost/extensions")
      );

      expect(response.status).toBe(404);
      expect(buildExtensionCatalog).not.toHaveBeenCalled();
    });

    it("allows same-team members in multi-user mode", async () => {
      loadConfigValue = { agents: [{ id: "alpha", name: "Alpha" }] };
      multiUserState.loaded = true;
      multiUserState.agentAccess = true;
      multiUserState.authContext = {
        user: { id: "u1", role: "user" },
        session: { id: "s1", userId: "u1" },
      };
      buildExtensionCatalog.mockResolvedValue(catalog);
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions")
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        agentId: "alpha",
        extensions: [{ ...catalog[0], canConfigureTeam: false }],
      });
    });

    it("keeps prompting to grant permissions while a usable grant lacks requested scopes", async () => {
      loadConfigValue = { agents: [{ id: "alpha", name: "Alpha" }] };
      buildExtensionCatalog.mockResolvedValue([{
        ...catalog[0],
        oauth: { provider: "google", scopes: ["drive.readonly", "drive", "email"], minimumScopes: ["drive.readonly", "email"] },
      }]);
      const { getOAuthService } = await import("../oauth/service.js");
      const getConnection = vi.spyOn(getOAuthService(), "getConnection").mockReturnValue({
        agentId: "alpha", provider: "google", scope: "team", accessToken: "t",
        scopes: ["drive.readonly", "email", "drive.file"], connectedAt: 1, updatedAt: 1,
      });
      const { api } = await import("./api.core.js");

      const oldGrant = await api.request(new Request("http://localhost/agents/alpha/extensions"));
      expect((await oldGrant.json()).extensions[0]).toMatchObject({ oauthConnected: false });

      getConnection.mockReturnValue({
        agentId: "alpha", provider: "google", scope: "team", accessToken: "t",
        scopes: ["drive.readonly", "drive", "email"], connectedAt: 1, updatedAt: 1,
      });
      const fullGrant = await api.request(new Request("http://localhost/agents/alpha/extensions"));
      expect((await fullGrant.json()).extensions[0]).toMatchObject({ oauthConnected: true });
    });

    it("403s for non-members in multi-user mode", async () => {
      loadConfigValue = { agents: [{ id: "alpha", name: "Alpha" }] };
      multiUserState.loaded = true;
      multiUserState.agentAccess = false;
      multiUserState.authContext = {
        user: { id: "u1", role: "user" },
        session: { id: "s1", userId: "u1" },
      };
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions")
      );

      expect(response.status).toBe(403);
      expect(buildExtensionCatalog).not.toHaveBeenCalled();
    });

    it("allows admins in multi-user mode", async () => {
      loadConfigValue = { agents: [{ id: "alpha", name: "Alpha" }] };
      multiUserState.loaded = true;
      multiUserState.authContext = {
        user: { id: "admin1", role: "admin" },
        session: { id: "s2", userId: "admin1" },
      };
      buildExtensionCatalog.mockResolvedValue(catalog);
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions")
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        agentId: "alpha",
        extensions: [{ ...catalog[0], canConfigureTeam: true }],
      });
    });
  });

  describe("PATCH /agents/:id/extensions/:extensionId (write)", () => {
    const catalog = [
      {
        id: "acme",
        displayName: "Acme",
        description: "Acme extension",
        builtIn: false,
        enabled: false,
        configJsonSchema: null,
        requiredSecrets: [],
        tier: "toggle-only",
      },
    ];

    beforeEach(() => {
      reloadConfig.mockImplementation(() => loadConfigValue);
      resolveStartupConfig.mockImplementation(async (config) => config);
      // Default: not a factory extension, so the guard doesn't interfere with
      // tests that aren't specifically exercising it.
      resolveExtensionDefinition.mockResolvedValue(undefined);
    });

    it("updates an extension and returns the refreshed catalog", async () => {
      loadConfigValue = {
        agents: [{ id: "alpha", name: "Alpha", workspace: "/ws/alpha" }],
      };
      updateAgentExtensionConfig.mockResolvedValue({});
      buildExtensionCatalog.mockResolvedValue(catalog);
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/acme", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        agentId: "alpha",
        extensionId: "acme",
        extensions: [{ ...catalog[0], canConfigureTeam: true }],
      });
      // Wrote to the resolved workspace dir with the parsed patch.
      expect(updateAgentExtensionConfig).toHaveBeenCalledWith(
        "/ws/alpha",
        "acme",
        { enabled: true },
        expect.any(Function)
      );
      // Config cache is invalidated and the newly read config is resolved
      // before it becomes the live runtime config.
      expect(reloadConfig).toHaveBeenCalled();
      expect(resolveStartupConfig).toHaveBeenCalledWith(loadConfigValue);
      expect(setLoadedConfig).toHaveBeenCalledWith(loadConfigValue);
      expect(reconcileExternal).toHaveBeenCalledWith(loadConfigValue);
    });

    it("rejects root-managed extensions without writing", async () => {
      const workspace = await fs.mkdtemp("/tmp/mage-root-managed-");
      const agentYaml = path.join(workspace, "agent.yaml");
      const originalYaml = [
        "id: alpha",
        "name: Alpha",
        "slack:",
        "  token: xoxb-root",
        "  appToken: xapp-root",
        "",
      ].join("\n");
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(agentYaml, originalYaml);
      loadConfigValue = {
        agents: [
          {
            id: "alpha",
            name: "Alpha",
            workspace,
            slack: { token: "xoxb-root", appToken: "xapp-root" },
          },
        ],
      };
      buildExtensionCatalog.mockResolvedValue([
        { ...catalog[0], id: "slack", managedAtRoot: true },
      ]);
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/slack", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        })
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: "slack is configured at the agent.yaml root; edit agent.yaml to change it",
      });
      expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
      expect(await fs.readFile(agentYaml, "utf8")).toBe(originalYaml);
      await fs.rm(workspace, { recursive: true, force: true });
    });

    it("allows an explicit extension entry to override root management", async () => {
      loadConfigValue = {
        agents: [
          {
            id: "alpha",
            name: "Alpha",
            workspace: "/ws/alpha",
            slack: { token: "xoxb-root" },
            extensions: { slack: { enabled: false } },
          },
        ],
      };
      updateAgentExtensionConfig.mockResolvedValue({});
      buildExtensionCatalog.mockResolvedValue([
        { ...catalog[0], id: "slack", enabled: false, managedAtRoot: false },
      ]);
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/slack", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      );

      expect(response.status).toBe(200);
      expect(updateAgentExtensionConfig).toHaveBeenCalledWith(
        "/ws/alpha",
        "slack",
        { enabled: true },
        expect.any(Function)
      );
    });

    it("installs the secret-resolved config after writing", async () => {
      const rawReloaded = {
        agents: [
          {
            id: "alpha",
            name: "Alpha",
            workspace: "/ws/alpha",
            extensions: { acme: { apiKey: "$env:ACME_API_KEY" } },
          },
        ],
      };
      const resolvedReloaded = {
        ...rawReloaded,
        agents: [
          {
            ...rawReloaded.agents[0],
            extensions: { acme: { apiKey: "secret-value" } },
          },
        ],
      };
      loadConfigValue = rawReloaded;
      reloadConfig.mockReturnValue(rawReloaded);
      resolveStartupConfig.mockResolvedValue(resolvedReloaded);
      updateAgentExtensionConfig.mockResolvedValue({});
      buildExtensionCatalog.mockResolvedValue(catalog);
      resolveExtensionDefinition.mockResolvedValue({ id: "acme", requiredSecrets: ["apiKey"] });
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/acme", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ secrets: { apiKey: "secret-value" } }),
        })
      );

      expect(response.status).toBe(200);
      expect(setLoadedConfig).toHaveBeenCalledWith(resolvedReloaded);
      expect(reconcileExternal).toHaveBeenCalledWith(resolvedReloaded);
      expect(buildExtensionCatalog).toHaveBeenCalledWith(
        resolvedReloaded,
        resolvedReloaded.agents[0],
        { configurable: true, rawConfig: rawReloaded }
      );
    });

    it("passes config and secrets through to the writer", async () => {
      loadConfigValue = {
        agents: [{ id: "alpha", name: "Alpha", workspace: "/ws/alpha" }],
      };
      updateAgentExtensionConfig.mockResolvedValue({});
      buildExtensionCatalog.mockResolvedValue(catalog);
      resolveExtensionDefinition.mockResolvedValue({ id: "acme", requiredSecrets: ["apiKey"] });
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/acme", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            config: { region: "eu" },
            secrets: { apiKey: "sk-1" },
          }),
        })
      );

      expect(response.status).toBe(200);
      expect(updateAgentExtensionConfig).toHaveBeenCalledWith(
        "/ws/alpha",
        "acme",
        {
          enabled: true,
          config: { region: "eu" },
          secrets: { apiKey: "sk-1" },
        },
        expect.any(Function)
      );
    });

    it("returns 422 when prospective enabled config is invalid", async () => {
      loadConfigValue = {
        agents: [{ id: "alpha", name: "Alpha", workspace: "/ws/alpha" }],
      };
      resolveExtensionDefinition.mockResolvedValue({
        id: "cloudifi-admin",
        validateAgentConfig: () => ({
          valid: false,
          errors: ["username", "password"],
        }),
      });
      updateAgentExtensionConfig.mockImplementation(
        async (
          _workspace: string,
          _extensionId: string,
          _patch: unknown,
          validate: (
            nextConfig: Record<string, unknown>,
            pendingEnv: Record<string, string>
          ) => void
        ) =>
          validate({ extensions: { "cloudifi-admin": { enabled: true } } }, {})
      );
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/cloudifi-admin", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      );

      const responseBody = await response.json();
      expect(response.status).toBe(422);
      expect(responseBody).toEqual({
        error: "Extension configuration is invalid",
        fields: ["username", "password"],
      });
      expect(reloadConfig).not.toHaveBeenCalled();
    });


    it("writes to the configured agent workspace", async () => {
      loadConfigValue = {
        agents: [{ id: "writer", name: "Writer", workspace: "/ws/writer" }],
      };
      updateAgentExtensionConfig.mockResolvedValue({});
      buildExtensionCatalog.mockResolvedValue(catalog);
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/writer/extensions/acme", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        })
      );

      expect(response.status).toBe(200);
      expect(updateAgentExtensionConfig).toHaveBeenCalledWith(
        "/ws/writer",
        "acme",
        { enabled: false },
        expect.any(Function)
      );
    });

    it("lets the agent manager write team config", async () => {
      loadConfigValue = {
        agents: [{ id: "alpha", name: "Alpha", workspace: "/ws/alpha" }],
      };
      multiUserState.loaded = true;
      multiUserState.agentAccess = true;
      multiUserState.authContext = {
        user: { id: "u1", role: "admin" },
        session: { id: "s1", userId: "u1" },
      };
      updateAgentExtensionConfig.mockResolvedValue({});
      buildExtensionCatalog.mockResolvedValue(catalog);
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/acme", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        })
      );

      expect(response.status).toBe(200);
      expect(updateAgentExtensionConfig).toHaveBeenCalled();
    });

    it("403s when a non-member writes extension config", async () => {
      loadConfigValue = {
        agents: [{ id: "alpha", name: "Alpha", workspace: "/ws/alpha" }],
      };
      multiUserState.loaded = true;
      multiUserState.agentAccess = false;
      multiUserState.authContext = {
        user: { id: "u1", role: "user" },
        session: { id: "s1", userId: "u1" },
      };
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/acme", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      );

      expect(response.status).toBe(403);
      expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
    });

    it("404s for an unknown agent", async () => {
      loadConfigValue = { agents: [] };
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/ghost/extensions/acme", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      );

      expect(response.status).toBe(404);
      expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
    });

    it("rejects toggling a factory extension", async () => {
      loadConfigValue = {
        agents: [{ id: "alpha", name: "Alpha", workspace: "/ws/alpha" }],
      };
      resolveExtensionDefinition.mockResolvedValue({
        id: "cloudifi_admin",
        factory: true,
      });
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/cloudifi_admin", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      );

      expect(response.status).toBe(403);
      expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
    });

    it("403s for non-members in multi-user mode (server-side guard)", async () => {
      loadConfigValue = {
        agents: [{ id: "alpha", name: "Alpha", workspace: "/ws/alpha" }],
      };
      multiUserState.loaded = true;
      multiUserState.agentAccess = false;
      multiUserState.authContext = {
        user: { id: "u1", role: "user" },
        session: { id: "s1", userId: "u1" },
      };
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/acme", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      );

      expect(response.status).toBe(403);
      expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
    });

    it("400s on a non-boolean enabled", async () => {
      loadConfigValue = {
        agents: [{ id: "alpha", name: "Alpha", workspace: "/ws/alpha" }],
      };
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/acme", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: "yes" }),
        })
      );

      expect(response.status).toBe(400);
      expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
    });

    it("400s when the writer rejects (schema invalid)", async () => {
      loadConfigValue = {
        agents: [{ id: "alpha", name: "Alpha", workspace: "/ws/alpha" }],
      };
      updateAgentExtensionConfig.mockRejectedValue(
        new Error("agent.yaml would be invalid after update")
      );
      const { api } = await import("./api.core.js");

      const response = await api.request(
        new Request("http://localhost/agents/alpha/extensions/acme", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      );

      expect(response.status).toBe(400);
    });

    describe("personal credential scope", () => {
      beforeEach(() => {
        loadConfigValue = { agents: [{ id: "alpha", name: "Alpha", workspace: "/ws/alpha", extensions: { acme: { enabled: true } } }] };
        multiUserState.loaded = true;
        multiUserState.authContext = { user: { id: "alice", role: "user" }, session: { id: "s1", userId: "alice" } };
        resolveExtensionDefinition.mockResolvedValue({ id: "acme", requiredSecrets: ["apiKey"], configJsonSchema: { properties: { apiKey: { type: "string" } } } });
        buildExtensionCatalog.mockResolvedValue([{ ...catalog[0], enabled: true, requiredSecrets: ["apiKey"] }]);
      });

      async function patch(body: unknown) {
        const { api } = await import("./api.core.js");
        return api.request(new Request("http://localhost/agents/alpha/extensions/acme", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      }

      it("lets only admins unset whole-team credentials, keeping settings", async () => {
        const { api } = await import("./api.core.js");
        const remove = () => api.request(new Request("http://localhost/agents/alpha/extensions/acme/credentials", { method: "DELETE" }));
        multiUserState.agentAccess = true;
        expect((await remove()).status).toBe(403);
        multiUserState.authContext = { user: { id: "admin", role: "admin" }, session: { id: "s0", userId: "admin" } };
        multiUserState.agentAccess = false;
        expect((await remove()).status).toBe(403);
        expect(updateAgentExtensionConfig).not.toHaveBeenCalled();

        multiUserState.agentAccess = true;
        updateAgentExtensionConfig.mockResolvedValue({});
        expect((await remove()).status).toBe(200);
        expect(updateAgentExtensionConfig).toHaveBeenCalledWith("/ws/alpha", "acme", { removeSecrets: ["apiKey"] });
        expect(reloadConfig).toHaveBeenCalled();
      });

      it("stores only requester-owned tokens, returns field presence, and never writes shared configuration", async () => {
        const response = await patch({ credentialScope: "personal", secrets: { apiKey: "alice-private" } });
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.extensions[0]).toMatchObject({ personalSecretFields: ["apiKey"], canConfigureTeam: false });
        expect(JSON.stringify(body)).not.toContain("alice-private");
        expect([...credentialState.records.entries()]).toEqual([[JSON.stringify({ agentId: "\0personal-extension-shared", integration: "extension-config:acme", scope: { type: "personal", userId: "alice" } }), { apiKey: "alice-private" }]]);
        expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
        expect(reloadConfig).not.toHaveBeenCalled();
        multiUserState.authContext = { user: { id: "bob", role: "user" }, session: { id: "s2", userId: "bob" } };
        const { api } = await import("./api.core.js");
        const bob = await api.request(new Request("http://localhost/agents/alpha/extensions"));
        expect((await bob.json()).extensions[0].personalSecretFields).toEqual([]);
      });

      it.each([
        { credentialScope: "personal", userId: "bob", secrets: { apiKey: "secret" } },
        { credentialScope: { type: "personal", userId: "bob" }, secrets: { apiKey: "secret" } },
        { credentialScope: "personal", config: { baseUrl: "https://other.test" }, secrets: { apiKey: "secret" } },
        { credentialScope: "personal", secrets: { undeclared: "secret" } },
        { credentialScope: "personal", config: { apiKey: "secret" } },
        { credentialScope: "personal", secrets: { apiKey: "********" } },
        { credentialScope: "personal", secrets: { apiKey: "$env:HOST_ADMIN_SECRET" } },
      ])("rejects spoofed identity and personal shared-config writes: %j", async (body) => {
        expect((await patch(body)).status).toBe(400);
        expect(credentialState.records.size).toBe(0);
        expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
      });

      it("rejects personal credential writes without authentication or agent access", async () => {
        multiUserState.agentAccess = false;
        expect((await patch({ credentialScope: "personal", secrets: { apiKey: "secret" } })).status).toBe(403);
        multiUserState.loaded = false;
        const single = await patch({ credentialScope: "personal", secrets: { apiKey: "secret" } });
        expect(single.status).toBe(400);
        expect(await single.json()).toEqual({ error: "personal_scope_unavailable" });
        expect(credentialState.records.size).toBe(0);
      });

      it("fails closed on encryption failure without echoing secrets", async () => {
        credentialState.failSave = true;
        const response = await patch({ credentialScope: "personal", secrets: { apiKey: "secret" } });
        expect(response.status).toBe(400);
        expect(await response.text()).not.toContain("secret");
        expect(credentialState.records.size).toBe(0);
        expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
      });

      it("never returns token-bearing validator messages", async () => {
        resolveExtensionDefinition.mockResolvedValue({ id: "acme", requiredSecrets: ["apiKey"], validateAgentConfig: () => ({ valid: false, errors: ["invalid token secret-value"] }) });
        const response = await patch({ credentialScope: "personal", secrets: { apiKey: "secret-value" } });
        expect(response.status).toBe(422);
        expect(await response.json()).toEqual({ error: "Extension configuration is invalid", fields: ["config"] });
        expect(credentialState.records.size).toBe(0);
      });

      it("enables a disabled extension when personal credentials are saved", async () => {
        buildExtensionCatalog.mockResolvedValue([{ ...catalog[0], enabled: false, requiredSecrets: ["apiKey"] }]);
        updateAgentExtensionConfig.mockResolvedValue({});
        expect((await patch({ credentialScope: "personal", secrets: { apiKey: "alice-private" } })).status).toBe(200);
        expect(updateAgentExtensionConfig).toHaveBeenCalledWith("/ws/alpha", "acme", { enabled: true });
        expect(reloadConfig).toHaveBeenCalled();
      });

      it("requires agent management for team writes to extensions without credentials", async () => {
        resolveExtensionDefinition.mockResolvedValue({ id: "acme", configJsonSchema: { properties: { region: { type: "string" } } } });
        buildExtensionCatalog.mockResolvedValue([{ ...catalog[0], enabled: true, requiredSecrets: [], oauth: null }]);
        updateAgentExtensionConfig.mockResolvedValue({});
        expect((await patch({ enabled: false })).status).toBe(403);
        expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
      });

      it("lets members save a personal OAuth setting while team scope stays admin-only", async () => {
        const oauthExtension = { id: "acme", configJsonSchema: { properties: { allowWrite: { type: "boolean" } } }, oauth: { provider: "google", scopes: ["read"] } };
        resolveExtensionDefinition.mockResolvedValue(oauthExtension);
        buildExtensionCatalog.mockResolvedValue([{ ...catalog[0], enabled: true, requiredSecrets: [], oauth: { provider: "google", scopes: ["read"] } }]);
        updateAgentExtensionConfig.mockResolvedValue({});
        const personal = await patch({ credentialScope: "personal", config: { allowWrite: true } });
        expect(personal.status).toBe(200);
        expect((await personal.json()).extensions[0]).toMatchObject({ personalConfigValues: { allowWrite: true }, canConfigureTeam: false });
        expect([...credentialState.records.values()]).toEqual([{ allowWrite: true }]);
        expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
        expect((await patch({ credentialScope: "team", config: { allowWrite: true } })).status).toBe(403);
        expect((await patch({ config: { allowWrite: true } })).status).toBe(403);
        expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
      });

      it("keeps whole-team setup of credential extensions admin-only", async () => {
        updateAgentExtensionConfig.mockResolvedValue({});
        expect((await patch({ enabled: true })).status).toBe(403);
        expect((await patch({ credentialScope: "team", secrets: { apiKey: "team" } })).status).toBe(403);
        expect(updateAgentExtensionConfig).not.toHaveBeenCalled();
        multiUserState.authContext = { user: { id: "admin", role: "admin" }, session: { id: "s0", userId: "admin" } };
        expect((await patch({ enabled: true })).status).toBe(200);
        expect((await patch({ enabled: false })).status).toBe(200);
        expect(updateAgentExtensionConfig).toHaveBeenCalledWith("/ws/alpha", "acme", { enabled: false }, expect.any(Function));
        multiUserState.agentAccess = false;
        expect((await patch({ enabled: true })).status).toBe(403);
      });

      it("allows admin activation without a team token while still validating shared settings", async () => {
        multiUserState.authContext = { user: { id: "admin", role: "admin" }, session: { id: "s0", userId: "admin" } };
        resolveExtensionDefinition.mockResolvedValue(defineToolExtension({ id: "acme", displayName: "Acme", description: "fixture", requiredSecrets: ["apiKey"], configSchema: z.object({ apiKey: z.string().min(1), baseUrl: z.string().url() }), createTools: () => [] }));
        updateAgentExtensionConfig.mockImplementation(async (_workspace, _id, currentPatch, validate) => {
          validate({ extensions: { acme: { enabled: true, ...currentPatch.config } } }, {});
          return {};
        });
        expect((await patch({ credentialScope: "team", enabled: true, config: { baseUrl: "https://shared.test" } })).status).toBe(200);
        expect(credentialState.records.size).toBe(0);
        expect((await patch({ credentialScope: "team", enabled: true, config: { baseUrl: "invalid" } })).status).toBe(422);
      });
    });
  });
});

describe("settings audit API and extension mutations", () => {
  beforeEach(() => {
    audit.record.mockClear();
    audit.list.mockClear();
    multiUserState.loaded = true;
    multiUserState.agentAccess = true;
    multiUserState.authContext = { user: { id: "alice", role: "user" }, session: { id: "s", userId: "alice" } };
    loadConfigValue = { agents: [{ id: "alpha", workspace: "/ws/alpha", extensions: { acme: { enabled: true, region: "eu", apiKey: "old-secret" } } }], extensions: {} };
    buildExtensionCatalog.mockResolvedValue([{ id: "acme", enabled: true, requiredSecrets: ["apiKey"] }]);
    resolveExtensionDefinition.mockResolvedValue({ id: "acme", requiredSecrets: ["apiKey"], configJsonSchema: { properties: { apiKey: { type: "string" }, region: { type: "string" } } } });
    updateAgentExtensionConfig.mockResolvedValue({});
  });
  async function patch(body: unknown) {
    const { api } = await import("./api.core.js");
    return api.request("/agents/alpha/extensions/acme", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }
  it("records one team change with actor and redacted secret, and an empty diff for a no-op", async () => {
    multiUserState.authContext!.user.role = "admin";
    expect((await patch({ config: { region: "us" }, secrets: { apiKey: "submitted-secret" } })).status).toBe(200);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith({ actorUserId: "alice", action: "extension.update", agentId: "alpha", targetType: "extension", targetId: "acme", scope: "team", changes: [{ field: "region", before: "eu", after: "us" }, { field: "apiKey", secret: "set" }] });
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain("submitted-secret");
    audit.record.mockClear();
    expect((await patch({ config: { region: "eu" }, secrets: { apiKey: "old-secret" }, enabled: true })).status).toBe(200);
    expect(audit.record.mock.calls[0][0].changes).toEqual([]);
  });
  it("records team credential removal and no-op deletion", async () => {
    multiUserState.authContext!.user.role = "admin";
    const { api } = await import("./api.core.js");
    expect((await api.request("/agents/alpha/extensions/acme/credentials", { method: "DELETE" })).status).toBe(200);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: "extension.credentials_remove", changes: [{ field: "apiKey", secret: "removed" }] }));
    (loadConfigValue.agents as { extensions: { acme: Record<string, unknown> } }[])[0].extensions.acme = { enabled: true, region: "eu" };
    audit.record.mockClear();
    expect((await api.request("/agents/alpha/extensions/acme/credentials", { method: "DELETE" })).status).toBe(200);
    expect(audit.record.mock.calls[0][0].changes).toEqual([]);
  });
  it("keeps non-secret environment references literal and matches writer precedence", async () => {
    multiUserState.authContext!.user.role = "admin";
    (loadConfigValue.agents as { extensions: { acme: Record<string, unknown> } }[])[0].extensions.acme.region = "$env:PRIVATE_TOKEN";
    expect((await patch({ enabled: false, config: { enabled: true, region: "eu" } })).status).toBe(200);
    expect(audit.record.mock.calls[0][0].changes).toEqual([{ field: "region", before: "$env:PRIVATE_TOKEN", after: "eu" }]);
  });
  it("combines personal changes and auto-enable into one entry", async () => {
    buildExtensionCatalog.mockResolvedValue([{ id: "acme", enabled: false, requiredSecrets: ["apiKey"] }]);
    expect((await patch({ credentialScope: "personal", secrets: { apiKey: "private-secret" }, config: { region: "us" } })).status).toBe(200);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: "extension.personal_update", scope: "personal", changes: [{ field: "region", after: "us" }, { field: "apiKey", secret: "set" }, { field: "enabled", before: false, after: true }] }));
  });
  it("permits admins and single-user owner, denies members, and forwards validated filters", async () => {
    const { api } = await import("./api.core.js");
    expect((await api.request("/audit/settings")).status).toBe(403);
    multiUserState.authContext!.user.role = "admin";
    expect((await api.request("/audit/settings?agentId=alpha&actorUserId=alice&action=extension.update&limit=999&since=2026-10-07")).status).toBe(200);
    expect(audit.list).toHaveBeenCalledWith(expect.objectContaining({ agentId: "alpha", actorUserId: "alice", action: "extension.update", limit: 500, since: "2026-10-07T00:00:00.000Z" }));
    expect((await api.request("/audit/settings?limit=-1")).status).toBe(400);
    expect((await api.request("/audit/settings?since=invalid")).status).toBe(400);
    multiUserState.loaded = false;
    expect((await api.request("/audit/settings")).status).toBe(200);
  });
});
