import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export type SlackProgressRecord = {
  owner: string;
  channel: string;
  ts: string;
  updatedAt: number;
};

export class SlackProgressStore {
  private saving = Promise.resolve();
  constructor(private readonly dataDir: string) {}

  private get file() {
    return path.join(this.dataDir, "progress-messages.json");
  }

  private async read(): Promise<SlackProgressRecord[]> {
    let contents: string;
    try {
      contents = await fs.readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }

    let records: unknown;
    try {
      records = JSON.parse(contents);
    } catch {
      // Do not log the parse error; it can include file contents.
      const reason = contents.trim() ? "invalid JSON" : "empty file";
      console.warn(`[slack] Ignoring progress-messages.json: ${reason}`);
      return [];
    }
    if (Array.isArray(records)) return records;
    console.warn("[slack] Ignoring progress-messages.json: expected a JSON array");
    return [];
  }

  private async write(records: SlackProgressRecord[]) {
    await fs.mkdir(this.dataDir, { recursive: true });
    const file = this.file;
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(records));
      await fs.rename(temporary, file);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async add(record: SlackProgressRecord) {
    await this.enqueue(async () => {
      const records = await this.read();
      await this.write([...records, record]);
    });
  }

  async remove(ts: string) {
    await this.enqueue(async () => {
      await this.write((await this.read()).filter((record) => record.ts !== ts));
    });
  }

  async touch(ts: string, updatedAt: number) {
    await this.enqueue(async () => {
      await this.write(
        (await this.read()).map((record) =>
          record.ts === ts ? { ...record, updatedAt } : record
        )
      );
    });
  }

  private async enqueue(write: () => Promise<void>) {
    const next = this.saving.then(write);
    this.saving = next.catch(() => undefined);
    await next;
  }

  async recover(
    owners: Iterable<string>,
    update: (record: SlackProgressRecord) => Promise<void>
  ) {
    const ownerSet = new Set(owners);
    const records = (await this.read()).filter((record) => ownerSet.has(record.owner));
    for (const record of records) {
      try {
        await update(record);
      } catch {
        continue;
      }
      await this.remove(record.ts);
    }
  }

  async recoverTimedOut(
    owners: Iterable<string>,
    timeoutMs: number,
    update: (record: SlackProgressRecord) => Promise<void>,
    now = Date.now()
  ) {
    const ownerSet = new Set(owners);
    await this.enqueue(async () => {
      const records = await this.read();
      const retained: SlackProgressRecord[] = [];
      for (const record of records) {
        if (!ownerSet.has(record.owner) || now - record.updatedAt < timeoutMs) {
          retained.push(record);
          continue;
        }
        try {
          await update(record);
        } catch {
          retained.push(record);
        }
      }
      if (retained.length !== records.length) await this.write(retained);
    });
  }
}

let activeStore: SlackProgressStore | undefined;

export function setSlackProgressStore(store: SlackProgressStore | undefined) {
  activeStore = store;
}

export function getSlackProgressStore() {
  return activeStore;
}
