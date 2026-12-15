import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ multiUser: false, runtimes: new Map<string, { runtime: { quota?: () => Promise<unknown> } }>([["grok", { runtime: {} }]]) }));
vi.mock("../extensions/registry.js", () => ({
  getExtensionRuntime: () => ({
    isMultiUserEnabled: () => runtime.multiUser,
    getAgentRuntimes: () => runtime.runtimes,
  }),
}));
const cliDetected = vi.hoisted(() => ({ value: true }));
const cliBinary = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("../extensions/runtime-status.js", () => ({
  runtimeCliDetected: async () => cliDetected.value,
  runtimeCliBinary: async () => cliBinary.value,
  loadedRuntime: (id: string) => runtime.runtimes.get(id)?.runtime,
}));
const keychain = vi.hoisted(() => ({ read: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("./cli-oauth-login.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cli-oauth-login.js")>();
  return {
    ...actual,
    createClaudeCodeCliLoginReader: () => async () => (keychain.read ? keychain.read() : undefined),
  };
});
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readStoredCredential: () => undefined,
}));
const grokUsage = vi.hoisted(() => ({ run: vi.fn<(binary: string, signal: AbortSignal) => Promise<unknown>>() }));
vi.mock("./grok-cli-usage.js", () => ({ runGrokUsage: grokUsage.run }));
vi.mock("../logging.js", () => ({ logError: vi.fn(), logInfo: vi.fn(), logWarn: vi.fn() }));

const T0 = 1790000000000;
const day = 86400000;
const billing = {
  config: {
    creditUsagePercent: 30,
    currentPeriod: { start: new Date(T0 - 5 * day).toISOString(), end: new Date(T0 + 2 * day).toISOString() },
  },
};

