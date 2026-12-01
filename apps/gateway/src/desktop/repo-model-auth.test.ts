import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root: string;
let home: string;
const piPath = ".pi/agent/auth.json";
const multiUser = { enabled: true, sessionSecret: "fixture-session-secret", emailAndPassword: { enabled: true } };

function codexCredential(expiresIn: number) {
  const exp = Math.floor(Date.now() / 1000) + expiresIn;
  const payload = { exp, "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } };
  return {
    type: "oauth", access: `fake.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`,
    accountId: "fixture-account", expires: exp * 1000, refresh: "fake-unused-refresh",
  };
}

async function writeFixture(relativePath: string, value: unknown) {
  const file = path.join(root, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value));
  return file;
}

async function configure(settings: Record<string, unknown> = { externalLogins: ["pi"] }) {
  await writeFixture("yoplai/yoplai.json", { version: 3, agents: [], ...settings });
  const { reloadConfig } = await import("../config/index.js");
  return reloadConfig();
}

beforeEach(async () => {
  vi.resetModules();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "repo-model-auth-"));
  home = path.join(root, "yoplai");
  vi.stubEnv("HOME", root);
  vi.stubEnv("YOPLAI_HOME", home);
  vi.stubEnv("YOPLAI_DESKTOP", undefined);
  vi.stubEnv("OPENAI_API_KEY", undefined);
  vi.stubEnv("PI_OFFLINE", "1");
  await writeFixture("yoplai/auth.json", {});
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it("uses the Pi API key when the repo gateway opts in", async () => {
  await configure();
  const piFile = await writeFixture(piPath, { openai: { type: "api_key", key: "fake-pi-openai" } });
  const before = await fs.readFile(piFile, "utf8");
  const { createModelAuth } = await import("./model-auth.js");
  const { runtime, requireModelAuth } = await createModelAuth({ home });
  const model = runtime.getModel("openai", "gpt-4.1-mini")!;

  await requireModelAuth(model);
  expect(await runtime.getAuth(model)).toMatchObject({ auth: { apiKey: "fake-pi-openai" } });
  expect(await fs.readFile(piFile, "utf8")).toBe(before);
});

it("keeps the existing missing-credential errors with the opt-in unset", async () => {
  await configure({});
  await writeFixture(piPath, { openai: { type: "api_key", key: "fake-pi-openai" } });
  const { createModelAuth } = await import("./model-auth.js");
  const auto = await createModelAuth({ home });
  const apiKeyOnly = await createModelAuth({ home, primaryProvider: "openai", mode: "api_key" });
  const model = auto.runtime.getModel("openai", "gpt-4.1-mini")!;

  await expect(auto.requireModelAuth(model)).rejects.toThrow(/^No API key for provider: openai$/);
  await expect(apiKeyOnly.requireModelAuth(model)).rejects.toThrow("No API key for provider: openai. Set OPENAI_API_KEY env var.");
});

it.each([undefined, "api_key"] as const)("uses owned, Pi, and environment credentials in order in mode %s", async (mode) => {
  await configure();
  vi.stubEnv("OPENAI_API_KEY", "fake-env-openai");
  const piFile = await writeFixture(piPath, { openai: { type: "api_key", key: "fake-pi-openai" } });
  await writeFixture("yoplai/auth.json", { openai: { type: "api_key", key: "fake-owned-openai" } });
  const { createModelAuth } = await import("./model-auth.js");
  const keyUsed = async () => {
    const { runtime, requireModelAuth } = await createModelAuth({ home, primaryProvider: "openai", mode });
    const model = runtime.getModel("openai", "gpt-4.1-mini")!;
    await requireModelAuth(model);
    return (await runtime.getAuth(model))?.auth.apiKey;
  };

  expect(await keyUsed()).toBe("fake-owned-openai");
  await writeFixture("yoplai/auth.json", {});
  expect(await keyUsed()).toBe("fake-pi-openai");
  await fs.unlink(piFile);
  expect(await keyUsed()).toBe("fake-env-openai");
});

it("uses a pinned Pi OAuth login and returns the pinned-source error after expiry", async () => {
  await configure();
  const fresh = codexCredential(120);
  const piFile = await writeFixture(piPath, { "openai-codex": fresh });
  const { createModelAuth } = await import("./model-auth.js");
  const { runtime, requireModelAuth } = await createModelAuth({ home, primaryProvider: "openai-codex", primarySource: "pi" });
  const model = runtime.getModels("openai-codex")[0];

  await requireModelAuth(model);
  expect(await runtime.getAuth(model)).toMatchObject({ auth: { apiKey: fresh.access }, source: "pi" });
  const expired = { "openai-codex": codexCredential(-60) };
  await writeFixture(piPath, expired);
  await expect(requireModelAuth(model)).rejects.toThrow("Pi CLI login is not available. Sign in again or pick another source.");
  expect(await fs.readFile(piFile, "utf8")).toBe(JSON.stringify(expired));
});

