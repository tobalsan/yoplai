import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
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

it("lists only owned credentials, ignoring a stale externalLogins setting and a Pi login", async () => {
  await piCredentials({ openai: { type: "api_key", key: "fake-openai" } });
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fake-owned" } }));
  const expected = "Authenticated providers:\n  - anthropic (api_key)\n";
  expect(await status()).toBe(expected);
  await configure({ externalLogins: ["pi"] });
  expect(await status()).toBe(expected);
}, 70_000);
