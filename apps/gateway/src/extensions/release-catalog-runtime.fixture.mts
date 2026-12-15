import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { GatewayConfigSchema, getOAuthProvider } from "@mage/shared";
import { getConfigPath, loadConfig, setLoadedConfig, CONFIG_DIR } from "../config/index.js";
import { startGatewayHotReload } from "../config/hot-reload.js";
import { listSettingsChanges } from "../audit/store.js";
import { createModelAccess } from "../desktop/model-access.js";
import { listAgentRuntimes } from "../sdk/registry.js";
import { agentEventBus } from "../agents/events.js";
import { abortAgentRun, runAgent } from "../agents/runner.js";
import { getSimpleHistory, readSessionMeta } from "../history/store.js";
import { prepareStartupConfig } from "../config/validate.js";
import { app } from "../server/index.js";
import { buildInnerApi } from "../server/api.core.js";
import { getCurrentInnerApi, getExtensionRuntime, loadExtensions, setExtensionActivator, stopCurrentExtensions } from "./registry.js";
import { bindExtensionContext, createExtensionContext } from "./context.js";
import { reloadAfterExtensionWrite } from "./reload.js";
import { fixtureRelease, packFixture } from "./release-bundle.fixture.js";
import { buildExtensionCatalog } from "./catalog.js";

const base = "http://127.0.0.1:19143";
const root = path.join(CONFIG_DIR, "extensions");
const mode = process.argv[2];
const runtimeDefault = mode === "runtime-default";
// The onboarding route installs by catalog id, so this mode uses a catalog id that equals its runtime id.
const onboarding = mode === "onboarding-runtime";
const runtimeSettings = mode === "runtime-settings";
const runtimeChat = ["runtime-chat", "runtime-restart", "runtime-invalid", "runtime-update", "runtime-remove", "runtime-failures", "runtime-queue-failure"].includes(mode);
const multiUser = mode === "fork-race" || runtimeSettings ? {
  enabled: true, emailAndPassword: { enabled: true }, sessionSecret: "fixture-session-secret-at-least-32-characters",
} : undefined;
const agentYaml = path.join(CONFIG_DIR, "agent.yaml");
const fixtureYaml = "id: fixture\nname: Fixture\nmodel:\n  provider: openai\n  model: fixture\n";
const config = GatewayConfigSchema.parse({ version: 3, agents: [{ id: "fixture", name: "Fixture", workspace: CONFIG_DIR, ...(["selection", "double-rename"].includes(mode) ? { extensions: { retained: { enabled: true }, dependent: { enabled: true } } } : {}), ...(runtimeChat ? { sdk: "echo" } : onboarding ? { sdk: "claude-code" } : { model: { provider: "openai", model: "fixture" } }) }], extensionsPath: root,
  extensions: { ...(!runtimeDefault && !onboarding && mode !== "runtime-remove" ? { sample: { enabled: true } } : {}), ...(["recovery-routes", "restart", "status-race"].includes(mode) ? { other: { enabled: true }, dependent: { enabled: true } } : {}), multiUser }, extensionCatalog: { url: `${base}/catalog.json` } });
const scribeYaml = fixtureYaml.replace("fixture\nname: Fixture", "scribe\nname: Scribe");
const scribeDir = path.join(CONFIG_DIR, "agents", "scribe");
if (multiUser) {
  await fs.mkdir(scribeDir, { recursive: true });
  await fs.writeFile(path.join(scribeDir, "agent.yaml"), scribeYaml);
  config.agents.push({ ...config.agents[0], id: "scribe", name: "Scribe", workspace: scribeDir });
}
setLoadedConfig(config);
const initial = await loadExtensions(config);
const ctx = createExtensionContext(config);
if (multiUser) await initial.find((extension) => extension.id === "multiUser")!.start(ctx);
const hooks: string[] = [];
const oauthAtStart: (string | undefined)[] = [];
const configAtStart: (boolean | undefined)[] = [];
const log = console.log;
console.log = (...args) => {
  if (/^\w+ (start|stop)$/.test(String(args[0]))) hooks.push(args.join(" "));
  else log(...args);
};
setExtensionActivator(async (extension) => {
  if (extension.id === "sample") {
    oauthAtStart.push(getOAuthProvider("sampleProvider")?.tokenUrl);
    configAtStart.push(loadConfig().extensionCatalog?.enabled);
  }
  if (["sample", "claude-code", "mcp", "retained", "inactive", "dependent", "other", "mail", "drive"].includes(extension.id)) {
    await extension.start(bindExtensionContext(ctx, extension));
  }
}, buildInnerApi, buildInnerApi(initial));

