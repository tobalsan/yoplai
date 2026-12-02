import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const piExpired = "Your Pi login expired. Run `pi` in a terminal to sign in again.";
let root: string;
let home: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "repo-auth-status-"));
  home = path.join(root, "yoplai");
  await fs.mkdir(home);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function status() {
  const { stdout } = await exec(process.execPath, ["--conditions=development", "--import", "tsx", "apps/gateway/src/cli/index.ts", "auth", "status"], {
    cwd: repo,
    env: { PATH: process.env.PATH, HOME: root, YOPLAI_HOME: home, PI_OFFLINE: "1" },
    // tsx compiles the whole CLI from source on each spawn: seconds on a laptop,
    // but past 8 s on a loaded 2-vCPU CI runner (seen on main and PR #417).
    timeout: 30_000,
  });
  return stdout;
}

async function configure(settings: Record<string, unknown> = {}) {
  await fs.writeFile(path.join(home, "yoplai.json"), JSON.stringify({ version: 3, agents: [], ...settings }));
}

async function piCredentials(credentials: Record<string, unknown>) {
  const dir = path.join(root, ".pi", "agent");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify(credentials));
}

it("shows the default source and the Pi entry type without exposing keys", async () => {
  await configure({ externalLogins: ["pi"] });
  await piCredentials({ openai: { type: "api_key", key: "fake-openai" }, anthropic: { type: "api_key", key: "fake-anthropic" } });
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fake-owned" } }));

  const output = await status();
  expect(output).toContain("Authenticated providers:\n  - openai (api_key)");
  expect(output).toContain("openai (api_key) [usable] — default: Yoplai credential");
  expect(output).toContain("anthropic (api_key) [usable] — default: Pi CLI login");
  expect(output).not.toContain("fake-");
}, 40_000); // Allow the CLI subprocess's 30-second timeout to fire first.

it("calculates expiry using only entries the runtime can use for their provider", async () => {
  await configure({ externalLogins: ["pi"] });
  const exp = Math.floor(Date.now() / 1000) - 60;
  const payload = { exp, "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } };
  const entries = {
    "openai-codex": { type: "oauth", access: `fake.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`, accountId: "fixture-account" },
    "unknown-fixture-provider": { type: "api_key", key: "fake-unknown" },
    google: { type: "oauth", access: "fake-wrong-type" },
  };
  await piCredentials(entries);

  const expired = await status();
  expect(expired).toContain(`openai-codex (oauth) [unavailable] — default: neither. ${piExpired}`);
  expect(expired).not.toContain("unknown-fixture-provider");
  expect(expired).not.toContain("google (oauth)");

  await piCredentials({ ...entries, openai: { type: "api_key", key: "fake-openai" } });
  const mixed = await status();
  expect(mixed).toContain("openai-codex (oauth) [unavailable] — default: neither");
  expect(mixed).toContain("openai (api_key) [usable] — default: Pi CLI login");
  expect(mixed).not.toContain(piExpired);
}, 70_000);

it("does not report Pi Codex OAuth as usable when the configured catalog points elsewhere", async () => {
  await configure({ externalLogins: ["pi"] });
  const exp = Math.floor(Date.now() / 1000) + 60;
  const payload = { exp, "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } };
  await piCredentials({
    "openai-codex": { type: "oauth", access: `fake.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`, accountId: "fixture-account" },
  });
  expect(await status()).toContain("openai-codex (oauth) [usable] — default: Pi CLI login");

  await fs.writeFile(path.join(home, "models.json"), JSON.stringify({ providers: { "openai-codex": { baseUrl: "https://model.fixture.test" } } }));
  expect(await status()).not.toContain("openai-codex (oauth) [usable]");
}, 70_000);

it("reports a missing Pi file after opt-in and ignores Pi in multi-user mode", async () => {
  await configure({ externalLogins: ["pi"] });
  expect(await status()).toContain("Pi CLI login: not found");

  await piCredentials({ openai: { type: "api_key", key: "fake-openai" } });
  await configure({
    externalLogins: ["pi"],
    extensions: { multiUser: { enabled: true, sessionSecret: "fixture-session-secret", emailAndPassword: { enabled: true } } },
  });
  const ignored = await status();
  expect(ignored).toContain("externalLogins is ignored in multi-user mode.");
  expect(ignored).not.toContain("Pi CLI login");
}, 70_000);

it("keeps owned-only output without a gateway config or with the opt-in unset", async () => {
  await piCredentials({ openai: { type: "api_key", key: "fake-openai" } });
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fake-owned" } }));
  const expected = "Authenticated providers:\n  - anthropic (api_key)\n";
  expect(await status()).toBe(expected);
  await configure();
  expect(await status()).toBe(expected);
}, 70_000);
