import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root: string;
let home: string;
beforeEach(async () => {
  vi.resetModules();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "model-access-"));
  home = path.join(root, "yoplai");
  await fs.mkdir(home);
  stubDesktopTestEnv(root, home);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it("checks a new key alone before replacement", async () => {
  const { createModelAuth } = await import("./model-auth.js");
  const { createModelAccess } = await import("./model-access.js");
  const file = path.join(home, "auth.json");
  await fs.writeFile(file, JSON.stringify({ openai: { type: "api_key", key: "fake-old-key" } }));
  const checkKey = vi.fn(async (_provider: string, key: string) => key === "fake-new-key");
  const { routes } = createModelAccess(home, { createAuth: createModelAuth, checkKey });
  const post = (body: Record<string, unknown>) => routes.request("/api-key", { method: "POST", body: JSON.stringify({ provider: "openai", ...body }) });
  for (const key of ["!cmd", "$VAR", "${VAR}"]) expect((await post({ key })).status).toBe(400);
  expect((await post({ key: "fake-new-key" })).status).toBe(409);
  expect(checkKey).not.toHaveBeenCalled();
  expect((await post({ key: "fake-bad-key", replace: true })).status).toBe(422);
  expect((await post({ key: "fake-new-key", checkOnly: true })).status).toBe(200);
  expect(JSON.parse(await fs.readFile(file, "utf8")).openai.key === "fake-old-key").toBe(true);
  const saved = await post({ key: "fake-new-key", replace: true });
  expect(await saved.json()).toMatchObject({ provider: "openai", ready: true, saved: true });
  expect(JSON.parse(await fs.readFile(file, "utf8")).openai.key === "fake-new-key").toBe(true);
  expect((await (await routes.request("/")).text()).includes("fake-new-key")).toBe(false);
  expect((await routes.request("/openai", { method: "DELETE" })).status).toBe(204);
});

it("lists the six CLI runtimes with what the device has and what is installed", async () => {
  const bin = path.join(root, "bin");
  await fs.mkdir(bin);
  vi.stubEnv("PATH", bin);
  // pi prints its version on stderr; agy exits non-zero; codex hangs past the probe limit.
  await fs.writeFile(path.join(bin, "pi"), '#!/bin/sh\nprintf "pi 1.6.0\\n" >&2\n', { mode: 0o700 });
  await fs.writeFile(path.join(bin, "grok"), '#!/bin/sh\nprintf "grok 0.9.1\\n"\n', { mode: 0o700 });
  await fs.writeFile(path.join(bin, "agy"), "#!/bin/sh\nexit 2\n", { mode: 0o700 });
  await fs.writeFile(path.join(bin, "codex"), "#!/bin/sh\ntrap '' TERM\n/bin/sleep 5\n", { mode: 0o700 });
  // macOS checks a new executable on its first run. Under a full test run that
  // takes longer than the probe limit, so run the quick scripts once beforehand.
  const { execFile } = await import("node:child_process");
  for (const name of ["pi", "grok", "agy"]) {
    await new Promise((resolve) => execFile(path.join(bin, name), ["--version"], resolve));
  }
  const { getExtensionRuntime } = await import("../extensions/registry.js");
  const { runtimeFixture } = await import("../test-utils/durable-runtime.js");
  const { createModelAccess } = await import("./model-access.js");
  const { routes } = createModelAccess(home);
  const read = async () => (await routes.request("/")).json() as Promise<Record<string, unknown> & { cliRuntimes: Array<Record<string, unknown>> }>;
  const before = await read();
  expect(before).not.toHaveProperty("external");
  expect(before.cliRuntimes).toEqual([
    { id: "codex", name: "Codex CLI", detected: false, installed: false, enabled: false },
    { id: "claude-code", name: "Claude Code", detected: false, installed: false, enabled: false },
    { id: "opencode", name: "OpenCode CLI", detected: false, installed: false, enabled: false },
    { id: "pi-cli", name: "Pi CLI", detected: true, installed: false, enabled: false, version: "1.6.0" },
    { id: "grok", name: "Grok", detected: true, installed: false, enabled: false, version: "0.9.1" },
    { id: "antigravity", name: "Antigravity", detected: false, installed: false, enabled: false },
  ]);
  // An extension that registers the runtime, however it got there, reads as installed and on.
  getExtensionRuntime().publish([runtimeFixture(async () => ({ text: "Fixture reply" }), { id: "grok", listModels: async () => [{ id: "orchid" }] })]);
  expect((await read()).cliRuntimes.find((row) => row.id === "grok")).toEqual(
    { id: "grok", name: "Grok", detected: true, installed: true, enabled: true, version: "0.9.1" },
  );
}, 6_000);

