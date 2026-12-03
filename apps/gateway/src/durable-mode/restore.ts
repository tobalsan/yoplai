import { constants, existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { logWarn } from "../logging.js";
import { acquireHomeLock } from "./home-lock.js";
import {
  attachmentPaths, backupManifest, copyAttachments, durableVersion, fileState, inventoryStores,
  isAttachmentPath, missing, roomDatabase, type BackupManifest,
} from "./backup.js";

const journalName = "restore-in-progress.json";
const reportName = "restore-report.json";
const reportStatus = z.object({ at: z.string().datetime(), outcome: z.enum(["ok", "failed"]) });
const storePath = /^agents\/(?!\.{1,2}\/)[^/\\]+\/durable\/agent\.sqlite(?:-wal|-shm)?$/;
const journalSchema = z.object({
  stage: z.string().regex(/^\.durable-restore-[A-Za-z0-9]+$/),
  suffix: z.string().regex(/^\.pre-restore-[\dTZ-]+-[A-Za-z0-9]+$/),
  targets: z.array(z.object({
    relative: z.string().refine((name) =>
      isAttachmentPath(name) || storePath.test(name) || [roomDatabase, roomDatabase + "-wal", roomDatabase + "-shm"].includes(name)),
    replace: z.boolean(),
  })),
});
type Journal = z.infer<typeof journalSchema>;

export async function readRestoreOutcome(home: string) {
  const raw = await fs.readFile(path.join(home, reportName), "utf8").catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
  if (raw !== undefined) return reportStatus.parse(JSON.parse(raw));
}

export function assertRestoreComplete(home: string) {
  if (existsSync(path.join(home, journalName))) {
    throw new Error("A Durable restore was interrupted. Run yoplai durable restore again before starting the gateway.");
  }
}

async function writeJson(home: string, name: string, data: unknown) {
  await fs.writeFile(path.join(home, name + ".tmp"), JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(path.join(home, name + ".tmp"), path.join(home, name));
}

async function cleanStage(stage: string) {
  await fs.rm(stage, { recursive: true, force: true }).catch((error: unknown) => {
    logWarn("Could not remove Durable restore staging directory", { error: String(error) });
  });
}

async function rollBack(home: string, journal: Journal) {
  const stage = path.join(home, journal.stage);
  for (const { relative, replace } of [...journal.targets].reverse()) {
    const target = path.join(home, relative);
    if (replace && !await fileState(stage, relative)) {
      await fs.rename(target, path.join(stage, relative));
    }
    if (await fileState(home, relative + journal.suffix)) {
      await fs.rename(target + journal.suffix, target);
    }
  }
  await fs.unlink(path.join(home, journalName));
  await cleanStage(stage);
}

async function loadManifest(root: string) {
  if (!(await fileState(root, "manifest.json"))?.isFile()) {
    throw new Error("Incomplete backup: manifest.json is missing.");
  }
  const manifest = backupManifest.parse(JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8")));
  const installed = await durableVersion();
  if (manifest.durableVersion !== installed) {
    throw new Error(`Backup Pi Durable version ${manifest.durableVersion} does not match installed version ${installed}.`);
  }
  const agents = new Set<string>();
  for (const { id, store } of manifest.agents) {
    if (agents.has(id) || !storePath.test(store) || store !== `agents/${id}/durable/agent.sqlite`) {
      throw new Error("Invalid agent store in backup manifest.");
    }
    agents.add(id);
  }
  if (new Set(manifest.attachments).size !== manifest.attachments.length || !manifest.attachments.every(isAttachmentPath)) {
    throw new Error("Invalid attachment paths in backup manifest.");
  }
  return manifest;
}

async function stageDatabase(root: string, stage: string, relative: string) {
  if (!(await fileState(root, relative))?.isFile()) throw new Error(`Missing backup database: ${relative}`);
  const destination = path.join(stage, relative);
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await fs.copyFile(path.join(root, relative), destination, constants.COPYFILE_EXCL);
  const db = new Database(destination, { readonly: true, fileMustExist: true });
  try {
    if (db.pragma("quick_check", { simple: true }) !== "ok") throw new Error(`Invalid backup database: ${relative}`);
  } finally {
    db.close();
  }
}

type RestoreReport = { at: string; backupAt: string; outcome: "ok"; agents: string[]; watermarks: BackupManifest["watermarks"] };

async function installBackup(home: string, root: string, manifest: BackupManifest, report: RestoreReport) {
  const stage = await fs.mkdtemp(path.join(home, ".durable-restore-"));
  let swapping = false;
  try {
    const databases = [...manifest.agents.map(({ store }) => store), roomDatabase];
    for (const relative of databases) await stageDatabase(root, stage, relative);
    for (const relative of manifest.attachments) {
      if (!(await fileState(root, relative))?.isDirectory()) throw new Error(`Missing backup attachment directory: ${relative}`);
      await copyAttachments(root, stage, relative);
    }
    const replacements = new Set([...databases, ...manifest.attachments]);
    const currentStores = (await inventoryStores(home, true)).map(({ store }) => store);
    const targets = new Set([
      ...[...new Set([...databases, ...currentStores])].flatMap((name) => [name, name + "-wal", name + "-shm"]),
      ...await attachmentPaths(home), ...manifest.attachments,
    ]);
    const journal: Journal = {
      stage: path.basename(stage),
      suffix: `.pre-restore-${report.at.replace(/[:.]/g, "-")}-${path.basename(stage).split("-").at(-1)}`,
      targets: [...targets].map((relative) => ({ relative, replace: replacements.has(relative) })),
    };
    for (const { relative, replace } of journal.targets) {
      await fileState(home, relative);
      if (await fileState(home, relative + journal.suffix)) throw new Error("Pre-restore file already exists.");
      if (replace) await fs.mkdir(path.dirname(path.join(home, relative)), { recursive: true, mode: 0o700 });
    }
    await writeJson(home, journalName, journal);
    swapping = true;
    try {
      for (const { relative, replace } of journal.targets) {
        const target = path.join(home, relative);
        if (await fileState(home, relative)) await fs.rename(target, target + journal.suffix);
        if (replace) await fs.rename(path.join(stage, relative), target);
      }
      await writeJson(home, reportName, report);
      await fs.unlink(path.join(home, journalName));
    } catch (error) {
      await rollBack(home, journal);
      throw error;
    }
    swapping = false;
  } finally {
    if (!swapping) await cleanStage(stage);
  }
}

export async function restoreHome(home: string, backup: string) {
  const lock = acquireHomeLock(home);
  const at = new Date().toISOString();
  let manifest: BackupManifest | undefined;
  try {
    const journal = await fs.readFile(path.join(home, journalName), "utf8").catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if (journal !== undefined) await rollBack(home, journalSchema.parse(JSON.parse(journal)));
    const root = path.resolve(backup);
    manifest = await loadManifest(root);
    const report: RestoreReport = { at, outcome: "ok", backupAt: manifest.at, agents: manifest.agents.map(({ id }) => id), watermarks: manifest.watermarks };
    await installBackup(home, root, manifest, report);
    return report;
  } catch (error) {
    await writeJson(home, reportName, {
      at, outcome: "failed", agents: manifest?.agents.map(({ id }) => id) ?? [], watermarks: manifest?.watermarks ?? [],
    });
    throw error;
  } finally {
    lock.release();
  }
}
