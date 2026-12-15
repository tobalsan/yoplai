import { once } from "node:events";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { writeTestV3Config } from "../test-utils/v3-config.js";

// Public HTTP and raw config seam approved by Pom on ALG-991.
const settings = "/api/admin/subagents";
let home: string;
let file: string;
let origin: string;
let server: ReturnType<typeof import("./index.js").startServer>;

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-subagent-settings-"));
  vi.stubEnv("YOPLAI_HOME", home);
  file = await writeTestV3Config(home, { extensions: { subagents: { maxActiveRuns: 2 } } });
  vi.resetModules();
  const { getExtensionRuntime } = await import("../extensions/registry.js");
  const { subagentsExtension } = await import("@yoplai/extension-subagents");
  const runtime = getExtensionRuntime();
  runtime.load([subagentsExtension]);
  const { startServer } = await import("./index.js");
  server = startServer(0, "127.0.0.1", runtime);
  if (!server.listening) await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
  if (home) await fs.rm(home, { recursive: true, force: true });
});

function request(method: string, url: string, body?: unknown) {
  return fetch(origin + url, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

it("saves the built-in switch and drops the key when restored to its default", async () => {
  const read = () => request("GET", settings);
  const toggle = (enabled: boolean) => request("PUT", settings + "/builtin-models", { enabled });
  const first = await read();
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    available: true, builtinModels: true, profiles: [], builtin: expect.any(Array),
    clis: { codex: "unknown", claude: "unknown", pi: "unknown" },
  });
  expect((await toggle(false)).status).toBe(200);
  expect(JSON.parse(await fs.readFile(file, "utf8")).extensions.subagents).toEqual({ maxActiveRuns: 2, builtinModels: false });
  expect(await (await read()).json()).toMatchObject({ builtinModels: false });
  expect((await toggle(true)).status).toBe(200);
  expect(JSON.parse(await fs.readFile(file, "utf8")).extensions.subagents).toEqual({ maxActiveRuns: 2 });
});

it("adds, edits and removes profiles while keeping hand-written fields", async () => {
  const subagents = async () => JSON.parse(await fs.readFile(file, "utf8")).extensions.subagents;
  const legacy = {
    name: "legacy.name", cli: "codex", provider: "old-provider", model: "old-model",
    thinking: "low", reasoning: "medium", reasoningEffort: "high",
    type: "review", runMode: "sync", labelPrefix: "keep", customKey: { keep: true },
  };
  const raw = JSON.parse(await fs.readFile(file, "utf8"));
  raw.extensions.subagents.profiles = [legacy];
  await fs.writeFile(file, JSON.stringify(raw));

  const profiles = settings + "/profiles";
  const add = (profile: unknown) => request("POST", profiles, { profile });
  const pi = { name: "writer", runtime: "pi-sdk", provider: "anthropic", model: "claude-sonnet-4-6" };
  expect((await add(pi)).status).toBe(200);
  expect((await add({ name: "reviewer", cli: "claude" })).status).toBe(200);
  expect((await subagents()).profiles).toEqual([legacy, pi, { name: "reviewer", cli: "claude" }]);

  const edit = await request("PUT", profiles + "?name=legacy.name", { profile: {
    name: "legacy.name", runtime: "pi-sdk", provider: "openrouter", model: "deepseek/deepseek-v3.2",
  } });
  expect(edit.status).toBe(200);
  const updated = {
    name: "legacy.name", runtime: "pi-sdk", provider: "openrouter", model: "deepseek/deepseek-v3.2",
    type: "review", runMode: "sync", labelPrefix: "keep", customKey: { keep: true },
  };
  expect(await (await request("GET", settings)).json()).toMatchObject({ profiles: [updated, pi, { name: "reviewer", cli: "claude" }] });
  expect((await subagents()).profiles[0]).toEqual(updated);

  const switchBack = await request("PUT", profiles + "?name=legacy.name", { profile: { name: "legacy.name", cli: "pi", model: "test-model" } });
  expect(switchBack.status).toBe(200);
  expect((await subagents()).profiles[0]).toEqual({
    name: "legacy.name", cli: "pi", model: "test-model",
    type: "review", runMode: "sync", labelPrefix: "keep", customKey: { keep: true },
  });

  expect((await request("DELETE", profiles + "?name=writer")).status).toBe(200);
  expect((await request("DELETE", profiles + "?name=writer")).status).toBe(404);
  expect((await request("PUT", profiles + "?name=writer", { profile: pi })).status).toBe(404);
  expect((await subagents()).profiles.map(({ name }: { name: string }) => name)).toEqual(["legacy.name", "reviewer"]);
});

