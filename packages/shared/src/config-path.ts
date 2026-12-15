import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function expandPath(rawPath: string): string {
  if (rawPath.startsWith("~")) {
    return path.join(os.homedir(), rawPath.slice(1));
  }
  return path.resolve(rawPath);
}

export function sanitizePathSegment(segment: string): string {
  return segment.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
}

export function getAgentDataDir(homeDir: string, agentId: string): string {
  const root = homeDir === "~" || homeDir.startsWith("~/") ? expandPath(homeDir) : path.resolve(homeDir);
  return path.join(root, "agents", sanitizePathSegment(agentId), "data");
}

function trimValue(value: string | undefined): string | undefined {
  const next = value?.trim();
  return next ? next : undefined;
}

const warnings = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warnings.has(key)) return;
  warnings.add(key);
  console.warn(message);
}

/** Read a bare suffix or a full MAGE_ variable name, with the older name as a fallback. */
export function readEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const suffix = name.startsWith("MAGE_") ? name.slice("MAGE_".length) : name;
  const value = trimValue(env[`MAGE_${suffix}`]);
  if (value) return value;

  const legacyKey = `YOPLAI_${suffix}`;
  const legacyValue = trimValue(env[legacyKey]);
  if (legacyValue) {
    warnOnce(legacyKey, `[config] ${legacyKey} is deprecated; set MAGE_${suffix} instead.`);
  }
  return legacyValue;
}

/** Expose the same settings to children and extensions that still read YOPLAI_ names. */
export function withLegacyEnv<Value extends string | undefined>(env: Record<string, Value>): Record<string, Value> {
  const mirrored = { ...env };
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("MAGE_")) continue;
    const legacyKey = `YOPLAI_${key.slice("MAGE_".length)}`;
    // A blank value leaves readEnv's fallback active. An explicit undefined clears both names.
    if (value !== undefined && !value.trim() && trimValue(env[legacyKey])) continue;
    mirrored[legacyKey] = value;
  }
  return mirrored;
}

const HOME_PLACEHOLDER = /^\$(MAGE|YOPLAI)_HOME(?=\/|$)/;

export function expandHomePlaceholder(value: string, homeDir: string): string {
  const match = HOME_PLACEHOLDER.exec(value);
  if (!match) return value;
  if (match[1] === "YOPLAI") {
    warnOnce("$YOPLAI_HOME", "[config] $YOPLAI_HOME in config values is deprecated; rewrite it as $MAGE_HOME.");
  }
  return homeDir + value.slice(match[0].length);
}

export const CONFIG_NAMES = ["mage.json", "yoplai.json"] as const;

function isConfigFile(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

export function hasConfigFile(dir: string): boolean {
  return CONFIG_NAMES.some((name) => isConfigFile(path.join(dir, name)));
}

export function resolveDefaultHomeDir(userHome: string): string {
  // Check for a config so a stray empty directory cannot hide an existing install.
  const defaultHomeDir = path.join(userHome, ".mage");
  if (hasConfigFile(defaultHomeDir)) return defaultHomeDir;

  const legacyHomeDir = path.join(userHome, ".yoplai");
  if (hasConfigFile(legacyHomeDir)) {
    warnOnce(".yoplai", `[config] Using legacy ${legacyHomeDir}; migrate it to ${defaultHomeDir} or set MAGE_HOME.`);
    return legacyHomeDir;
  }
  return defaultHomeDir;
}

export function resolveHomeDir(): string {
  const homeDir = readEnv("HOME");
  if (homeDir) return expandPath(homeDir);

  const legacyConfigPath = trimValue(process.env.YOPLAI_CONFIG);
  if (legacyConfigPath) {
    warnOnce("YOPLAI_CONFIG", "[config] YOPLAI_CONFIG is deprecated; set MAGE_HOME to the containing directory instead.");
    return path.dirname(expandPath(legacyConfigPath));
  }
  return resolveDefaultHomeDir(os.homedir());
}

export function getDefaultConfigPath(): string {
  const homeDir = resolveHomeDir();
  const configPath = path.join(homeDir, CONFIG_NAMES[0]);
  if (isConfigFile(configPath)) return configPath;

  const legacyConfigPath = path.join(homeDir, CONFIG_NAMES[1]);
  if (isConfigFile(legacyConfigPath)) {
    warnOnce("yoplai.json", `[config] Using legacy ${legacyConfigPath}; rename it to ${configPath} to migrate.`);
    return legacyConfigPath;
  }
  return configPath;
}

/** Test-only: reset the once-per-process warning flags. */
export function resetConfigPathWarningsForTests(): void {
  warnings.clear();
}

export function resolveConfigPath(configPath?: string): string {
  const rawPath = trimValue(configPath) ?? getDefaultConfigPath();
  return expandPath(rawPath);
}
