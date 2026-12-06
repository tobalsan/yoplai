import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readOpenCodeCliKey } from "./opencode-cli-key.js";

let home: string;
let dataDir: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-cli-key-"));
  dataDir = path.join(home, ".local/share/opencode");
  fs.mkdirSync(dataDir, { recursive: true });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const read = (env: Record<string, string> = {}) => readOpenCodeCliKey({ home, env });
type Row = { integration: string; active?: number; value: string };
function makeDb(rows: Row[], file = path.join(dataDir, "opencode.db"), wal = false) {
  const db = new Database(file);
  if (wal) db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE credential (integration_id TEXT, active INTEGER, value TEXT)");
  const insert = db.prepare("INSERT INTO credential VALUES (?, ?, ?)");
  for (const row of rows) insert.run(row.integration, row.active ?? 1, row.value);
  return db;
}
const api = (key: string, type = "api") => JSON.stringify({ type, key });

describe("OpenCode CLI login key", () => {
  it.each(["api", "key"])("reads a {type:%s} credential", (type) => {
    makeDb([{ integration: "opencode-go", value: api("sk-test-fixture", type) }]).close();
    expect(read()).toBe("sk-test-fixture");
  });

  it.each([
    ["no row", []],
    ["inactive row", [{ integration: "opencode-go", active: 0, value: api("sk-test-fixture") }]],
    ["other integration only", [{ integration: "opencode", value: api("sk-test-fixture") }]],
    ["two active rows", [
      { integration: "opencode-go", value: api("sk-test-a") },
      { integration: "opencode-go", value: api("sk-test-b") },
    ]],
    ["oauth", [{ integration: "opencode-go", value: JSON.stringify({ type: "oauth", access: "sk-test-fixture" }) }]],
    ["bad JSON", [{ integration: "opencode-go", value: "{nope" }]],
    ["bare string", [{ integration: "opencode-go", value: JSON.stringify("sk-test-fixture") }]],
    ["whitespace in key", [{ integration: "opencode-go", value: api("sk test") }]],
    ["env reference", [{ integration: "opencode-go", value: api("$SECRET") }]],
  ] as [string, Row[]][])("yields no key: %s", (_name, rows) => {
    makeDb(rows).close();
    expect(read()).toBeUndefined();
  });

  it("falls back to legacy auth.json when there is no database", () => {
    fs.writeFileSync(path.join(dataDir, "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key: "sk-test-legacy" } }));
    expect(read()).toBe("sk-test-legacy");
  });

  it("falls back to legacy auth.json when the database has no credential table", () => {
    new Database(path.join(dataDir, "opencode.db")).close();
    fs.writeFileSync(path.join(dataDir, "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key: "sk-test-legacy" } }));
    expect(read()).toBe("sk-test-legacy");
  });

  it("ignores the plain opencode integration in auth.json", () => {
    fs.writeFileSync(path.join(dataDir, "auth.json"), JSON.stringify({ opencode: { type: "api", key: "sk-test-legacy" } }));
    expect(read()).toBeUndefined();
  });

  it("honours XDG_DATA_HOME only when absolute", () => {
    const xdg = path.join(home, "xdg");
    fs.mkdirSync(path.join(xdg, "opencode"), { recursive: true });
    makeDb([{ integration: "opencode-go", value: api("sk-test-xdg") }], path.join(xdg, "opencode/opencode.db")).close();
    expect(read({ XDG_DATA_HOME: xdg })).toBe("sk-test-xdg");
    expect(read({ XDG_DATA_HOME: "relative/dir" })).toBeUndefined();
  });

  it("honours OPENCODE_DB as a name or an absolute path, and :memory: yields nothing", () => {
    makeDb([{ integration: "opencode-go", value: api("sk-test-named") }], path.join(dataDir, "custom.db")).close();
    expect(read({ OPENCODE_DB: "custom.db" })).toBe("sk-test-named");
    expect(read({ OPENCODE_DB: path.join(dataDir, "custom.db") })).toBe("sk-test-named");
    expect(read({ OPENCODE_DB: ":memory:" })).toBeUndefined();
  });

  it("yields no key when the data directory is missing", () => {
    fs.rmSync(dataDir, { recursive: true });
    expect(read()).toBeUndefined();
  });

  it("does not modify the database file, including a WAL fixture with an open writer", () => {
    const file = path.join(dataDir, "opencode.db");
    const writer = makeDb([{ integration: "opencode-go", value: api("sk-test-wal") }], file, true);
    const hash = () => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    const before = hash();
    expect(read()).toBe("sk-test-wal");
    expect(hash()).toBe(before);
    writer.close();
  });
});