describe("Grok quota runtime wiring", () => {
  let home: string;
  let fetcher: ReturnType<typeof vi.fn>;
  const writeLogin = (userId: string) =>
    fs.writeFileSync(
      path.join(home, "auth.json"),
      JSON.stringify({ key: "dummy-grok-key", user_id: userId, expires_at: new Date(T0 + day).toISOString() })
    );

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "grok-runtime-"));
    vi.stubEnv("GROK_HOME", home);
    runtime.multiUser = false;
    runtime.runtimes = new Map([["grok", { runtime: {} }]]);
    cliBinary.value = undefined;
    grokUsage.run.mockReset();
    fetcher = vi.fn(async () => new Response(JSON.stringify(billing)));
    vi.stubGlobal("fetch", fetcher);
    writeLogin("user-1");
  });

  afterEach(async () => {
    (await import("./runtime.js")).stopModelQuotaPollers();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const grokCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes("cli-chat-proxy.grok.com"));

  it("polls Grok and shows the ring for a login on a single-user gateway with the grok runtime", async () => {
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(grokCalls()).toHaveLength(1);
    expect(mod.modelQuotaStore.list()).toMatchObject([{ provider: "grok", source: "grok-billing" }]);
  });

  it("reads the Grok ring from `grok usage --json` when the grok CLI is detected", async () => {
    cliBinary.value = "/opt/grok/bin/grok";
    grokUsage.run.mockResolvedValue({ status: "ok", plan: "Premium", period: "weekly", usedPercent: 6.6, resetsAt: new Date(T0 + 3 * day).toISOString() });
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(grokUsage.run).toHaveBeenCalledWith("/opt/grok/bin/grok", expect.any(AbortSignal));
    expect(grokCalls()).toHaveLength(0);
    expect(mod.modelQuotaStore.list()).toMatchObject([{ provider: "grok", source: "grok-usage", planLabel: "Premium" }]);
  });

  it("drops a CLI reading when the grok runtime is replaced while the CLI runs", async () => {
    cliBinary.value = "/opt/grok/bin/grok";
    grokUsage.run.mockImplementation(async () => {
      runtime.runtimes = new Map([["grok", { runtime: {} }]]); // reinstalled: a new runtime object
      return { status: "ok", plan: "Premium", period: "weekly", usedPercent: 6.6, resetsAt: new Date(T0 + 3 * day).toISOString() };
    });
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(grokUsage.run).toHaveBeenCalledTimes(1);
    expect(mod.modelQuotaStore.list()).toEqual([]);
    expect(grokCalls()).toHaveLength(0); // no billing fallback either
  });

  it("sends no billing request when the grok runtime is replaced and then the CLI fails", async () => {
    cliBinary.value = "/opt/grok/bin/grok";
    grokUsage.run.mockImplementation(async () => {
      runtime.runtimes = new Map([["grok", { runtime: {} }]]);
      throw new Error("cli_error");
    });
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(grokCalls()).toHaveLength(0);
    expect(mod.modelQuotaStore.list()).toEqual([]);
  });

  it("still falls back to billing when the CLI fails with nothing changed", async () => {
    cliBinary.value = "/opt/grok/bin/grok";
    grokUsage.run.mockRejectedValue(new Error("cli_error"));
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(grokCalls()).toHaveLength(1);
    expect(mod.modelQuotaStore.list()).toMatchObject([{ source: "grok-billing" }]);
  });

  it("sends no billing request when the grok runtime is replaced during the CLI probe", async () => {
    cliBinary.value = undefined;
    const runtimeStatus = await import("../extensions/runtime-status.js");
    vi.spyOn(runtimeStatus, "runtimeCliBinary").mockImplementationOnce(async () => {
      runtime.runtimes = new Map([["grok", { runtime: {} }]]);
      return undefined;
    });
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(grokCalls()).toHaveLength(0);
    expect(mod.modelQuotaStore.list()).toEqual([]);
  });

  it.each([
    ["multi-user gateway", () => { runtime.multiUser = true; }],
    ["grok runtime not registered", () => { runtime.runtimes = new Map(); }],
  ])("never runs the grok CLI on a %s", async (_name, close) => {
    cliBinary.value = "/opt/grok/bin/grok";
    grokUsage.run.mockResolvedValue({});
    close();
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(grokUsage.run).not.toHaveBeenCalled();
  });

  it.each([
    ["multi-user gateway", () => { runtime.multiUser = true; }],
    ["grok runtime not registered", () => { runtime.runtimes = new Map(); }],
  ])("makes no Grok request with a login present on %s", async (_name, close) => {
    close();
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(grokCalls()).toHaveLength(0);
    expect(mod.modelQuotaStore.list()).toEqual([]);
  });

  it("makes no request when quota polling is disabled", async () => {
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(grokCalls()).toHaveLength(0);
  });

  it("is on unless the config sets enabled to false", async () => {
    const { modelQuotaEnabled } = await import("./runtime.js");
    expect(modelQuotaEnabled({})).toBe(true);
    expect(modelQuotaEnabled({ modelQuota: { enabled: true } })).toBe(true);
    expect(modelQuotaEnabled({ modelQuota: { enabled: false } })).toBe(false);
  });

  it("starts and stops polling when a config reload flips modelQuota.enabled", async () => {
    const mod = await import("./runtime.js");
    const { setLoadedConfig } = await import("../config/index.js");
    mod.startModelQuotaPollers(false);
    mod.followModelQuotaConfig();
    setLoadedConfig({ modelQuota: { enabled: true } } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(grokCalls()).toHaveLength(1);
    setLoadedConfig({ modelQuota: { enabled: false } } as never);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(grokCalls()).toHaveLength(1);
    mod.stopModelQuotaPollers();
    setLoadedConfig({} as never);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(grokCalls()).toHaveLength(1);
  });

  it("empties the visible store once the login that had a reading is gone", async () => {
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(mod.modelQuotaStore.list()).toHaveLength(1);
    fs.rmSync(path.join(home, "auth.json"));
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(mod.modelQuotaStore.list()).toEqual([]);
  });

  it("replaces the ring when the user id changes", async () => {
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    const [before] = mod.modelQuotaStore.list();
    writeLogin("user-2");
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    const after = mod.modelQuotaStore.list();
    expect(after).toHaveLength(1);
    expect(after[0].accountRef).not.toBe(before.accountRef);
  });

  it("shows an Antigravity ring from the loaded runtime's quota hook, and drops it when the runtime unloads", async () => {
    runtime.runtimes = new Map([["antigravity", { runtime: { quota: async () => ({
      groups: [{ id: "gemini", label: "Gemini", windows: [{ kind: "weekly", usedPercent: 12, resetAt: T0 / 1000 + 3600, windowSeconds: 604800 }] }],
    }) } }]]);
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(mod.modelQuotaStore.list()).toMatchObject([{ provider: "antigravity", accountRef: "gemini", planLabel: "Gemini", source: "agy-usage", status: "known" }]);
    runtime.runtimes = new Map();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(mod.modelQuotaStore.list()).toEqual([]);
  });
});

