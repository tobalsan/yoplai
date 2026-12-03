import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type HomeLock = { release(): void };

/** SQLite holds the OS lock until this connection closes or the process dies. */
export function acquireHomeLock(home: string): HomeLock {
  fs.mkdirSync(home, { recursive: true });
  const info = path.join(home, "gateway-lock.json");
  const lock = new Database(path.join(home, "gateway-lock.sqlite"), { timeout: 0 });
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock.close();
    if (!(error instanceof Database.SqliteError) || !error.code.startsWith("SQLITE_BUSY")) throw error;
    let holder = "";
    try {
      const { pid } = JSON.parse(fs.readFileSync(info, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 0) holder = ` (pid ${pid})`;
    } catch { /* The holder may still be starting. */ }
    throw new Error(`Another gateway${holder} holds ${home}`);
  }
  try {
    fs.writeFileSync(info + ".tmp", JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { mode: 0o600 });
    fs.renameSync(info + ".tmp", info);
  } catch (error) {
    lock.close();
    throw error;
  }
  return { release: () => { if (lock.open) lock.close(); } };
}