it("reports all invalid fields and preserves the exact file for rejected writes", async () => {
  const raw = JSON.parse(await fs.readFile(file, "utf8"));
  raw.extensions.subagents.profiles = [{ name: "existing", cli: "codex", thinking: "max" }];
  await fs.writeFile(file, JSON.stringify(raw, null, 2));
  const before = await fs.readFile(file, "utf8");
  const profiles = settings + "/profiles";
  for (const [profile, fields] of [
    [{ name: "", runtime: "pi-sdk" }, { name: "Give the profile a name.", model: "Pick a model." }],
    [{ name: "space name", runtime: "pi-sdk", provider: "", model: "" }, { name: "Use letters, digits, - and _ only.", model: "Pick a model." }],
    [{ name: "wrong-description", cli: "codex", description: 17 }, {}],
    [{ name: "space name", cli: "codex" }, { name: "Use letters, digits, - and _ only." }],
    [{ name: "existing", cli: "codex" }, { name: "A profile named existing already exists." }],
    [{ name: "new", cli: "codex", reasoningEffort: "max" }, { model: "Pick a model." }],
  ]) {
    const response = await request("POST", profiles, { profile });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_profile", fields });
    expect(await fs.readFile(file, "utf8")).toBe(before);
  }
  expect((await request("PUT", profiles + "?name=existing", { profile: {
    name: "existing", cli: "codex", description: "Updated", reasoningEffort: "max",
  } })).status).toBe(200);
  expect(JSON.parse(await fs.readFile(file, "utf8")).extensions.subagents.profiles)
    .toEqual([{ name: "existing", cli: "codex", description: "Updated", thinking: "max" }]);
});

it("offers gateway models and only installed, supported Device runtimes", async () => {
  const { getExtensionRuntime } = await import("../extensions/registry.js");
  const { runtimeFixture } = await import("../test-utils/durable-runtime.js");
  vi.stubEnv("ANTHROPIC_API_KEY", "fixture-key");
  const installed = ["codex", "pi-cli", "opencode", "antigravity", "grok"];
  const fixture = (id: string, detected: boolean) => runtimeFixture(async () => ({ text: "" }), {
    id, displayName: id, singleUserOnly: true,
    listModels: id === "pi-cli" ? undefined : async () => [{ id: "fixture-model" }],
    status: async () => ({ installed: detected, signedIn: false }),
  });
  const fixtures = [...installed.map((id) => fixture(id, true)), fixture("claude-code", false)];
  const runtime = getExtensionRuntime();
  const extensions = runtime.getLoadedExtensions();
  runtime.load([...extensions, ...fixtures.map((extension, index) => ({ ...extension, id: `fixture-${index}` }))]);
  try {
    const response = await request("GET", settings + "/models");
    expect(response.status).toBe(200);
    const { models } = await response.json() as { models: { provider: string; model: string; runtime?: string }[] };
    expect(models).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "anthropic" }),
      expect.objectContaining({ runtime: "pi-cli", model: "default" }),
    ]));
    expect(models.flatMap(({ runtime }) => runtime ? [runtime] : []).sort())
      .toEqual(["antigravity", "codex", "grok", "opencode", "pi-cli"]);
    expect(await (await request("GET", settings)).json()).toMatchObject({
      clis: {
        antigravity: "installed", codex: "installed", grok: "installed",
        opencode: "installed", pi: "installed", claude: "not-installed",
      },
    });
  } finally {
    runtime.load(extensions);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  }
});

it("keeps the original bytes and mode after a reload failure or a write from an untrusted origin", async () => {
  const valid = await fs.readFile(file, "utf8");
  const invalid = valid.replace(/"version"\s*:\s*3/, '"version": 99');
  expect(invalid).not.toBe(valid);
  await fs.chmod(file, 0o640);
  const url = settings + "/builtin-models";
  const refused = await fetch(origin + url, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: "https://untrusted.example" },
    body: JSON.stringify({ enabled: false }),
  });
  expect(refused.status).toBe(403);
  expect(await fs.readFile(file, "utf8")).toBe(valid);

  await fs.writeFile(file, invalid);
  try {
    expect((await request("PUT", url, { enabled: false })).status).toBe(500);
    expect(await fs.readFile(file, "utf8")).toBe(invalid);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o640);
  } finally {
    await fs.writeFile(file, valid);
  }
  expect((await request("PUT", url, { enabled: false })).status).toBe(200);
  expect((await fs.stat(file)).mode & 0o777).toBe(0o640);
});
