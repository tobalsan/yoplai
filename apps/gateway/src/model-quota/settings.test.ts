import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ dir: "", reloads: 0, failReload: false }));
vi.mock("../config/index.js", () => ({
  get CONFIG_DIR() { return state.dir; },
  getConfigPath: () => path.join(state.dir, "yoplai.json"),
}));
vi.mock("../agent-management/files.js", () => ({ withAgentsLock: (_dir: string, fn: () => unknown) => fn() }));
vi.mock("../extensions/reload.js", () => ({
  reloadAfterExtensionWrite: async (_verify: unknown, write: () => Promise<(() => Promise<void>) | undefined>) => {
    const rollback = await write();
    state.reloads++;
    if (state.failReload) {
      await rollback?.();
      throw new Error("reload failed");
    }
  },
}));

const { writeModelQuotaSettings } = await import("./settings.js");

describe("writeModelQuotaSettings", () => {
  const file = () => path.join(state.dir, "yoplai.json");
  const read = () => JSON.parse(fs.readFileSync(file(), "utf8"));
  const on = { enabled: true, display: "used" };

  beforeEach(() => {
    state.dir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-settings-"));
    state.reloads = 0;
    state.failReload = false;
  });
  afterEach(() => fs.rmSync(state.dir, { recursive: true, force: true }));

  it("writes enabled false, then drops the key when turned back on", async () => {
    fs.writeFileSync(file(), JSON.stringify({ agents: ["agents/*"] }), { mode: 0o600 });
    expect(await writeModelQuotaSettings({ enabled: false })).toEqual({ before: on, after: { enabled: false, display: "used" } });
    expect(read()).toEqual({ agents: ["agents/*"], modelQuota: { enabled: false } });
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    expect(await writeModelQuotaSettings({ enabled: true })).toEqual({ before: { enabled: false, display: "used" }, after: on });
    expect(read()).toEqual({ agents: ["agents/*"] });
    expect(state.reloads).toBe(2);
  });

  it("writes display left next to enabled, then drops it when set back to used", async () => {
    fs.writeFileSync(file(), JSON.stringify({ modelQuota: { enabled: false } }));
    expect(await writeModelQuotaSettings({ display: "left" })).toEqual({ before: { enabled: false, display: "used" }, after: { enabled: false, display: "left" } });
    expect(read()).toEqual({ modelQuota: { enabled: false, display: "left" } });
    await writeModelQuotaSettings({ enabled: true });
    expect(read()).toEqual({ modelQuota: { display: "left" } });
    expect(await writeModelQuotaSettings({ display: "used" })).toEqual({ before: { enabled: true, display: "left" }, after: on });
    expect(read()).toEqual({});
  });

  it("leaves the file alone when the value already matches", async () => {
    const text = JSON.stringify({ modelQuota: { enabled: true } });
    fs.writeFileSync(file(), text);
    expect(await writeModelQuotaSettings({ enabled: true, display: "used" })).toEqual({ before: on, after: on });
    expect(fs.readFileSync(file(), "utf8")).toBe(text);
  });

  it("restores the original file when the reload fails", async () => {
    const text = JSON.stringify({ agents: ["agents/*"] }, null, 2);
    fs.writeFileSync(file(), text);
    state.failReload = true;
    await expect(writeModelQuotaSettings({ enabled: false })).rejects.toThrow("reload failed");
    expect(fs.readFileSync(file(), "utf8")).toBe(text);
  });
});