it("keeps the old login files out of the model list and the old routes gone", async () => {
  await fs.mkdir(path.join(root, ".codex"), { recursive: true });
  await fs.writeFile(path.join(root, ".codex/auth.json"), JSON.stringify({ tokens: { access_token: "fake.e30.sig", account_id: "fake" } }));
  await fs.mkdir(path.join(root, ".pi/agent"), { recursive: true });
  await fs.writeFile(path.join(root, ".pi/agent/auth.json"), JSON.stringify({ "opencode-go": { type: "api_key", key: "fake-pi-go" } }));
  await fs.writeFile(path.join(home, "desktop-model-sources.json"), JSON.stringify({ pi: "enabled", codex: "enabled" }));
  const { createModelAccess } = await import("./model-access.js");
  const { routes, listModels } = createModelAccess(home);
  const legacy = new Set(["pi", "codex", "claude-code", "opencode"]);
  expect((await listModels()).filter((row) => legacy.has(row.source))).toEqual([]);
  expect((await routes.request("/external/pi", { method: "POST", body: JSON.stringify({ enabled: true }) })).status).toBe(404);
});

it("hides a CLI runtime's models without uninstalling it, and keeps that choice across restarts", async () => {
  const { getExtensionRuntime } = await import("../extensions/registry.js");
  const { runtimeFixture } = await import("../test-utils/durable-runtime.js");
  const { createModelAccess } = await import("./model-access.js");
  getExtensionRuntime().publish([runtimeFixture(async () => ({ text: "Fixture reply" }), { id: "opencode", listModels: async () => [{ id: "kite" }] })]);
  const toggle = (access: ReturnType<typeof createModelAccess>, enabled: boolean) =>
    access.routes.request("/cli-runtimes/opencode", { method: "POST", body: JSON.stringify({ enabled }) });
  const rows = async (access: ReturnType<typeof createModelAccess>) => (await access.listModels()).filter((row) => row.runtime === "opencode").map((row) => row.model);
  const first = createModelAccess(home);
  expect(await rows(first)).toEqual(["kite"]);
  const off = await toggle(first, false);
  expect(off.status).toBe(200);
  expect(await off.json()).toMatchObject({ id: "opencode", installed: true, enabled: false });
  expect(await rows(first)).toEqual([]);
  expect(getExtensionRuntime().getAgentRuntimes().has("opencode")).toBe(true);
  const restarted = createModelAccess(home);
  expect(await rows(restarted)).toEqual([]);
  // Already installed: switching on only clears the choice. It does not call the catalog.
  const on = await toggle(restarted, true);
  expect(await on.json()).toMatchObject({ installed: true, enabled: true });
  expect(await rows(restarted)).toEqual(["kite"]);
});

it.each(["anthropic", "openai"])("rejects Claude subscription tokens in the public %s API-key form", async (provider) => {
  const call = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", call);
  const { createModelAccess } = await import("./model-access.js");
  const { routes } = createModelAccess(home);
  const credentialFiles = await fs.readdir(home);
  const response = await routes.request("/api-key", {
    method: "POST",
    body: JSON.stringify({ provider, key: "fixture-sk-ant-oat-subscription", replace: true }),
  });
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ error: "subscription_credential", message: expect.stringContaining("Sign in with Claude") });
  expect(call).not.toHaveBeenCalled();
  expect(await fs.readdir(home)).toEqual(credentialFiles);
});

