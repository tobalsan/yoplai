import { spawnSync } from "node:child_process";
import { CONFIG_NAMES, hasConfigFile, readEnv, withLegacyEnv } from "@mage/shared/config-path";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";

/** The only variables that pass from the app environment to the gateway. LC_* passes too. */
const PASSED_NAMES = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TZ"];

export interface PackagedEnvInput {
  parentEnv: NodeJS.ProcessEnv;
  shellPath: string;
  home: string;
  ports: { gatewayPort: number; uiPort: number; appsPort: number };
  resourcesPath: string;
  loopbackHost: string;
}

/**
 * The gateway environment: an allowlist of the parent values and the PATH from the probe, then the values of the
 * launcher. NODE_OPTIONS, dev flags, and credentials do not pass. Credentials go in $MAGE_HOME/.env.
 */
export function buildPackagedEnv(input: PackagedEnvInput): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(input.parentEnv)) {
    if (value === undefined) continue;
    if (PASSED_NAMES.includes(name) || name.startsWith("LC_")) env[name] = value;
  }
  env.PATH = input.shellPath;
  return withLegacyEnv({
    ...env,
    MAGE_HOME: input.home,
    MAGE_DESKTOP: "1",
    MAGE_GATEWAY_PORT: String(input.ports.gatewayPort),
    MAGE_UI_PORT: String(input.ports.uiPort),
    MAGE_APPS_PORT: String(input.ports.appsPort),
    MAGE_GATEWAY_HOST: input.loopbackHost,
    MAGE_UI_HOST: input.loopbackHost,
    MAGE_SKIP_WEB: "1",
    MAGE_WEB_DIST: path.join(input.resourcesPath, "web"),
    MAGE_TEMPLATES_DIR: path.join(input.resourcesPath, "templates"),
    ELECTRON_RUN_AS_NODE: "1",
  });
}

/** A leading `~` means the user home, as for MAGE_HOME in `packages/shared/src/config-path.ts`. */
export function expandHomePath(rawPath: string, userHome = os.homedir()): string {
  return rawPath.startsWith("~") ? path.join(userHome, rawPath.slice(1)) : path.resolve(rawPath);
}

/** Use the explicit home if set, otherwise use the app support folder. */
export function resolveHome(parentEnv: NodeJS.ProcessEnv, appSupportDir: string): string {
  const override = readEnv("HOME", parentEnv);
  return override ? expandHomePath(override) : path.join(appSupportDir, "Mage", "home");
}

/**
 * The first-run config finds agents in the home and uses the loopback address.
 * OAuth tokens need an encryption key, and an app user cannot set one, so the seed makes one in `.env`.
 */
export const SEED_CONFIG = {
  version: 3,
  agents: "$MAGE_HOME/agents/*",
  gateway: { bind: "loopback" },
  ui: { bind: "loopback" },
  oauth: { encryptionKey: "$env:OAUTH_ENCRYPTION_KEY" },
} as const;

function assertYoplaiStopped(): void {
  // The old Electron binary also launched its gateway as a Node child with this process name.
  const result = spawnSync("/usr/bin/pgrep", ["-x", "Yoplai"], { stdio: "ignore" });
  if (result.status === 1) return;
  if (result.status === 0) throw new Error("Yoplai is still running. Quit it and restart Mage.");
  throw new Error(result.error?.message ?? "Could not check whether Yoplai is running.");
}

export function preparePackagedHome(
  parentEnv: NodeJS.ProcessEnv,
  appSupportDir: string,
  ensureStopped = assertYoplaiStopped,
): string {
  const home = resolveHome(parentEnv, appSupportDir);
  if (!readEnv("HOME", parentEnv) && !hasConfigFile(home)) {
    const legacyHome = path.join(appSupportDir, "Yoplai", "home");
    if (hasConfigFile(legacyHome)) {
      try {
        ensureStopped();
        if (fs.existsSync(home)) {
          if (fs.readdirSync(home).length > 0) throw new Error("The Mage home is not empty.");
          fs.rmdirSync(home);
        }
        fs.mkdirSync(path.dirname(home), { recursive: true });
        fs.renameSync(legacyHome, home);
        try {
          // Existing trash manifests and chats can contain absolute paths under the old home.
          fs.symlinkSync(home, legacyHome, "dir");
        } catch (error) {
          fs.renameSync(home, legacyHome);
          throw error;
        }
      } catch (error) {
        throw new Error(`Could not move ${legacyHome} to ${home}. ${String(error)}`, { cause: error });
      }
      console.log(`[desktop] Moved ${legacyHome} to ${home}`);
    }
  }
  seedHome(home);
  return home;
}

function migrateAgentDiscovery(file: string): void {
  const configPath = fs.realpathSync(file);
  const raw = fs.readFileSync(configPath, "utf8");
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error("Correct the JSON in the desktop config. Select Restart.");
  }
  if (!Array.isArray(config?.agents) || config.agents.length !== 0) return;
  config.agents = SEED_CONFIG.agents;
  const temp = `${configPath}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = fs.openSync(temp, "wx", fs.statSync(configPath).mode & 0o777);
  try {
    try {
      fs.writeFileSync(fd, `${JSON.stringify(config, null, 2)}\n`);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, configPath);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Seed the file unless it already defines a key or the caller uses a shell key. */
export function seedOAuthKeyFile(home: string, shellKey?: string): Record<string, string | undefined> {
  const envPath = path.join(home, ".env");
  let original: Buffer | undefined;
  try {
    original = fs.readFileSync(envPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const values = original ? parseEnv(original.toString("utf8")) : {};
  if (shellKey === undefined && !Object.hasOwn(values, "OAUTH_ENCRYPTION_KEY")) {
    const key = randomBytes(32).toString("base64url");
    const separator = original?.length && original.at(-1) !== 10 ? "\n" : "";
    fs.appendFileSync(envPath, `${separator}OAUTH_ENCRYPTION_KEY=${key}\n`, { mode: 0o600 });
    values.OAUTH_ENCRYPTION_KEY = key;
  }
  return values;
}

/** Prepare the desktop config. Return true only for a new seed. */
export function seedHome(home: string): boolean {
  fs.mkdirSync(home, { recursive: true });
  const config = CONFIG_NAMES.map((name) => path.join(home, name))
    .find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (config) {
    migrateAgentDiscovery(config);
    return false;
  }
  seedOAuthKeyFile(home);
  fs.writeFileSync(path.join(home, "mage.json"), `${JSON.stringify(SEED_CONFIG, null, 2)}\n`, { flag: "wx" });
  return true;
}
