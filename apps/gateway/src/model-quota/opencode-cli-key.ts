/*
 * Ported from CodexBar (OpenCodeGoLocalUsageReader.swift, loadCLICredential),
 * MIT License, Copyright (c) Peter Steinberger.
 *
 * Quota-only, read-only lookup of the OpenCode CLI's saved `opencode-go` key
 * (Thinh-approved waiver, ALG-934). The key is returned to the caller in memory
 * and never stored, cached, logged or written. Any error yields no key.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { isLiteralKey } from "../desktop/literal-key.js";

type Env = Record<string, string | undefined>;

function dataDir(home: string, env: Env): string {
  const xdg = env.XDG_DATA_HOME;
  return xdg && path.isAbsolute(xdg)
    ? path.join(xdg, "opencode")
    : path.join(home, ".local/share/opencode");
}

function keyFrom(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const { type, key } = value as { type?: unknown; key?: unknown };
  if (type !== "api" && type !== "key") return undefined;
  return isLiteralKey(key) ? key : undefined;
}

/** Returns the key, `null` when the database has no `credential` table. */
function fromDatabase(file: string): string | undefined | null {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 100 });
  try {
    const rows = db
      .prepare("SELECT value FROM credential WHERE integration_id = 'opencode-go' AND active = 1 LIMIT 2")
      .all() as { value: unknown }[];
    if (rows.length !== 1 || typeof rows[0].value !== "string") return undefined;
    return keyFrom(JSON.parse(rows[0].value));
  } catch (error) {
    if (error instanceof Error && /no such table/i.test(error.message)) return null;
    return undefined;
  } finally {
    db.close();
  }
}

export function readOpenCodeCliKey(
  options: { home?: string; env?: Env } = {}
): string | undefined {
  try {
    const env = options.env ?? process.env;
    const dir = dataDir(options.home ?? os.homedir(), env);
    const dbName = env.OPENCODE_DB;
    if (dbName === ":memory:") return undefined;
    const dbFile = dbName
      ? path.isAbsolute(dbName) ? dbName : path.join(dir, dbName)
      : path.join(dir, "opencode.db");
    if (fs.existsSync(dbFile)) {
      const key = fromDatabase(dbFile);
      if (key !== null) return key;
    }
    const legacy = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"));
    return keyFrom(legacy?.["opencode-go"]);
  } catch {
    return undefined;
  }
}