it("opens an approved browser URL and drops prompts on either abort signal", async () => {
  const { createOAuthAttempts } = await import("./oauth-attempts.js");
  const opener = vi.fn(async (_url: string) => {});
  const prompt = new AbortController();
  let interaction!: AuthInteraction;
  let saves = 0;
  const login = vi.fn(async (_provider, input: AuthInteraction) => {
    interaction = input;
    expect(await input.prompt({ type: "select", message: "test", options: [{ id: "browser", label: "Browser" }] })).toBe("browser");
    input.notify({ type: "auth_url", url: "https://auth.openai.com/login?state=fake-state" });
    try {
      await input.prompt({ type: "manual_code", message: "test", signal: prompt.signal });
      input.signal?.throwIfAborted();
      saves += 1;
    } catch {
      if (!input.signal?.aborted && !prompt.signal.aborted) throw new Error("fake-error");
    }
  });
  const attempts = createOAuthAttempts(login, opener);
  const { handle } = attempts.start("openai-codex");
  await vi.waitFor(() => expect(attempts.status(handle)?.state).toBe("waiting-code"));
  expect(attempts.busy("openai-codex")).toBe(true);
  expect(opener).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(attempts.status(handle)).includes("fake-state")).toBe(false);
  attempts.answer(handle, "fake-code");
  await vi.waitFor(() => expect(attempts.status(handle)?.state).toBe("done"));
  expect(saves).toBe(1);
  await expect(interaction.prompt({ type: "manual_code", message: "test" })).rejects.toThrow();
  const cancelled = attempts.start("openai-codex");
  await vi.waitFor(() => expect(attempts.status(cancelled.handle)?.state).toBe("waiting-code"));
  expect(attempts.cancel(cancelled.handle)?.state).toBe("cancelled");
  await vi.waitFor(() => expect(attempts.busy("openai-codex")).toBe(false));
  expect(saves).toBe(1);
  const callback = attempts.start("openai-codex");
  await vi.waitFor(() => expect(attempts.status(callback.handle)?.state).toBe("waiting-code"));
  prompt.abort();
  expect(attempts.answer(callback.handle, "fake-late-code")).toBeUndefined();
  await vi.waitFor(() => expect(attempts.status(callback.handle)?.state).toBe("done"));
  expect(saves).toBe(1);
});

it("resumes an open attempt and requires the Claude warning for a new attempt", async () => {
  const { createModelAuth } = await import("./model-auth.js");
  const { createModelAccess } = await import("./model-access.js");
  const auth = await createModelAuth({ home });
  const login = vi.spyOn(auth.runtime, "login").mockImplementation(async (_provider, _type, io) => {
    await io.prompt({ type: "manual_code", message: "test" });
    throw new Error("fake-provider-private-error");
  });
  const { routes } = createModelAccess(home, { createAuth: async () => auth, open: async () => {} });
  const start = (provider: string, body = {}) => routes.request(`/oauth/${provider}`, { method: "POST", body: JSON.stringify(body) });
  expect((await start("anthropic")).status).toBe(409);
  expect(login).not.toHaveBeenCalled();
  const res = await start("anthropic", { warningAccepted: true });
  expect(res.status).toBe(202);
  const { handle } = await res.json();
  const listing = async () => (await routes.request("/")).json();
  await vi.waitFor(async () => expect(await listing()).toMatchObject({ attempts: [{ handle, provider: "anthropic", state: "waiting-code" }] }));
  const resumed = await start("anthropic");
  expect(resumed.status).toBe(200);
  expect(await resumed.json()).toEqual({ handle, provider: "anthropic", state: "waiting-code", resumed: true });
  expect(login).toHaveBeenCalledTimes(1);
  const answer = await routes.request(`/oauth/attempts/${handle}/answer`, { method: "POST", body: '{"code":"fake-code"}' });
  expect(answer.status).toBe(200);
  const status = async () => (await routes.request(`/oauth/attempts/${handle}`)).text();
  await vi.waitFor(async () => expect(await status()).toContain('"failed"'));
  expect((await status()).includes("fake-provider-private-error")).toBe(false);
  expect(await listing()).toMatchObject({ attempts: [] });
});