describe("Codex CLI login fallback wiring", () => {
  let codexHome: string;
  let fetcher: ReturnType<typeof vi.fn>;
  const token = `e30.${Buffer.from(JSON.stringify({
    exp: T0 / 1000 + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
  })).toString("base64url")}.sig`;
  const usage = { plan_type: "plus", rate_limit: { primary_window: { used_percent: 10, reset_at: T0 / 1000 + 3600, limit_window_seconds: 18000 } } };
  const codexCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes("chatgpt.com"));

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-runtime-"));
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("GROK_HOME", codexHome);
    fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: token } }));
    runtime.multiUser = false;
    runtime.runtimes = new Map([["codex", { runtime: {} }]]);
    cliDetected.value = true;
    fetcher = vi.fn(async () => new Response(JSON.stringify(usage)));
    vi.stubGlobal("fetch", fetcher);
    (await import("../config/index.js")).setLoadedConfig({} as never);
  });

  afterEach(async () => {
    (await import("./runtime.js")).stopModelQuotaPollers();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(codexHome, { recursive: true, force: true });
  });

  it("polls Codex usage with the CLI login when the codex CLI is detected", async () => {
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(codexCalls()).toHaveLength(1);
  });

  it.each([
    ["the codex CLI is not detected", () => { cliDetected.value = false; }],
    ["the codex runtime is not registered", () => { runtime.runtimes = new Map(); }],
  ])("makes no Codex request with a CLI login present when %s", async (_name, close) => {
    close();
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(codexCalls()).toHaveLength(0);
  });

  it("makes no Codex request once the loaded config turns multi-user on, before extensions reconcile", async () => {
    const mod = await import("./runtime.js");
    const { setLoadedConfig } = await import("../config/index.js");
    mod.followModelQuotaConfig();
    // The runtime still reports single-user; only the new config says multi-user.
    setLoadedConfig({ extensions: { multiUser: { enabled: true } } } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.multiUser).toBe(false);
    expect(codexCalls()).toHaveLength(0);
  });
});

describe("Claude Code CLI login wiring", () => {
  let fetcher: ReturnType<typeof vi.fn>;
  const claudeCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes("anthropic.com"));

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    vi.stubEnv("CODEX_HOME", path.join(os.tmpdir(), "no-codex-home"));
    vi.stubEnv("GROK_HOME", path.join(os.tmpdir(), "no-grok-home"));
    runtime.multiUser = false;
    runtime.runtimes = new Map([["claude-code", { runtime: {} }]]);
    cliDetected.value = true;
    fetcher = vi.fn(async () => new Response(JSON.stringify({ five_hour: { utilization: 10, resets_at: "2026-11-03T06:00:00Z" } })));
    vi.stubGlobal("fetch", fetcher);
    (await import("../config/index.js")).setLoadedConfig({} as never);
  });

  afterEach(async () => {
    (await import("./runtime.js")).stopModelQuotaPollers();
    keychain.read = undefined;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("drops a Keychain login that returns after the gateway went multi-user", async () => {
    let release!: (login: unknown) => void;
    keychain.read = () => new Promise((resolve) => { release = resolve; });
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    // The prompt is still open when a reload turns multi-user on; polling stays enabled.
    runtime.multiUser = true;
    release({ accessToken: "dummy-claude-cli", expired: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(claudeCalls()).toHaveLength(0);
  });

  it("drops a Keychain login that returns after the claude-code runtime was replaced", async () => {
    let release!: (login: unknown) => void;
    keychain.read = () => new Promise((resolve) => { release = resolve; });
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    // Reinstalled while the prompt is open: a new runtime object whose probe has not run.
    runtime.runtimes = new Map([["claude-code", { runtime: {} }]]);
    release({ accessToken: "dummy-claude-cli", expired: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(claudeCalls()).toHaveLength(0);
  });

  it("polls with the Keychain login on a single-user gateway", async () => {
    keychain.read = async () => ({ accessToken: "dummy-claude-cli", expired: false });
    const mod = await import("./runtime.js");
    mod.startModelQuotaPollers(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(claudeCalls()).toHaveLength(1);
  });
});