let fixture = fixtureRelease(base, "1.0.0", { failStop: mode === "stop", readOnStop: mode === "success", failSecondStart: mode === "restart", reportPagePrefix: mode === "prefix", oauthTokenUrl: "https://example.test/v1", id: onboarding ? "claude-code" : undefined, runtimeId: runtimeDefault || onboarding ? "claude-code" : runtimeChat || runtimeSettings || mode === "runtime-conflicts" ? "echo" : undefined, runtimeStatus: runtimeSettings });
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
let dropEntry = false;
let catalogEntries: (typeof fixture.entry)[] | undefined;
let pauseBundle: Promise<void> | undefined;
let downloaded: (() => void) | undefined;
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  if (url.pathname === "/catalog.json") return Response.json({ ...fixture.catalog, extensions: dropEntry ? [] : catalogEntries ?? fixture.catalog.extensions });
  downloaded?.();
  await pauseBundle;
  return new Response(new Uint8Array(fixture.bundle));
};
let cookie: string | undefined;
if (multiUser) {
  const response = await app.request("/api/auth/sign-up/email", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Fixture", email: "fixture@example.test", password: "fixture-password-123" }),
  });
  assert.equal(response.status, 200, await response.text());
  cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  assert.ok(cookie);
}
const collection = "/api/admin/extension-catalog";
let catalogOffline = false;
const serveFixture = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (catalogOffline) throw new Error("offline fixture");
  return serveFixture(input, init);
};
const call = async (method: string, url: string, status: number, headers?: HeadersInit, body?: unknown) => {
  const requestHeaders = new Headers(headers);
  if (cookie) requestHeaders.set("cookie", cookie);
  if (body !== undefined) requestHeaders.set("content-type", "application/json");
  const response = await app.request(url, { method, headers: requestHeaders, body: JSON.stringify(body) });
  const text = await response.text();
  assert.equal(response.status, status, text);
  return text;
};
const install = (status = 200, id = "sample") => call("POST", `${collection}/${id}/install`, status);
const remove = (status = 200, id = "sample") => call("DELETE", `${collection}/${id}`, status);
const refresh = () => call("POST", `${collection}/refresh`, 200);
const answer = (status = 200) => call("GET", "/api/sample", status);
const toolAnswer = async () => {
  const agent = config.agents[0];
  const tool = await getExtensionRuntime().getTool(agent, "sample_version", config);
  assert.ok(tool);
  return tool.execute({}, { agent, config });
};
const readRecord = () => fs.readFile(path.join(root, "sample", ".install.json"), "utf8");