it("expires attempts after ten minutes and refuses other browser hosts", async () => {
  const { createOAuthAttempts } = await import("./oauth-attempts.js");
  vi.useFakeTimers();
  const opener = vi.fn(async (_url: string) => {});
  const attempts = createOAuthAttempts(async (provider, io) => {
    if (provider === "anthropic") io.notify({ type: "auth_url", url: "https://claude.ai.example.test/?state=fake-state" });
    await io.prompt({ type: "manual_code", message: "test" });
  }, opener);
  const wrong = attempts.start("anthropic");
  const expired = attempts.start("openai-codex");
  await vi.advanceTimersByTimeAsync(1);
  expect(attempts.status(wrong.handle)?.state).toBe("failed");
  await vi.advanceTimersByTimeAsync(599_999);
  expect(attempts.status(expired.handle)).toMatchObject({ state: "failed", message: "The sign-in time expired. Start again." });
  expect(attempts.answer(expired.handle, "fake-late-code")).toBeUndefined();
  expect(opener).not.toHaveBeenCalled();
});

it("lists models for the registered Device runtime", async () => {
  const { getExtensionRuntime } = await import("../extensions/registry.js");
  const { createModelAccess } = await import("./model-access.js");
  const { runtimeFixture } = await import("../test-utils/durable-runtime.js");
  const { listModels } = createModelAccess(home);
  const loginRows = await listModels();
  const status = vi.fn(async () => { throw new Error("Status must not run while listing models"); });
  getExtensionRuntime().publish([runtimeFixture(async () => ({ text: "Fixture reply" }), {
    id: "claude-code", displayName: "Fixture CLI", status,
    listModels: async () => [{ id: "orchid", label: "Orchid" }, { id: "default" }],
  })]);
  expect(await listModels()).toEqual([...loginRows,
    { provider: "claude-code", model: "orchid", name: "Orchid", source: "claude-code", runtime: "claude-code", ready: false, free: false, credentialType: "oauth", default: false },
    { provider: "claude-code", model: "default", name: "default", source: "claude-code", runtime: "claude-code", ready: false, free: false, credentialType: "oauth", default: true },
  ]);
  expect(status).not.toHaveBeenCalled();
});

it("keeps the catalog usable when Device runtime discovery fails or is restricted", async () => {
  const { getExtensionRuntime } = await import("../extensions/registry.js");
  const { runtimeFixture } = await import("../test-utils/durable-runtime.js");
  const { multiUserExtension } = await import("@yoplai/extension-multi-user");
  const { createModelAccess } = await import("./model-access.js");
  const reply = async () => ({ text: "Fixture reply" });
  const fixtures = [
    runtimeFixture(reply, { id: "pi-cli" }),
    runtimeFixture(reply, { id: "opencode", listModels: async () => [{ id: "kite" }] }),
    runtimeFixture(reply, { id: "codex", listModels: async () => [{ id: "heron" }] }),
    runtimeFixture(reply, { id: "claude-code", singleUserOnly: true, listModels: async () => [{ id: "wren" }, { id: "finch" }] }),
    runtimeFixture(reply, { id: "grok", listModels: async () => [{ id: "orchid", label: "Orchid" }] }),
    runtimeFixture(reply, { id: "antigravity", singleUserOnly: true, listModels: async () => [{ id: "aster" }] }),
    runtimeFixture(reply, { id: "offline", listModels: async () => { throw new Error("Offline fixture"); } }),
    runtimeFixture(reply, { id: "empty", listModels: async () => [] }),
    runtimeFixture(reply, { id: "unmapped" }),
  ];
  const extension = { ...fixtures[0], getRuntimes: () => fixtures.flatMap((fixture) => fixture.getRuntimes?.() ?? []) };
  const registry = getExtensionRuntime();
  const { listModels } = createModelAccess(home);
  const loginRows = await listModels();
  const deviceRows = async () => (await listModels()).filter((row) => row.runtime)
    .map(({ provider, model, name, source, runtime }) => ({ provider, model, name, source, runtime }));
  const availableInMultiUser = [
    { provider: "pi-cli", model: "default", name: "default", source: "pi", runtime: "pi-cli" },
    { provider: "opencode", model: "kite", name: "kite", source: "opencode", runtime: "opencode" },
    { provider: "codex", model: "heron", name: "heron", source: "codex", runtime: "codex" },
    { provider: "grok", model: "orchid", name: "Orchid", source: "cli", runtime: "grok" },
  ];
  registry.publish([extension, multiUserExtension]);
  expect(await deviceRows()).toEqual(availableInMultiUser);
  expect((await listModels()).filter((row) => !row.runtime)).toEqual(loginRows);
  registry.publish([extension]);
  const unrestrictedRows = await deviceRows();
  expect(unrestrictedRows).toHaveLength(7);
  expect(unrestrictedRows).toEqual(expect.arrayContaining([...availableInMultiUser,
    { provider: "claude-code", model: "wren", name: "wren", source: "claude-code", runtime: "claude-code" },
    { provider: "claude-code", model: "finch", name: "finch", source: "claude-code", runtime: "claude-code" },
    { provider: "antigravity", model: "aster", name: "aster", source: "cli", runtime: "antigravity" },
  ]));
});

