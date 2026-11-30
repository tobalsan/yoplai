import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_AGENT_DISCOVERY, getConfigPath, hasGlobMagic, loadConfig, resolvePathFromConfig } from "../config/index.js";
import { durableStorePath } from "../durable/store-path.js";
import { logError } from "../logging.js";
import { writeJsonAtomic } from "../util/atomic-write.js";
import { AgentManagementError, withAgentsLock } from "./files.js";

const activeYaml = "agent.yaml";
const trashedYaml = "agent.yaml.trashed";
const entryPattern = /^(.+)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
const id = z.string().min(1).refine((value) => value === path.basename(value) && value !== "." && value !== "..");
const manifestSchema = z.object({
  id,
  name: z.string(),
  originalWorkspace: z.string().refine(path.isAbsolute),
  discoveryRule: z.string().optional(),
  externalDurable: z.boolean(),
  sidebarUsers: z.array(z.string()),
  mainAgentUsers: z.array(z.string()),
  deletedAt: z.string().datetime(),
  deletedBy: z.string(),
});
type Manifest = z.infer<typeof manifestSchema>;
type Undo = () => Promise<void>;

const trashRoot = (home: string) => path.join(home, "trash", "agents");
const durableDir = (home: string, agentId: string) => path.dirname(durableStorePath(home, agentId));
const entryName = (agentId: string, deletedAt: string) => agentId + "-" + deletedAt.replace(/[:.]/g, "-");
const exists = (filename: string) => fs.lstat(filename).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

