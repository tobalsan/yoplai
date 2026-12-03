import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type Backend = "durable" | "legacy";

/**
 * Slack retries a failed delivery up to three times: nearly at once, after 1 minute and after 5 minutes
 * (docs.slack.dev/apis/events-api, checked 2026-12-03). The Slack extension's own dedupe keeps 10 minutes.
 * One hour covers both with margin.
 */
export const PIN_TTL_MS = 60 * 60_000;

/**
 * Remembers which backend took each producer event, so a retry that maps to the
 * other backend after a Durable mode flip is answered as a duplicate. The table lives
 * in the home directory, so a gateway restart keeps it.
 */
export class ProducerPins {
  private db?: Database.Database;
  private closed = false;

  constructor(
    private readonly dataDir: string,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = PIN_TTL_MS,
  ) {}

  private open() {
    if (this.closed) throw new Error("Producer pin store is closed");
    if (this.db) return this.db;
    fs.mkdirSync(this.dataDir, { recursive: true });
    const db = new Database(path.join(this.dataDir, "producer-pins.sqlite"));
    try {
      db.pragma("journal_mode = WAL");
      db.exec(`
        CREATE TABLE IF NOT EXISTS producer_pins (
          userId TEXT NOT NULL,
          agentId TEXT NOT NULL,
          producerId TEXT NOT NULL,
          backend TEXT NOT NULL,
          pinnedAt INTEGER NOT NULL,
          PRIMARY KEY (userId, agentId, producerId)
        );
        CREATE INDEX IF NOT EXISTS producer_pins_by_time ON producer_pins(pinnedAt);
      `);
    } catch (error) {
      db.close();
      throw error;
    }
    return this.db = db;
  }

  /** The backend that took this event inside the retry window, if any. */
  pinned(userId: string, agentId: string, producerId: string): Backend | undefined {
    const row = this.open().prepare(
      "SELECT backend FROM producer_pins WHERE userId = ? AND agentId = ? AND producerId = ? AND pinnedAt > ?",
    ).get(userId, agentId, producerId, this.now() - this.ttlMs) as { backend: Backend } | undefined;
    return row?.backend;
  }

  /** Records the backend that took the event. The first claim inside the window wins. */
  claim(userId: string, agentId: string, producerId: string, backend: Backend): { pinned: Backend } {
    const db = this.open();
    const now = this.now();
    return db.transaction(() => {
      db.prepare("DELETE FROM producer_pins WHERE pinnedAt <= ?").run(now - this.ttlMs);
      db.prepare("INSERT OR IGNORE INTO producer_pins (userId, agentId, producerId, backend, pinnedAt) VALUES (?, ?, ?, ?, ?)")
        .run(userId, agentId, producerId, backend, now);
      const row = db.prepare("SELECT backend FROM producer_pins WHERE userId = ? AND agentId = ? AND producerId = ?")
        .get(userId, agentId, producerId) as { backend: Backend };
      return { pinned: row.backend };
    })();
  }

  close() {
    this.closed = true;
    this.db?.close();
    this.db = undefined;
  }
}