it("reads each CLI runtime's models once until the extension runtime changes", async () => {
  const { getExtensionRuntime } = await import("../extensions/registry.js");
  const { runtimeFixture } = await import("../test-utils/durable-runtime.js");
  const { createModelAccess } = await import("./model-access.js");
  const reply = async () => ({ text: "Fixture reply" });
  const codex = vi.fn(async () => [{ id: "heron" }]);
  let opencodeReady = false;
  const opencode = vi.fn(async () => opencodeReady ? [{ id: "kite" }] : []);
  const publish = () => {
    const fixtures = [runtimeFixture(reply, { id: "codex", listModels: codex }), runtimeFixture(reply, { id: "opencode", listModels: opencode })];
    getExtensionRuntime().publish([{ ...fixtures[0], getRuntimes: () => fixtures.flatMap((fixture) => fixture.getRuntimes?.() ?? []) }]);
  };
  const { listModels } = createModelAccess(home);
  const cli = async () => (await listModels()).filter((row) => row.runtime).map((row) => row.model);
  publish();
  // Two pickers open at once share one read.
  const [first, second] = await Promise.all([cli(), cli()]);
  expect(first).toEqual(["heron"]);
  expect(second).toEqual(["heron"]);
  expect(codex).toHaveBeenCalledTimes(1);
  // An empty list is not kept: a CLI that was not ready is asked again.
  opencodeReady = true;
  expect(await cli()).toEqual(["heron", "kite"]);
  expect(codex).toHaveBeenCalledTimes(1);
  expect(opencode).toHaveBeenCalledTimes(2);
  // A reconcile (install, update, binary path change) publishes new runtimes and drops the cache.
  publish();
  expect(await cli()).toEqual(["heron", "kite"]);
  expect(codex).toHaveBeenCalledTimes(2);
  expect(opencode).toHaveBeenCalledTimes(3);
});

it("shares a slow CLI read past the TTL and starts the TTL when the read ends", async () => {
  const { getExtensionRuntime } = await import("../extensions/registry.js");
  const { runtimeFixture } = await import("../test-utils/durable-runtime.js");
  const { createModelAccess } = await import("./model-access.js");
  const reply = async () => ({ text: "Fixture reply" });
  const finish: Array<(models: Array<{ id: string }>) => void> = [];
  const codex = vi.fn(() => new Promise<Array<{ id: string }>>((resolve) => { finish.push(resolve); }));
  const publish = () => getExtensionRuntime().publish([runtimeFixture(reply, { id: "codex", listModels: codex })]);
  const { listModels } = createModelAccess(home);
  const cli = async (options?: { fresh?: string[] }) => (await listModels(options)).filter((row) => row.runtime).map((row) => row.model);
  let now = 1_000_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    publish();
    const first = cli();
    await vi.waitFor(() => expect(codex).toHaveBeenCalledTimes(1));
    // The read is still running two minutes later: a new picker joins it.
    now += 120_000;
    const second = cli();
    await Promise.resolve();
    expect(codex).toHaveBeenCalledTimes(1);
    finish[0]([{ id: "heron" }]);
    expect(await first).toEqual(["heron"]);
    expect(await second).toEqual(["heron"]);
    // The minute counts from the answer, not from the start of the read.
    now += 59_000;
    expect(await cli()).toEqual(["heron"]);
    expect(codex).toHaveBeenCalledTimes(1);
    now += 2_000;
    const expired = cli();
    await vi.waitFor(() => expect(codex).toHaveBeenCalledTimes(2));
    finish[1]([{ id: "egret" }]);
    expect(await expired).toEqual(["egret"]);
    // A write asks for a fresh read even within the minute.
    const write = cli({ fresh: ["codex"] });
    await vi.waitFor(() => expect(codex).toHaveBeenCalledTimes(3));
    finish[2]([{ id: "ibis" }]);
    expect(await write).toEqual(["ibis"]);
    expect(await cli()).toEqual(["ibis"]);
    // A reconcile during a read starts a new read; the old answer does not land in the new cache.
    const stale = cli({ fresh: ["codex"] });
    await vi.waitFor(() => expect(codex).toHaveBeenCalledTimes(4));
    publish();
    const current = cli();
    await vi.waitFor(() => expect(codex).toHaveBeenCalledTimes(5));
    finish[3]([{ id: "old" }]);
    finish[4]([{ id: "new" }]);
    expect(await stale).toEqual(["old"]);
    expect(await current).toEqual(["new"]);
    expect(await cli()).toEqual(["new"]);
    expect(codex).toHaveBeenCalledTimes(5);
  } finally {
    clock.mockRestore();
  }
});