export function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function entries(home: string) {
  return fs.readdir(trashRoot(home), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

export async function trashedAgentIds(home: string): Promise<string[]> {
  return (await entries(home)).flatMap((entry) => {
    const match = entry.isDirectory() && entryPattern.exec(entry.name);
    return match ? [match[1]] : [];
  });
}

async function readManifest(home: string, entry: string): Promise<Manifest> {
  const directory = path.join(trashRoot(home), entry);
  const manifest = manifestSchema.parse(JSON.parse(await fs.readFile(path.join(directory, "manifest.json"), "utf8")));
  if (entry !== entryName(manifest.id, manifest.deletedAt)) throw new Error("The agent trash manifest does not match its entry.");
  return manifest;
}

export async function listAgentTrash(home: string) {
  const result = [];
  for (const dir of await entries(home)) {
    if (!dir.isDirectory() || !entryPattern.test(dir.name)) continue;
    if (!await exists(path.join(trashRoot(home), dir.name, "workspace", trashedYaml))) continue;
    result.push({ entry: dir.name, ...await readManifest(home, dir.name) });
  }
  return result.sort((left, right) => right.deletedAt.localeCompare(left.deletedAt));
}

async function digest(filename: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyCopy(source: string, destination: string): Promise<void> {
  const [original, copy] = await Promise.all([fs.lstat(source), fs.lstat(destination)]);
  if (original.isDirectory() && copy.isDirectory()) {
    const [names, copies] = await Promise.all([fs.readdir(source), fs.readdir(destination)]);
    if (names.sort().join("\0") === copies.sort().join("\0")) {
      for (const name of names) await verifyCopy(path.join(source, name), path.join(destination, name));
      return;
    }
  } else if (original.isFile() && copy.isFile() && original.size === copy.size) {
    const [sourceHash, copyHash] = await Promise.all([digest(source), digest(destination)]);
    if (sourceHash === copyHash) return;
  } else if (original.isSymbolicLink() && copy.isSymbolicLink()) {
    if (await fs.readlink(source) === await fs.readlink(destination)) return;
  }
  throw new Error("The copied agent data did not match the original.");
}

async function moveDirectory(source: string, destination: string) {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  if (await exists(destination)) throw new Error(`The destination is already in use: ${destination}`);
  try {
    await fs.rename(source, destination);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }

  const staging = await fs.mkdtemp(path.join(path.dirname(destination), ".yoplai-copy-"));
  const copy = path.join(staging, "workspace");
  const retired = path.join(path.dirname(source), `.yoplai-moved-${randomUUID()}`);
  try {
    await fs.cp(source, copy, {
      recursive: true, force: false, errorOnExist: true, preserveTimestamps: true, verbatimSymlinks: true,
    });
    await verifyCopy(source, copy);
    if (await exists(destination)) throw new Error(`The destination is already in use: ${destination}`);
    // Retire the original path atomically once the other file system has a verified copy.
    await fs.rename(source, retired);
    try {
      await fs.rename(copy, destination);
    } catch (error) {
      await fs.rename(retired, source);
      throw error;
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch((error) =>
      logError("Could not remove agent copy staging", error));
  }
  try {
    const yaml = path.join(retired, activeYaml);
    if (await exists(yaml)) await fs.rename(yaml, path.join(retired, trashedYaml));
    await fs.rm(retired, { recursive: true, force: true });
  } catch (error) {
    logError("Could not remove the verified copy's previous location", error);
  }
}

type DiscoveryConfig = { agents?: string | string[] };

async function readDiscoveryConfig(filename: string) {
  const [text, stat] = await Promise.all([fs.readFile(filename, "utf8"), fs.stat(filename)]);
  return { raw: JSON.parse(text) as DiscoveryConfig, mode: stat.mode & 0o777 };
}

async function setDiscoveryRule(filename: string, rule: string, add: boolean): Promise<Undo> {
  const { raw, mode } = await readDiscoveryConfig(filename);
  const rules = [raw.agents ?? DEFAULT_AGENT_DISCOVERY].flat();
  const present = rules.includes(rule);
  if (present === add) return async () => {};
  await writeJsonAtomic(filename, { ...raw, agents: add ? [...rules, rule] : rules.filter((value) => value !== rule) }, mode);
  return async () => {
    const current = await readDiscoveryConfig(filename);
    await writeJsonAtomic(filename, { ...current.raw, agents: raw.agents }, current.mode);
  };
}

async function transaction<T>(run: (undo: Undo[]) => Promise<T>): Promise<T> {
  const undo: Undo[] = [];
  try {
    return await run(undo);
  } catch (error) {
    for (const restore of undo.reverse()) {
      try { await restore(); } catch (rollback) {
        throw new AggregateError([error, rollback], "Agent trash recovery is incomplete.");
      }
    }
    throw error;
  }
}

export async function moveAgentToTrash(
  home: string,
  agent: Pick<Manifest, "id" | "name" | "originalWorkspace" | "sidebarUsers" | "mainAgentUsers" | "deletedBy">,
  reload: (onRollback: (restore: Undo) => void) => Promise<void>,
): Promise<string> {
  const workspace = agent.originalWorkspace;
  const realWorkspace = await fs.realpath(workspace);
  const realTrash = trashRoot(await fs.realpath(home));
  if ((await fs.lstat(workspace)).isSymbolicLink() || containsPath(realWorkspace, realTrash)) {
    throw new AgentManagementError("invalid_workspace", 409, "This workspace cannot be moved into agent trash.");
  }
  if (await exists(path.join(workspace, trashedYaml))) {
    throw new AgentManagementError("invalid_workspace", 409, "The workspace already contains agent.yaml.trashed.");
  }
  const configPath = getConfigPath();
  const configFile = await fs.realpath(configPath);
  const { raw } = await readDiscoveryConfig(configFile);
  const discoveryRule = [raw.agents ?? []].flat().find((rule) =>
    !hasGlobMagic(rule) && path.resolve(resolvePathFromConfig(rule, path.dirname(configPath))) === path.resolve(workspace));
  const data = durableDir(home, agent.id);
  const externalDurable = await exists(data) && !containsPath(realWorkspace, await fs.realpath(data));
  const deletedAt = new Date().toISOString();
  const manifest = { ...agent, discoveryRule, externalDurable, deletedAt };
  const entry = entryName(agent.id, deletedAt);
  const directory = path.join(trashRoot(home), entry);
  const trashedWorkspace = path.join(directory, "workspace");
  return transaction(async (undo) => {
    await fs.mkdir(trashRoot(home), { recursive: true, mode: 0o700 });
    await fs.mkdir(directory, { mode: 0o700 });
    undo.push(() => fs.rm(directory, { recursive: true, force: true }));
    await writeJsonAtomic(path.join(directory, "manifest.json"), manifest, 0o600);
    if (externalDurable) {
      const saved = path.join(directory, "data", "durable");
      await moveDirectory(data, saved);
      undo.push(() => moveDirectory(saved, data));
    }
    await moveDirectory(workspace, trashedWorkspace);
    undo.push(() => moveDirectory(trashedWorkspace, workspace));
    const yaml = path.join(trashedWorkspace, activeYaml);
    const hiddenYaml = path.join(trashedWorkspace, trashedYaml);
    await fs.rename(yaml, hiddenYaml);
    undo.push(() => fs.rename(hiddenYaml, yaml));
    if (discoveryRule) undo.push(await setDiscoveryRule(configFile, discoveryRule, false));
    await reload((restore) => { undo.push(restore); });
    return entry;
  });
}

export async function restoreTrashedAgent(home: string, entry: string): Promise<Manifest> {
  if (entry !== path.basename(entry) || !entryPattern.test(entry)) throw new Error("Choose an entry from yoplai agents trash.");
  return withAgentsLock(path.join(home, "agents"), async () => {
    const manifest = await readManifest(home, entry);
    const { id, originalWorkspace, discoveryRule, externalDurable } = manifest;
    const configPath = getConfigPath();
    const configFile = await fs.realpath(configPath);
    if (loadConfig(configPath).agents.some((agent) => agent.id === id)) throw new Error(`Agent ID "${id}" is already in use.`);
    if (await exists(originalWorkspace)) throw new Error(`The original workspace is already in use: ${originalWorkspace}`);
    const data = durableDir(home, id);
    if (externalDurable && await exists(data)) throw new Error(`The Durable store path is already in use: ${data}`);
    const directory = path.join(trashRoot(home), entry);
    const saved = path.join(directory, "workspace");
    return transaction(async (undo) => {
      await moveDirectory(saved, originalWorkspace);
      undo.push(() => moveDirectory(originalWorkspace, saved));
      if (externalDurable) {
        const savedData = path.join(directory, "data", "durable");
        await moveDirectory(savedData, data);
        undo.push(() => moveDirectory(data, savedData));
      }
      const active = path.join(originalWorkspace, activeYaml);
      const inactive = path.join(originalWorkspace, trashedYaml);
      await fs.rename(inactive, active);
      undo.push(() => fs.rename(active, inactive));
      if (discoveryRule) undo.push(await setDiscoveryRule(configFile, discoveryRule, true));
      if (!loadConfig(configPath).agents.some((agent) => agent.id === id)) throw new Error("Discovery rules do not include the restored workspace.");
      await fs.rm(directory, { recursive: true, force: true });
      return manifest;
    });
  });
}
