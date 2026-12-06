import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";

const run = promisify(execFile);
const fixture = fileURLToPath(new URL("./release-catalog-runtime.fixture.mts", import.meta.url));

async function runFixture(mode: string | string[], timeout = 15_000) {
  const home = await fs.mkdtemp(path.join(process.cwd(), "node_modules/catalog-runtime-"));
  try {
    for (const step of [mode].flat()) {
      await run(process.execPath, ["--conditions=development", "--import", "tsx", fixture, step], {
        env: { ...process.env, YOPLAI_HOME: home }, timeout,
      });
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

// Node preserves ESM import query keys. The Vitest module loader does not.
it.each(["success", "prefix", "restart", "status-race", "start", "stop", "config", "reload", "restore", "write-race", "watch-race", "fork-race", "nested-write", "ownership", "rename", "double-rename", "recovery-routes", "bundles", "selection", "owners"])("reconciles catalog changes through the HTTP app: %s", (mode) => runFixture(mode), 20_000);

it("ends a stalled bundle check and permits the next install", () => runFixture("bundle-timeout", 50_000), 55_000);

it("publishes an unconfigured catalog runtime to the Device picker until removal", () => runFixture("runtime-default"), 20_000);

it("installs a CLI runtime from onboarding, hides it without uninstalling, and agrees with the catalog page", () => runFixture("onboarding-runtime"), 25_000);

it("reads bounded runtime status and lets only a superadmin save or clear the binary path", () => runFixture("runtime-settings", 24_000), 27_000);

it("rolls back runtime id conflicts without affecting the installed extension", () => runFixture("runtime-conflicts"), 20_000);

it("streams a web turn, writes one answer to history and resumes the native session after restart", () => runFixture(["runtime-chat", "runtime-restart"]), 32_000);

it("logs an invalid runtime agent at startup and refuses only that agent's turns", () => runFixture("runtime-invalid"), 20_000);

it.each(["runtime-update", "runtime-remove"])("keeps the active runtime for queue and Stop across %s", (mode) => runFixture(mode), 20_000);

it("shows branded extension errors through the chat callback, including deferred desktop turns", () => runFixture("runtime-failures"), 20_000);

it("reports a rejected delivery to a late handle and accepts the next turn", () => runFixture("runtime-queue-failure"), 20_000);