it("names each extra CLI's tab and gives it the icon its extension ships", async () => {
  const { GatewayConfigSchema } = await import("@yoplai/shared");
  const { getExtensionRuntime, loadExtensions } = await import("../extensions/registry.js");
  const { createModelAccess } = await import("./model-access.js");
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';
  const extensionsPath = path.join(root, "extensions");
  const write = async (folder: string, runtimeId: string, displayName: string, withIcon: boolean) => {
    const dir = path.join(extensionsPath, folder);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    if (withIcon) await fs.writeFile(path.join(dir, "icon.svg"), icon);
    await fs.writeFile(path.join(dir, "index.js"), `export default {
      id: ${JSON.stringify(folder)}, displayName: "Fixture", description: "A CLI fixture.", dependencies: [],
      configSchema: { parse: (value) => value, safeParse: (value) => ({ success: true, data: value }) },
      routePrefixes: [], validateConfig: () => ({ valid: true, errors: [] }),
      registerRoutes: () => undefined, start: async () => undefined, stop: async () => undefined, capabilities: () => [],
      getRuntimes: () => [{
        id: ${JSON.stringify(runtimeId)}, displayName: ${JSON.stringify(displayName)},
        capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: false, fullHistory: false },
        resolveDisplayModel: ({ model }) => model, run: async () => ({ text: "" }),
        listModels: async () => ${runtimeId === "grok" ? '[{ id: "orchid" }, { id: "willow" }]' : '[{ id: "orchid" }]'},
      }],
    };`);
  };
  await write("grok", "grok", "Grok CLI", true);
  await write("antigravity", "antigravity", "Antigravity", false);
  // A CLI with a dedicated Device tab uses the tab's built-in mark, not its extension icon.
  await write("codex", "codex", "Codex CLI", true);
  try {
    await loadExtensions(GatewayConfigSchema.parse({ version: 3, extensionsPath, agents: [] }));
    const { routes } = createModelAccess(home);
    const body = await (await routes.request("/models")).json() as { models: Array<Record<string, unknown>>; runtimeIcons: Record<string, string> };
    const rows = body.models.filter((row) => row.runtime);
    expect(rows.map(({ runtime, source, runtimeName }) => ({ runtime, source, runtimeName }))).toEqual(expect.arrayContaining([
      { runtime: "grok", source: "cli", runtimeName: "Grok CLI" },
      { runtime: "antigravity", source: "cli", runtimeName: "Antigravity" },
      { runtime: "codex", source: "codex", runtimeName: undefined },
    ]));
    expect(rows).toHaveLength(4);
    // The icon is sent once per CLI, not on each of its model rows.
    expect(body.runtimeIcons).toEqual({ grok: `data:image/svg+xml;base64,${Buffer.from(icon).toString("base64")}` });
    expect(rows.some((row) => "runtimeIcon" in row)).toBe(false);
  } finally {
    getExtensionRuntime().publish([]);
  }
});