it.each([
  [undefined, "Your Codex login expired. Open Codex once, or sign in here."],
  ["oauth", "Your Codex login expired. Open Codex once, or sign in here."],
  ["api_key", "No API key for provider: openai-codex. Set OPENAI_CODEX_API_KEY env var."],
] as const)("keeps the Codex expiry outcome for an unpinned agent in mode %s", async (mode, message) => {
  await configure();
  const expired = { "openai-codex": codexCredential(-60) };
  const piFile = await writeFixture(piPath, expired);
  const { createModelAuth } = await import("./model-auth.js");
  const { runtime, requireModelAuth } = await createModelAuth({ home, primaryProvider: "openai-codex", mode });

  await expect(requireModelAuth(runtime.getModels("openai-codex")[0])).rejects.toThrow(message);
  expect(await fs.readFile(piFile, "utf8")).toBe(JSON.stringify(expired));
});

it("uses configured environment auth after Codex expiry only in automatic mode", async () => {
  await configure();
  vi.stubEnv("FIXTURE_CODEX_API_KEY", "fake-env-codex");
  await writeFixture("yoplai/models.json", { providers: { "openai-codex": { apiKey: "$FIXTURE_CODEX_API_KEY" } } });
  await writeFixture(piPath, { "openai-codex": codexCredential(-60) });
  const { createModelAuth } = await import("./model-auth.js");
  const auto = await createModelAuth({ home });
  const oauthOnly = await createModelAuth({ home, primaryProvider: "openai-codex", mode: "oauth" });

  const model = auto.runtime.getModels("openai-codex")[0];
  await auto.requireModelAuth(model);
  expect(await auto.runtime.getAuth(model)).toMatchObject({ auth: { apiKey: "fake-env-codex" } });
  await expect(oauthOnly.requireModelAuth(model)).rejects.toThrow("Your Codex login expired. Open Codex once, or sign in here.");
});

it("rejects a Pi API key for an OAuth-only provider in API-key mode", async () => {
  await configure();
  await writeFixture(piPath, { "openai-codex": { type: "api_key", key: "fake-codex-key" } });
  await writeFixture("yoplai/auth.json", { "openai-codex": codexCredential(1800) });
  const { createModelAuth } = await import("./model-auth.js");
  const { runtime, requireModelAuth } = await createModelAuth({ home, primaryProvider: "openai-codex", mode: "api_key" });

  await expect(requireModelAuth(runtime.getModels("openai-codex")[0]))
    .rejects.toThrow("No API key for provider: openai-codex. Set OPENAI_CODEX_API_KEY env var.");
});

it("revokes Pi auth on config reload and while the running multi-user extension disagrees with config", async () => {
  await configure();
  await writeFixture(piPath, { openai: { type: "api_key", key: "fake-pi-openai" } });
  const { createModelAuth } = await import("./model-auth.js");
  const { runtime, requireModelAuth } = await createModelAuth({ home });
  const model = runtime.getModel("openai", "gpt-4.1-mini")!;
  await requireModelAuth(model);

  const multiUserConfig = await configure({ externalLogins: ["pi"], extensions: { multiUser } });
  expect(await runtime.getAuth(model)).toBeUndefined();
  await expect(requireModelAuth(model)).rejects.toThrow(/^No API key for provider: openai$/);

  const { loadExtensions } = await import("../extensions/registry.js");
  await loadExtensions(multiUserConfig);
  await configure();
  expect(await runtime.getAuth(model)).toBeUndefined();
  await expect(requireModelAuth(model)).rejects.toThrow(/^No API key for provider: openai$/);
});

it("ignores injected desktop sources and stale Claude consent", async () => {
  await configure();
  const codex = codexCredential(120);
  const consent = { codex: "enabled", opencode: "enabled", pi: "warning-accepted" };
  const consentPath = await writeFixture("yoplai/desktop-model-sources.json", consent);
  await writeFixture(".codex/auth.json", { tokens: { access_token: codex.access, account_id: codex.accountId } });
  await writeFixture(".local/share/opencode/auth.json", { openai: { type: "api_key", key: "fake-opencode-openai" } });
  await writeFixture(piPath, {
    anthropic: { type: "oauth", access: "sk-ant-oat-fake-fixture", expires: Date.now() + 60_000 },
    openai: { type: "oauth", access: "fake-unsupported-oauth", expires: 0 },
  });
  vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", undefined);
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
  const { createExternalSources } = await import("./external-sources.js");
  const { createModelAuth } = await import("./model-auth.js");
  const desktop = createExternalSources(home, { userHome: () => root });
  const { runtime, requireModelAuth } = await createModelAuth({ home, readExternal: desktop.resolve });

  for (const provider of ["openai-codex", "openai", "anthropic"]) {
    await expect(requireModelAuth(runtime.getModels(provider)[0])).rejects.toThrow(`No API key for provider: ${provider}`);
  }
  expect(await fs.readFile(consentPath, "utf8")).toBe(JSON.stringify(consent));
});