if (onboarding) {
  const runtimeId = "claude-code";
  const access = () => createModelAccess(CONFIG_DIR).routes;
  const post = (id: string, body: unknown) => access().request(`/cli-runtimes/${id}`, { method: "POST", body: JSON.stringify(body) });
  const entry = async () => ((await (await access().request("/")).json()) as { cliRuntimes: { id: string; installed: boolean; enabled: boolean }[] }).cliRuntimes.find(({ id }) => id === runtimeId);
  const modelRows = async () => ((await (await access().request("/models")).json()) as { models: { runtime?: string }[] }).models.filter((row) => row.runtime === runtimeId);
  const catalogDisabled = { ...config, extensionCatalog: { ...config.extensionCatalog!, enabled: false } };

  assert.ok(!("external" in (await (await access().request("/")).json())));
  assert.deepEqual([(await entry())?.installed, (await entry())?.enabled], [false, false]);
  assert.equal((await post("unknown-cli", { enabled: true })).status, 404);
  assert.equal((await access().request("/external/pi", { method: "POST", body: JSON.stringify({ enabled: true }) })).status, 404);

  catalogOffline = true;
  const offline = await post(runtimeId, { enabled: true });
  assert.equal(offline.status, 502);
  assert.equal(((await offline.json()) as { message: string }).message, "Catalog not reachable.");
  catalogOffline = false;
  assert.equal((await entry())?.installed, false);

  setLoadedConfig(catalogDisabled);
  assert.equal((await post(runtimeId, { enabled: true })).status, 404);
  setLoadedConfig(config);
  assert.equal((await entry())?.installed, false);

  setLoadedConfig({ ...config, extensions: { [runtimeId]: { enabled: false } } });
  const disabled = await post(runtimeId, { enabled: true });
  assert.equal(disabled.status, 409);
  assert.equal(((await disabled.json()) as { message: string }).message, "The extension is installed but disabled in the gateway config.");
  assert.equal((await entry())?.installed, false);
  setLoadedConfig(config);
  await remove(200, runtimeId);

  assert.deepEqual(await modelRows(), []);
  const installed = await post(runtimeId, { enabled: true });
  assert.equal(installed.status, 200, await installed.clone().text());
  const installedRow = await installed.json() as { id: string; name: string; installed: boolean; enabled: boolean };
  assert.deepEqual([installedRow.id, installedRow.name, installedRow.installed, installedRow.enabled], [runtimeId, "Claude Code", true, true]);
  assert.equal((await modelRows()).length, 1);
  const { entries } = listSettingsChanges({ action: "extension.install" });
  assert.ok(entries.some((row) => row.targetId === runtimeId && row.actorUserId === "local"));

  // Switching off hides the models but keeps the extension and its runtime.
  await post(runtimeId, { enabled: false });
  assert.deepEqual([(await entry())?.installed, (await entry())?.enabled], [true, false]);
  assert.deepEqual(await modelRows(), []);
  assert.ok(getExtensionRuntime().getAgentRuntimes().has(runtimeId));
  assert.ok(listAgentRuntimes().some(({ id }) => id === runtimeId));
  // An agent already on the hidden runtime still gets a real reply from it.
  const hiddenTurn = await runAgent({ agentId: "fixture", sessionId: "hidden-runtime", message: "still here", source: "web" });
  assert.match(hiddenTurn.payloads[0]?.text ?? "", /^1\.0\.0 new [\da-f-]+: still here$/);
  assert.deepEqual(await modelRows(), []);
  // A new route set reads the saved choice, so it survives a restart.
  assert.equal((await entry())?.enabled, false);
  await post(runtimeId, { enabled: true });
  assert.equal((await modelRows()).length, 1);
  await remove(200, runtimeId);

  // An install from the catalog page shows as on in onboarding without a call to it.
  await install(200, runtimeId);
  assert.deepEqual([(await entry())?.installed, (await entry())?.enabled], [true, true]);
  assert.equal((await modelRows()).length, 1);
  await stopCurrentExtensions();
  process.exit(0);
}
await call("POST", `${collection}/sample/install`, 403, { Origin: "http://127.0.0.1:3999" });
await call("GET", collection, 200);
await call("GET", "/api/capabilities", 200);
if (mode !== "runtime-restart") {
  await answer(404);
  await install();
}
if (runtimeDefault) {
  const runtimeId = "claude-code";
  assert.ok(getExtensionRuntime().getAgentRuntimes().has(runtimeId));
  assert.ok(listAgentRuntimes().some(({ id }) => id === runtimeId));
  assert.deepEqual(JSON.parse(await call("GET", `${collection}/sample/runtime`, 200)), {
    override: null, runtimes: [{ id: "claude-code", displayName: "Echo", status: null }],
  });
  const modelAccess = createModelAccess(CONFIG_DIR);
  const models = (await modelAccess.listModels()).filter(({ runtime }) => runtime === runtimeId);
  assert.deepEqual(models.map(({ source, model }) => ({ source, model })), [{ source: "claude-code", model: "default" }]);
  assert.ok(!(await buildExtensionCatalog(config, config.agents[0])).some(({ id }) => id === "sample"));
  await remove();
  assert.ok(!listAgentRuntimes().some(({ id }) => id === runtimeId));
  assert.ok(!(await modelAccess.listModels()).some(({ runtime }) => runtime === runtimeId));

  setLoadedConfig({ ...config, extensions: { sample: { enabled: false } } });
  await install();
  assert.ok(!getExtensionRuntime().getAgentRuntimes().has(runtimeId));
  await remove();
  setLoadedConfig(config);

  fixture = fixtureRelease(base, "1.0.0", { runtimeId, failConfig: true });
  await refresh();
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (line) => warnings.push(String(line));
  try { await install(); }
  finally { console.warn = warn; }
  assert.ok(warnings.some((line) => line.includes("sample") && line.includes("Config rejected.")), warnings.join("\n"));
  assert.ok(!getExtensionRuntime().getAgentRuntimes().has(runtimeId));
  await remove();
  setLoadedConfig({ ...config, extensions: { sample: {} } });
  assert.match(await install(409), /Config rejected/);
  setLoadedConfig(config);

  fixture = fixtureRelease(base, "1.0.0");
  await refresh();
  await install();
  await answer(404);
  const entry = (await buildExtensionCatalog(config, config.agents[0])).find(({ id }) => id === "sample");
  assert.equal(entry?.enabled, false);
  setLoadedConfig({ ...config, agents: [{ ...config.agents[0], extensions: { sample: { enabled: true } } }] });
  await install();
  assert.equal(await answer(), "1.0.0");
  await stopCurrentExtensions();
  process.exit(0);
}
if (runtimeSettings) {
  const disk = { version: 3, agents: [], extensionsPath: root, extensions: {
    sample: { enabled: true, keep: "setting" }, other: { enabled: true }, multiUser,
  }, extensionCatalog: config.extensionCatalog };
  const realConfig = path.join(CONFIG_DIR, "root.json");
  process.umask(0o022);
  await fs.writeFile(realConfig, JSON.stringify(disk));
  await fs.chmod(realConfig, 0o660);
  await fs.symlink(realConfig, getConfigPath());
  await reloadAfterExtensionWrite();

  const route = `${collection}/sample/runtime`;
  const get = async () => JSON.parse(await call("GET", route, 200));
  const put = (path: unknown, status = 200) => call("PUT", route, status, undefined, { path });
  assert.deepEqual(await get(), {
    override: null,
    runtimes: [{ id: "echo", displayName: "Echo", status: { installed: true, binaryPath: "/detected/echo" } }],
  });
  const rows = JSON.parse(await call("GET", collection, 200)).entries;
  assert.equal(rows.find((row: { id: string }) => row.id === "sample")?.runtime, true);

  await call("PUT", route, 403, { Origin: "http://127.0.0.1:3999" }, { path: "/cli/blocked" });
  await put(42, 400);
  await put("x".repeat(4097), 400);
  await put("/custom/echo");
  assert.deepEqual(await get(), {
    override: "/custom/echo",
    runtimes: [{ id: "echo", displayName: "Echo", status: { installed: true, binaryPath: "/custom/echo" } }],
  });
  assert.deepEqual(JSON.parse(await fs.readFile(realConfig, "utf8")), {
    ...disk, extensions: { ...disk.extensions, sample: { ...disk.extensions.sample, path: "/custom/echo" } },
  });
  assert.ok((await fs.lstat(getConfigPath())).isSymbolicLink());
  assert.equal((await fs.stat(realConfig)).mode & 0o777, 0o660);

  await put("$env:ALG_924_MISSING_TEST_PATH", 409);
  assert.equal((await get()).override, "/custom/echo");
  assert.equal(JSON.parse(await fs.readFile(realConfig, "utf8")).extensions.sample.path, "/custom/echo");
  assert.equal((await fs.stat(realConfig)).mode & 0o777, 0o660);

  await put("/cli/throws");
  assert.equal((await get()).runtimes[0].status, null);
  await put("/cli/hangs");
  const hanging = get();
  const first = await Promise.race([hanging.then(() => "probe"), call("GET", collection, 200).then(() => "catalog")]);
  assert.equal(first, "catalog");
  assert.equal((await hanging).runtimes[0].status, null);
  await put(null);
  assert.equal((await get()).override, null);
  assert.deepEqual(JSON.parse(await fs.readFile(realConfig, "utf8")), disk);
  await put("/custom/echo");
  await put("");
  assert.deepEqual(JSON.parse(await fs.readFile(realConfig, "utf8")), disk);
  const { entries } = listSettingsChanges({ action: "extension.runtime.update" });
  assert.ok(entries.some((entry) => entry.targetId === "sample" && entry.changes.some((change) =>
    change.field === "path" && change.before === null && change.after === "/custom/echo")));

  fixture = fixtureRelease(base, "1.0.0", { id: "other" });
  await refresh();
  await install(200, "other");
  await call("GET", `${collection}/other/runtime`, 404);
  await call("PUT", `${collection}/other/runtime`, 404, undefined, { path: null });
  const user = await app.request("/api/auth/sign-up/email", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Member", email: "member@example.test", password: "fixture-password-123" }),
  });
  assert.equal(user.status, 200);
  const userId = (await user.json()).user.id;
  await call("PATCH", `/api/admin/users/${userId}`, 200, undefined, { approved: true, role: "admin" });
  cookie = user.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  assert.ok(cookie);
  await call("GET", route, 403);
  await put(null, 403);
  await stopCurrentExtensions();
  process.exit(0);
}
assert.equal(await answer(), "1.0.0");
assert.equal(await call("GET", "/x/sample/info", 200), mode === "prefix" ? "/x/sample" : "1.0.0");
assert.equal(await toolAnswer(), "1.0.0");
const firstRecord = await readRecord();
const firstSha256 = fixture.entry.sha256;
const target = path.join(root, "sample");
const snapshot = async (folder: string) => Object.fromEntries(await Promise.all(
  (await fs.readdir(folder)).map(async (name) => [name, await fs.readFile(path.join(folder, name), "utf8")])
));
const firstFiles = await snapshot(target);
const audit = (action: string, before: string | null, after: string | null) => {
  const { entries } = listSettingsChanges({ action });
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.actorUserId, "local");
  assert.equal(entry.action, action);
  assert.equal(entry.targetType, "extension");
  assert.equal(entry.targetId, "sample");
  assert.deepEqual(entry.changes, [{ field: "sha256", before, after }]);
};

