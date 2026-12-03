import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { logWarn } from "../logging.js";

type Receipt = { state: "attempted" | "sent"; receipt: string | null };

/** Separate from every restorable store so a rewind preserves evidence of sends. */
export class ReceiptLedger {
  private db?: Database.Database;

  constructor(private readonly home: string) {}

  delivery(agentId: string, effectKey: string, text: string, requests: readonly string[]) {
    const hash = createHash("sha256").update(text).digest("hex");
    const identity = [agentId, effectKey, hash];
    const record = (state: Receipt["state"], receipt: string | null) => this.use(agentId, (db) => {
      db.transaction(() => {
        db.prepare(`
          INSERT INTO receipts(agentId, effectKey, textHash, state, receipt) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT DO UPDATE SET state = excluded.state, receipt = excluded.receipt WHERE excluded.state = 'sent'
        `).run(...identity, state, receipt);
        const alias = db.prepare(`
          INSERT INTO receipt_requests(agentId, requestKey, textHash, effectKey) VALUES (?, ?, ?, ?)
          ON CONFLICT DO NOTHING
        `);
        for (const request of requests) alias.run(agentId, request, hash, effectKey);
      })();
    });
    return {
      lookup: () => this.use(agentId, (db) => {
        const exact = db.prepare<string[], Receipt>(`
          SELECT state, receipt FROM receipts WHERE agentId = ? AND effectKey = ? AND textHash = ?
        `).get(...identity);
        if (exact) return exact;
        const byRequest = db.prepare<string[], Receipt>(`
          SELECT state, receipt FROM receipt_requests JOIN receipts USING (agentId, effectKey, textHash)
          WHERE agentId = ? AND requestKey = ? AND textHash = ?
        `);
        for (const request of requests) {
          const match = byRequest.get(agentId, request, hash);
          if (match) return match;
        }
      }),
      attempted: () => record("attempted", null),
      sent: (receipt: string) => record("sent", receipt),
    };
  }

  close() {
    this.db?.close();
  }

  private use<T>(agentId: string, action: (db: Database.Database) => T): T | undefined {
    try {
      return action(this.db ??= this.open());
    } catch (error) {
      logWarn("Durable delivery receipt ledger unavailable", { agentId, error: String(error) });
    }
  }

  private open() {
    const filename = path.join(this.home, "delivery-receipts.sqlite");
    const fd = fs.openSync(filename, "a", 0o600);
    fs.closeSync(fd);
    const db = new Database(filename);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS receipts (
          agentId TEXT NOT NULL, effectKey TEXT NOT NULL, textHash TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('attempted', 'sent')), receipt TEXT,
          PRIMARY KEY (agentId, effectKey, textHash)
        );
        CREATE TABLE IF NOT EXISTS receipt_requests (
          agentId TEXT NOT NULL, requestKey TEXT NOT NULL, textHash TEXT NOT NULL, effectKey TEXT NOT NULL,
          PRIMARY KEY (agentId, requestKey, textHash)
        );
      `);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
}
