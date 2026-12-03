import { constants, createWriteStream } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type Database from "better-sqlite3";
import { z } from "zod";
import { durableStorePath } from "../durable/store-path.js";

const agentStore = z.object({ id: z.string(), store: z.string() });
const watermarks = z.array(z.object({
  agentId: z.string(),
  roomId: z.string(),
  threadId: z.string().optional(),
  delivered: z.number(),
}));
export const backupManifest = z.object({
  at: z.string().datetime(),
  gatewayVersion: z.string(),
  durableVersion: z.string(),
  agents: z.array(agentStore),
  attachments: z.array(z.string()),
  watermarks,
  roomSequences: z.array(z.object({ roomId: z.string(), lastSeq: z.number() })),
});

export type BackupManifest = z.infer<typeof backupManifest>;
export const roomDatabase = "rooms.sqlite";
const attachmentRoots = ["media", "conversation-files", "chat-projects"];

export function isAttachmentPath(relative: string) {
  return attachmentRoots.includes(relative) || /^sessions\/users\/(?!\.{1,2}\/)[^/\\]+\/chat-projects$/.test(relative);
}

/** Reject symlinks inside a home or backup, including intermediate directories. */
export async function fileState(root: string, relative: string) {
  const parts = relative.split("/");
  for (let index = 0; index < parts.length; index++) {
    const name = path.join(root, ...parts.slice(0, index + 1));
    const stat = await fs.lstat(name).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if (!stat) return;
    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) {
      throw new Error(`Invalid data path: ${relative}`);
    }
    if (index === parts.length - 1) return stat;
  }
}

async function version(filename: string | URL) {
  return z.object({ version: z.string().min(1) }).parse(JSON.parse(await fs.readFile(filename, "utf8"))).version;
}

export function durableVersion() {
  const filename = findPackageJSON("@earendil-works/pi-durable", import.meta.url);
  if (!filename) throw new Error("Cannot determine the installed Pi Durable version.");
  return version(filename);
}

export function missing(error: unknown) {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function pathsIn(root: string) {
  return fs.readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return [];
  });
}

export async function attachmentPaths(home: string) {
  const userRoot = "sessions/users";
  const users = (await fileState(home, userRoot))?.isDirectory() ? await pathsIn(path.join(home, userRoot)) : [];
  const candidates = [...attachmentRoots,
    ...users.filter((user) => user.isDirectory()).map(({ name }) => `sessions/users/${name}/chat-projects`)];
  const present = await Promise.all(candidates.map(async (relative) =>
    (await fileState(home, relative))?.isDirectory() ? relative : undefined));
  return present.filter((relative) => relative !== undefined);
}

export async function inventoryStores(home: string, includeSidecars = false): Promise<BackupManifest["agents"]> {
  if (!(await fileState(home, "agents"))?.isDirectory()) return [];
  const agents = await pathsIn(path.join(home, "agents"));
  const stores = await Promise.all(agents.filter((agent) => agent.isDirectory()).map(async ({ name: id }) => {
    const filename = durableStorePath(home, id);
    const store = path.relative(home, filename).split(path.sep).join("/");
    const suffixes = includeSidecars ? ["", "-wal", "-shm"] : [""];
    for (const suffix of suffixes) if ((await fileState(home, store + suffix))?.isFile()) return { id, store };
  }));
  return stores.filter((store) => store !== undefined).sort((a, b) => a.id.localeCompare(b.id));
}

export async function snapshotDatabase(db: Database.Database, destination: string, signal: AbortSignal) {
  signal.throwIfAborted();
  await db.backup(destination, { progress: () => { signal.throwIfAborted(); return 100; } });
  signal.throwIfAborted();
  await fs.chmod(destination, 0o600);
}

export async function snapshotAgents(home: string, root: string, signal: AbortSignal) {
  const { backup, DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const agents = await inventoryStores(home);
  for (const { store } of agents) {
    signal.throwIfAborted();
    const destination = path.join(root, store);
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path.join(home, store), { readOnly: true });
    try {
      await backup(db, destination, { progress: () => signal.throwIfAborted() });
      signal.throwIfAborted();
      await fs.chmod(destination, 0o600);
    } finally {
      db.close();
    }
  }
  return agents;
}

export async function copyAttachments(source: string, dest: string, relative: string, live = false) {
  await fs.mkdir(path.dirname(path.join(dest, relative)), { recursive: true, mode: 0o700 });
  await copyAttachment(path.join(await fs.realpath(source), relative), path.join(dest, relative), live);
}

async function copyAttachment(source: string, dest: string, live: boolean) {
  const unexpected = () => {
    if (!live) throw new Error(`Invalid file in backup attachment directory: ${source}`);
  };
  try {
    const stat = await fs.lstat(source);
    if (stat.isSymbolicLink() || await fs.realpath(source) !== source) return unexpected();
    if (stat.isDirectory()) {
      const entries = await fs.readdir(source);
      if (await fs.realpath(source) !== source) return unexpected();
      await fs.mkdir(dest, { mode: 0o700 });
      for (const name of entries) await copyAttachment(path.join(source, name), path.join(dest, name), live);
    } else if (stat.isFile()) {
      // Copy from the checked open descriptor. A file replaced by a link
      // between inspection and open must not be dereferenced.
      const file = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await file.stat();
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino ||
            await fs.realpath(source) !== source) return unexpected();
        await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(dest, { mode: 0o600, flags: "wx" }));
      } finally {
        await file.close();
      }
    } else {
      return unexpected();
    }
    await fs.chmod(dest, stat.mode & 0o7777);
  } catch (error) {
    // A vanished live file does not prevent its siblings from being copied.
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (!live || (code !== "ENOENT" && code !== "ELOOP" && code !== "ENOTDIR")) throw error;
  }
}

export async function backupHome(
  home: string,
  snapshot: (root: string) => Promise<Pick<BackupManifest, "agents" | "watermarks" | "roomSequences">>,
) {
  const at = new Date().toISOString();
  const base = path.join(home, "backups");
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const root = await fs.mkdtemp(path.join(base, at.replaceAll(":", "-") + "-"));
  const snapshotInfo = await snapshot(root);
  for (const relative of await attachmentPaths(home)) await copyAttachments(home, root, relative, true);
  const manifest: BackupManifest = {
    at,
    gatewayVersion: await version(new URL("../../package.json", import.meta.url)),
    durableVersion: await durableVersion(),
    ...snapshotInfo,
    attachments: await attachmentPaths(root),
  };
  const pending = path.join(root, "manifest.json.tmp");
  await fs.writeFile(pending, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(pending, path.join(root, "manifest.json"));
  return { folder: path.basename(root), manifest };
}