switch (mode) {
  case "runtime-queue-failure": {
    const params = { agentId: "fixture", sessionId: "late-handle", source: "web" };
    const ready = gate();
    const held = runAgent({ ...params, message: "delay handle", onEvent: (event) => {
      if (event.type === "text" && event.data === "waiting to publish handle") ready.resolve();
    } });
    await Promise.race([ready.promise, held]);
    const rejected = gate();
    const errors: unknown[] = [];
    const queued = await runAgent({ ...params, message: "reject queue", onEvent: (event) => {
      if (event.type === "error") {
        errors.push([event.kind, event.userMessage]);
        rejected.resolve();
      }
    } });
    assert.equal(queued.payloads[0]?.text, "Message queued for next run");
    await runAgent({ ...params, message: "publish handle" });
    await Promise.all([held, rejected.promise]);
    assert.deepEqual(errors, [["generic", "Echo declined queued input"]]);
    const next = await runAgent({ ...params, message: "next turn" });
    assert.match(next.payloads[0]?.text ?? "", /^1\.0\.0 resumed [\da-f-]+: next turn$/);
    break;
  }
  case "runtime-failures": {
    const params = { agentId: "fixture", sessionId: "failures", source: "web" };
    const errors: unknown[] = [];
    const onEvent: Parameters<typeof runAgent>[0]["onEvent"] = (event) => {
      if (event.type === "error") errors.push([event.kind, event.userMessage]);
    };
    await assert.rejects(runAgent({ ...params, message: "runtime error", turnId: randomUUID(), onEvent }), {
      message: "Echo quota note: sign in first",
    });
    assert.deepEqual(errors, [["generic", "Echo quota note: sign in first"]]);

    const ready = gate();
    const held = runAgent({ ...params, message: "hold", onEvent: (event) => {
      if (event.type === "text" && event.data === "1.0.0 holding") ready.resolve();
    } });
    await Promise.race([ready.promise, held]);
    const queued = await runAgent({ ...params, message: "deferred error", turnId: randomUUID(), onEvent });
    assert.equal(queued.payloads[0]?.text, "Message queued for next run");
    assert.equal(await abortAgentRun(params.agentId, params.sessionId), true);
    await held;
    assert.deepEqual(errors, [
      ["generic", "Echo quota note: sign in first"],
      ["generic", "Echo needs to be signed in"],
    ]);
    break;
  }
  case "runtime-update":
  case "runtime-remove": {
    const removing = mode === "runtime-remove";
    const params = { agentId: "fixture", sessionId: "reload-chat", source: "web" };
    const holdTurn = async (sessionId: string, message: string) => {
      const ready = gate();
      const result = runAgent({
        ...params, sessionId, message,
        onEvent: (event) => {
          if (event.type === "text" && event.data === "1.0.0 holding") ready.resolve();
        },
      });
      await Promise.race([ready.promise, result]);
      return { result };
    };
    const held = await holdTurn(params.sessionId, "hold");
    const stopAfterRemoval = removing ? await holdTurn("stop-after-removal", "hold for stop") : undefined;
    if (removing) {
      await remove();
    } else {
      fixture = fixtureRelease(base, "2.0.0", { runtimeId: "echo" });
      await refresh();
      await install();
    }

    const joined = await runAgent({ ...params, message: removing ? "release" : "follow up" });
    assert.equal(joined.payloads[0]?.text, "Message queued into current run");
    if (!removing) assert.equal(await abortAgentRun(params.agentId, params.sessionId), true);
    if (stopAfterRemoval) {
      assert.equal(await abortAgentRun(params.agentId, "stop-after-removal"), true);
      const stopped = await stopAfterRemoval.result;
      assert.equal(stopped.meta.aborted, true);
      assert.match(stopped.payloads[0]?.text ?? "", /^1\.0\.0 new [\da-f-]+: hold for stop \| 1\.0\.0 stopped$/);
    }
    const first = await held.result;
    assert.match(first.payloads[0]?.text ?? "", removing
      ? /^1\.0\.0 new [\da-f-]+: hold \| 1\.0\.0 queued release$/
      : /^1\.0\.0 new [\da-f-]+: hold \| 1\.0\.0 queued follow up \| 1\.0\.0 stopped$/);
    assert.equal(first.meta.aborted, !removing);
    if (!removing) {
      const next = await runAgent({ ...params, message: "next turn" });
      assert.match(next.payloads[0]?.text ?? "", /^2\.0\.0 resumed [\da-f-]+: next turn$/);
      setLoadedConfig({ ...config, agents: [{ ...config.agents[0], extensions: { sample: { enabled: false } } }] });
    }
    const message = "sdk: echo is not available: install the extension that provides it";
    const errors: unknown[] = [];
    await assert.rejects(runAgent({ ...params, message: "unavailable turn", onEvent: (event) => {
      if (event.type === "error") errors.push([event.kind, event.userMessage]);
    } }), { message });
    assert.deepEqual(errors, [["generic", message]]);
    assert.equal(await abortAgentRun(params.agentId, params.sessionId), false);
    break;
  }
  case "runtime-invalid": {
    const badAgent = { ...config.agents[0], id: "bad", name: "Bad Echo", sandbox: GatewayConfigSchema.shape.agents.element.parse({ ...config.agents[0], sandbox: { enabled: true } }).sandbox };
    const configWithBadAgent = { ...config, agents: [...config.agents, badAgent] };
    const logs: string[] = [];
    const errorLog = console.error;
    console.error = (...args) => { logs.push(args.join(" ")); };
    try {
      const prepared = await prepareStartupConfig(configWithBadAgent, getExtensionRuntime().getLoadedExtensions());
      assert.deepEqual(prepared.resolvedConfig.agents.map((agent) => agent.id), ["fixture", "bad"]);
      setLoadedConfig(prepared.resolvedConfig);
    } finally {
      console.error = errorLog;
    }
    const message = "sandbox is not supported with sdk: echo";
    assert.ok(logs.some((entry) => entry.includes("Bad Echo") && entry.includes(message)), logs.join("\n"));
    const errors: unknown[] = [];
    await assert.rejects(runAgent({
      agentId: "bad", sessionId: "blocked", message: "hello", source: "web",
      onEvent: (event) => {
        if (event.type === "error") errors.push([event.kind, event.userMessage]);
      },
    }), { message });
    assert.deepEqual(errors, [["generic", message]]);
    const good = await runAgent({ agentId: "fixture", sessionId: "working", message: "hello", source: "web" });
    assert.match(good.payloads[0]?.text ?? "", /^1\.0\.0 new [\da-f-]+: hello$/);
    break;
  }
  case "runtime-chat":
  case "runtime-restart": {
    const sessionId = "echo-chat";
    const resumed = mode === "runtime-restart";
    const previous = await readSessionMeta("fixture", sessionId, "echo.native");
    if (resumed) assert.equal(typeof previous, "string");
    else assert.equal(previous, undefined);
    const chunks: string[] = [];
    const unsubscribe = agentEventBus.onStreamEvent((event) => {
      if (event.sessionId === sessionId && event.type === "text") chunks.push(event.data);
    });
    const message = resumed ? "second message" : "hello echo";
    const response = await app.request("/api/agents/fixture/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message, sessionId }),
    });
    unsubscribe();
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    const native = await readSessionMeta("fixture", sessionId, "echo.native");
    assert.equal(typeof native, "string");
    if (resumed) assert.equal(native, previous);
    const expected = `1.0.0 ${resumed ? "resumed" : "new"} ${native}: ${message}`;
    assert.equal(result.payloads[0]?.text, expected);
    assert.equal(chunks.length, 2);
    assert.equal(chunks.join(""), expected);
    const history = await getSimpleHistory("fixture", sessionId);
    const replies = history.filter((entry) => entry.role === "assistant").map((entry) => entry.content);
    assert.deepEqual(replies, resumed ? [`1.0.0 new ${native}: hello echo`, expected] : [expected]);
    break;
  }
  case "runtime-conflicts": {
    setLoadedConfig({ ...config, extensions: { ...config.extensions, other: { enabled: true } } });
    for (const [id, owner] of [["echo", "sample"], ["pi", "core"], ["claude", "core"]]) {
      fixture = fixtureRelease(base, "1.0.0", { id: "other", runtimeId: id });
      await refresh();
      const { error } = JSON.parse(await install(409, "other"));
      assert.match(error, new RegExp(`"${id}"`));
      assert.match(error, new RegExp(`"${owner}"`));
      assert.match(error, /"other"/);
      await assert.rejects(fs.stat(path.join(root, "other")), { code: "ENOENT" });
      assert.equal(await answer(), "1.0.0");
    }
    break;
  }
  case "prefix": break;
  case "restart": {
    for (const id of ["other", "dependent"]) {
      fixture = fixtureRelease(base, "1.0.0", { id, dependencies: id === "dependent" ? ["sample"] : [] });
      await refresh();
      await install(200, id);
      await call("GET", `/api/${id}`, 200);
    }
    fixture = fixtureRelease(base, "2.0.0", { failStart: true, oauthTokenUrl: "https://example.test/v2" });
    await refresh();
    const error = JSON.parse(await install(409)).error;
    await answer(404);
    await call("GET", "/x/sample/info", 404);
    await call("GET", "/api/dependent", 404);
    await call("GET", "/api/other", 200);
    assert.ok(!await getExtensionRuntime().getTool(config.agents[0], "sample_version", config));
    assert.equal(getOAuthProvider("sampleProvider"), undefined);
    assert.equal(await readRecord(), firstRecord);
    assert.match(error, /Start rejected/);
    assert.match(error, /Restart rejected/);

    await fs.writeFile(getConfigPath(), JSON.stringify({ ...config, agents: [] }));
    await reloadAfterExtensionWrite();
    assert.equal(await answer(), "1.0.0");
    assert.equal(await call("GET", "/x/sample/info", 200), "1.0.0");
    assert.equal(await toolAnswer(), "1.0.0");
    assert.equal(getOAuthProvider("sampleProvider")?.tokenUrl, "https://example.test/v1");
    await call("GET", "/api/dependent", 200);
    await call("GET", "/api/other", 200);
    break;
  }
  case "success": {
    fixture = fixtureRelease(base, "2.0.0", { readOnStop: true, oauthTokenUrl: "https://example.test/v2" });
    await refresh();
    const release = gate();
    const reached = gate();
    pauseBundle = release.promise;
    downloaded = reached.resolve;
    const pending = install();
    await reached.promise;
    await install(409);
    release.resolve();
    await pending;
    assert.equal(await answer(), "2.0.0");
    assert.equal(await call("GET", "/x/sample/info", 200), "2.0.0");
    assert.equal(await toolAnswer(), "2.0.0");
    assert.deepEqual(oauthAtStart, ["https://example.test/v1", "https://example.test/v2"]);
    assert.deepEqual(hooks, ["sample start 1.0.0 1.0.0", "sample stop 1.0.0", "sample start 2.0.0 2.0.0"]);
    audit("extension.install", null, firstSha256);
    audit("extension.update", firstSha256, fixture.entry.sha256);
    dropEntry = true;
    await refresh();
    await remove();
    audit("extension.remove", fixture.entry.sha256, null);
    await answer(404);
    assert.equal(getOAuthProvider("sampleProvider"), undefined);
    await assert.rejects(readRecord, { code: "ENOENT" });
    await stopCurrentExtensions();
    assert.equal(hooks.filter((entry) => entry === "sample stop 2.0.0").length, 1);
    break;
  }
  case "status-race": {
    fixture = fixtureRelease(base, "1.0.0", { id: "other", failStart: true });
    await refresh();
    const otherTarget = path.join(root, "other");
    const rename = fs.rename;
    const renamed = gate();
    const release = gate();
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (String(from).startsWith(path.join(root, ".staging") + path.sep) && to === otherTarget) {
        renamed.resolve();
        await release.promise;
      }
    };
    try {
      const pending = install(409, "other");
      await renamed.promise;
      const state = async (method: string, url: string) =>
        (JSON.parse(await call(method, url, 200)).entries as { id: string; state: string }[]).find((entry) => entry.id === "other")?.state;
      const reads = [state("GET", collection), state("POST", `${collection}/refresh`)];
      const early = await Promise.race([Promise.all(reads), new Promise<undefined>((done) => setTimeout(done, 200))]);
      assert.equal(early, undefined, "status read did not wait for the install");
      release.resolve();
      await pending;
      assert.deepEqual(await Promise.all(reads), ["available", "available"]);
      assert.equal(await state("GET", collection), "available");
    } finally {
      release.resolve();
      fs.rename = rename;
    }
    break;
  }
  case "start":
  case "stop":
  case "config":
  case "reload": {
    fixture = fixtureRelease(base, "2.0.0", { failStart: mode === "start", failConfig: mode === "config", failReload: mode === "reload", oauthTokenUrl: "https://example.test/v2" });
    await refresh();
    assert.match(await install(409), mode === "start" ? /Start rejected/ : mode === "stop" ? /Stop rejected/ : mode === "reload" ? /Reload rejected/ : /Config rejected/);
    assert.equal(await answer(), "1.0.0");
    assert.equal(await call("GET", "/x/sample/info", 200), "1.0.0");
    assert.equal(await toolAnswer(), "1.0.0");
    assert.equal(getOAuthProvider("sampleProvider")?.tokenUrl, "https://example.test/v1");
    assert.equal(await readRecord(), firstRecord);
    assert.equal(await fs.readFile(path.join(root, "sample", "LICENSE"), "utf8"), "1.0.0");
    assert.deepEqual(hooks, ["sample start 1.0.0 1.0.0", "sample stop 1.0.0",
      ...(["start", "reload"].includes(mode) ? ["sample start 2.0.0 2.0.0", "sample stop 2.0.0"] : []), "sample start 1.0.0 1.0.0"]);
    break;
  }
  case "restore": {
    fixture = fixtureRelease(base, "2.0.0", { failStart: true, oauthTokenUrl: "https://example.test/v2" });
    await refresh();
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (String(from).startsWith(path.join(root, ".trash") + path.sep) && to === target) throw new Error("Backup rename failed.");
      return rename(from, to);
    };
    try {
      const error = JSON.parse(await install(409)).error;
      assert.match(error, /Backup rename failed/);
      assert.match(error, /Start rejected/);
    } finally {
      fs.rename = rename;
    }
    await answer(404);
    await call("GET", "/x/sample/info", 404);
    assert.equal(getOAuthProvider("sampleProvider"), undefined);
    assert.ok(!getExtensionRuntime().isEnabled("sample"));
    assert.deepEqual(hooks, ["sample start 1.0.0 1.0.0", "sample stop 1.0.0", "sample start 2.0.0 2.0.0", "sample stop 2.0.0"]);
    const backups = await fs.readdir(path.join(root, ".trash"));
    assert.equal(backups.length, 1);
    assert.deepEqual(await snapshot(path.join(root, ".trash", backups[0])), firstFiles);
    break;
  }
  case "nested-write": {
    await fs.writeFile(agentYaml, fixtureYaml);
    fixture = fixtureRelease(base, "2.0.0", { writeOnStart: true });
    await refresh();
    await install();
    assert.equal(await fs.readFile(agentYaml, "utf8"), fixtureYaml);
    assert.equal(await answer(), "2.0.0");
    await remove();
    await answer(404);
    break;
  }
  case "fork-race":
  case "write-race":
  case "watch-race": {
    const disk = { version: 3, agents: multiUser ? "agents/*" : [],
      extensionsPath: root, extensions: config.extensions, extensionCatalog: config.extensionCatalog };
    await fs.writeFile(getConfigPath(), JSON.stringify(disk));
    const watched = gate();
    const timer = mode === "watch-race" ? startGatewayHotReload(config, { intervalMs: 5, onReload: watched.resolve }) : undefined;
    try {
      fixture = fixtureRelease(base, "2.0.0");
      await refresh();
      const release = gate();
      const reached = gate();
      pauseBundle = release.promise;
      downloaded = reached.resolve;
      const pending = install();
      await reached.promise;
      await fs.writeFile(getConfigPath(), JSON.stringify({ ...disk, extensionCatalog: { ...disk.extensionCatalog, enabled: true } }));
      const changeTime = new Date(Date.now() + 2000);
      await fs.utimes(getConfigPath(), changeTime, changeTime);
      if (multiUser) {
        const assignment = await app.request("/api/admin/forks/scribe/teams", {
          method: "PUT", headers: { cookie: cookie!, "content-type": "application/json" },
          body: JSON.stringify({ mode: "list", teamIds: [] }),
        });
        assert.equal(assignment.status, 200);
        assert.equal((await assignment.json() as { fork: { public: boolean } }).fork.public, false);
        assert.equal(await fs.readFile(path.join(scribeDir, "agent.yaml"), "utf8"), scribeYaml);
      }
      const reload = timer ? watched.promise : reloadAfterExtensionWrite();
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(loadConfig().extensionCatalog?.enabled, config.extensionCatalog?.enabled);
      release.resolve();
      await pending;
      await reload;
      assert.equal(await answer(), "2.0.0");
      assert.deepEqual(configAtStart, [config.extensionCatalog?.enabled, config.extensionCatalog?.enabled]);
      assert.equal(loadConfig().extensionCatalog?.enabled, true);
      if (multiUser) {
        assert.ok(loadConfig().agents.some((agent) => agent.id === "scribe"));
        await stopCurrentExtensions();
      }
    } finally {
      clearInterval(timer);
    }
    break;
  }
  case "ownership": {
    for (const id of ["canvas", "slack"]) await install(409, id);
    catalogEntries = [{ ...fixture.entry, id: "future", minMage: "999.0.0" }, ...fixture.catalog.extensions];
    await refresh();
    const catalog = JSON.parse(await call("GET", collection, 200));
    const future = catalog.entries.find((entry: { id: string }) => entry.id === "future");
    assert.equal(future.minMage, "999.0.0");
    assert.equal(future.minYoplai, "999.0.0");
    assert.match(await install(409, "future"), /needs Mage/);
    for (const id of ["manual", "invalid", "linked"]) {
      const folder = path.join(root, id);
      if (id === "linked") await fs.symlink(target, folder, "dir");
      else {
        await fs.mkdir(folder);
        if (id === "invalid") await fs.writeFile(path.join(folder, ".install.json"), "{}");
      }
      catalogEntries.push({ ...fixture.entry, id });
      await refresh();
      assert.match(await install(409, id), /Managed by hand/);
      assert.match(await remove(409, id), /Managed by hand/);
    }
    const manual = path.join(root, "duplicate");
    await fs.mkdir(manual);
    await fs.copyFile(path.join(target, "index.js"), path.join(manual, "index.js"));
    await fs.copyFile(path.join(target, "package.json"), path.join(manual, "package.json"));
    const manualFiles = await snapshot(manual);
    assert.match(await install(409), /Another folder/);
    assert.match(await remove(409), /Another folder/);
    assert.deepEqual(await snapshot(manual), manualFiles);
    assert.deepEqual(await snapshot(target), firstFiles);
    assert.equal(await answer(), "1.0.0");
    assert.deepEqual(hooks, ["sample start 1.0.0 1.0.0"]);
    break;
  }
  case "recovery-routes":
  case "double-rename":
  case "rename": {
    if (mode === "double-rename") {
      fixture = fixtureRelease(base, "1.0.0", { id: "dependent", dependencies: ["sample"] });
      await refresh();
      await install(200, "dependent");
      await call("GET", "/api/dependent", 200);
    }
    const routeFailure = mode === "recovery-routes";
    const marker = path.join(root, "other", ".fail-routes");
    if (routeFailure) {
      fixture = fixtureRelease(base, "1.0.0", { id: "other", failRoutesOnMarker: true });
      await refresh();
      await install(200, "other");
      await call("GET", "/api/other", 200);
      await fs.writeFile(marker, "");
    }
    fixture = fixtureRelease(base, "2.0.0");
    await refresh();
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (String(from).startsWith(path.join(root, ".staging") + path.sep) && to === target) throw new Error("Staging rename failed.");
      if ((mode === "double-rename" || routeFailure) && String(from).startsWith(path.join(root, ".trash") + path.sep) && to === target) {
        throw new Error("Backup rename failed.");
      }
      return rename(from, to);
    };
    try {
      const error = JSON.parse(await install(409)).error;
      assert.match(error, /Staging rename failed/);
      if (mode !== "rename") assert.match(error, /Backup rename failed/);
    }
    finally { fs.rename = rename; }
    if (routeFailure) {
      await answer(404);
      await call("GET", "/api/other", 404);
      await call("GET", "/api/capabilities", 200);
      await fs.unlink(marker);
      await fs.writeFile(getConfigPath(), JSON.stringify({ ...config, agents: [] }));
      await reloadAfterExtensionWrite();
      await call("GET", "/api/other", 200);
      await answer(404);
      await stopCurrentExtensions();
      assert.equal(hooks.filter((entry) => entry === "sample stop 1.0.0").length, 1);
      break;
    }
    if (mode === "double-rename") {
      const backups = await fs.readdir(path.join(root, ".trash"));
      assert.equal(backups.length, 1);
      assert.deepEqual(await snapshot(path.join(root, ".trash", backups[0])), firstFiles);
      await answer(404);
      await call("GET", "/api/dependent", 404);
      assert.ok(!await getExtensionRuntime().getTool(config.agents[0], "sample_version", config));
      assert.equal(getOAuthProvider("sampleProvider"), undefined);
      assert.deepEqual(hooks.slice(-2), ["dependent stop 1.0.0", "sample stop 1.0.0"]);
      break;
    }
    assert.deepEqual(await snapshot(target), firstFiles);
    assert.equal(await answer(), "1.0.0");
    assert.deepEqual(hooks, ["sample start 1.0.0 1.0.0", "sample stop 1.0.0", "sample start 1.0.0 1.0.0"]);
    break;
  }
  case "bundles": {
    const next = fixtureRelease(base, "2.0.0");
    const { bundle, entry } = next;
    const archive = (files: Record<string, string>, types?: Record<string, string>) => packFixture({
      "index.js": "export default {};", "manifest.json": JSON.stringify({ id: "sample", version: "2.0.0" }), ...files,
    }, types);
    const cases: { bundle: Buffer; overrides: Partial<typeof entry>; error: RegExp }[] = [
      { bundle, overrides: { sha256: "0".repeat(64) }, error: /digest/ },
      { bundle, overrides: { size: bundle.length + 1 }, error: /size does not match/ },
      { bundle, overrides: { size: bundle.length - 1 }, error: /exceeds the size limit/ },
      ...[archive({ LICENSE: "" }, { LICENSE: "2" }), archive({ "/outside": "" }), archive({ "..": "" })]
        .map((bundle) => ({ bundle, error: /not allowed/, overrides: {} })),
      { bundle: archive({ "manifest.json": '{"id":"other","version":"2.0.0"}' }), error: /manifest ID/, overrides: {} },
      { bundle: archive({ "manifest.json": '{"id":"inactive","version":"2.0.0"}' }), overrides: { id: "inactive" }, error: /Invalid extension/ },
    ];
    for (const item of cases) {
      fixture = { ...next, bundle: item.bundle };
      const id = item.overrides.id ?? entry.id;
      catalogEntries = [{ ...entry, size: item.bundle.length, sha256: createHash("sha256").update(item.bundle).digest("hex"), ...item.overrides }];
      await refresh();
      assert.match(await install(409, id), item.error);
      assert.deepEqual(await snapshot(target), firstFiles);
      await assert.rejects(fs.stat(path.join(root, "inactive")), { code: "ENOENT" });
      assert.equal(await answer(), "1.0.0");
    }
    assert.deepEqual(hooks, ["sample start 1.0.0 1.0.0"]);
    break;
  }
  case "bundle-timeout": {
    const next = fixtureRelease(base, "2.0.0");
    const bundle = packFixture({
      "index.js": "setInterval(() => {}, 1_000); await new Promise(() => {});",
      "manifest.json": JSON.stringify({ id: "sample", version: "2.0.0" }),
    });
    fixture = { ...next, bundle, catalog: { ...next.catalog, extensions: [
      { ...next.entry, size: bundle.length, sha256: createHash("sha256").update(bundle).digest("hex") },
    ] } };
    await refresh();
    assert.deepEqual(JSON.parse(await install(409)), { error: "The extension check timed out." });
    assert.deepEqual(await fs.readdir(path.join(root, ".staging")), []);
    assert.deepEqual(await snapshot(target), firstFiles);
    assert.equal(await answer(), "1.0.0");
    fixture = next;
    await refresh();
    await install();
    assert.equal(await answer(), "2.0.0");
    break;
  }
  case "selection": {
    for (const id of ["mcp", "retained", "inactive", "dependent"]) {
      fixture = fixtureRelease(base, "1.0.0", { id, dependencies: id === "dependent" ? ["sample"] : [] });
      await refresh();
      await install(200, id);
    }
    assert.ok(hooks.includes("mcp start 1.0.0 1.0.0"));
    assert.ok(hooks.includes("retained start 1.0.0 1.0.0"));
    assert.ok(!hooks.some((entry) => entry.startsWith("inactive ")));
    assert.match(await remove(409), /dependent needs this extension/);
    assert.deepEqual(await snapshot(target), firstFiles);
    fixture = fixtureRelease(base, "2.0.0", { id: "mcp" });
    await refresh();
    await install(200, "mcp");
    const inner = getCurrentInnerApi();
    assert.ok(inner);
    const response = await inner.fetch(new Request(`${base}/mcp/servers`), { multiUserAuthContext: { user: { id: "requester" } } });
    assert.deepEqual(await response.json(), { version: "2.0.0", requester: "requester" });
    await stopCurrentExtensions();
    assert.equal(hooks.filter((entry) => entry === "mcp stop 2.0.0").length, 1);
    break;
  }
  case "owners": {
    setLoadedConfig({ ...config, extensions: { ...config.extensions, mail: { enabled: true }, drive: { enabled: true } } });
    for (const id of ["mail", "drive"]) {
      fixture = fixtureRelease(base, "1.0.0", { id, providerId: "google", oauthTokenUrl: "https://example.test/google" });
      await refresh();
      await install(200, id);
    }
    const provider = getOAuthProvider("google");
    assert.equal(provider?.tokenUrl, "https://example.test/google");
    const drive = path.join(root, "drive");
    const files = await snapshot(drive);
    const hooksBefore = hooks.slice();
    fixture = fixtureRelease(base, "2.0.0", { id: "drive", providerId: "google", oauthTokenUrl: "https://example.test/conflict" });
    await refresh();
    assert.match(await install(409, "drive"), /OAuth provider google conflicts/);
    assert.deepEqual(await snapshot(drive), files);
    assert.deepEqual(hooks.slice(hooksBefore.length), ["drive stop 1.0.0", "drive start 1.0.0 1.0.0"]);
    assert.deepEqual(getOAuthProvider("google"), provider);
    await remove(200, "mail");
    assert.deepEqual(getOAuthProvider("google"), provider);
    assert.ok(getExtensionRuntime().isEnabled("drive"));
    break;
  }
  default: throw new Error("Unknown test case.");
}
