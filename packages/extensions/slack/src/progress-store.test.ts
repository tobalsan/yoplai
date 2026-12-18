import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SlackProgressStore } from "./progress-store.js";

describe("Slack progress store", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true })));
  });

  it("recovers an unfinished message and retains records whose update fails", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slack-progress-"));
    dirs.push(dir);
    const store = new SlackProgressStore(dir);
    await store.add({ owner: "bot", channel: "C1", ts: "1.0", updatedAt: Date.now() });
    await store.add({ owner: "bot", channel: "C2", ts: "2.0", updatedAt: Date.now() });
    const update = vi.fn().mockImplementation(async ({ ts }: { ts: string }) => {
      if (ts === "2.0") throw new Error("temporary");
    });

    await store.recover(["bot"], update);

    expect(update).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await fs.readFile(path.join(dir, "progress-messages.json"), "utf8"))).toEqual([
      expect.objectContaining({ ts: "2.0" }),
    ]);
    expect(await fs.readdir(dir)).toEqual(["progress-messages.json"]);
  });

  it.each([
    ["empty", "", "empty file"],
    ["corrupt", "private invalid JSON", "invalid JSON"],
    ["non-array", '{"private":"data"}', "expected a JSON array"],
  ])("treats a %s progress file as empty and warns without logging its contents", async (_kind, contents, reason) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slack-progress-"));
    dirs.push(dir);
    const file = path.join(dir, "progress-messages.json");
    await fs.writeFile(file, contents);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const update = vi.fn();

    await new SlackProgressStore(dir).recoverTimedOut(["bot"], 50, update);

    expect(update).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([[`[slack] Ignoring progress-messages.json: ${reason}`]]);
    expect(await fs.readFile(file, "utf8")).toBe(contents);
  });

  it("propagates read errors other than ENOENT", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slack-progress-"));
    dirs.push(dir);
    const error = Object.assign(new Error("read failed"), { code: "EACCES" });
    vi.spyOn(fs, "readFile").mockRejectedValueOnce(error);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(new SlackProgressStore(dir).recoverTimedOut(["bot"], 50, vi.fn())).rejects.toBe(error);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not write during idle recovery", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slack-progress-"));
    dirs.push(dir);
    const file = path.join(dir, "progress-messages.json");
    const contents = JSON.stringify([{ owner: "bot", channel: "C1", ts: "new", updatedAt: 99 }], null, 2);
    await fs.writeFile(file, contents);
    const update = vi.fn();

    await new SlackProgressStore(dir).recoverTimedOut(["bot"], 50, update, 100);

    expect(update).not.toHaveBeenCalled();
    expect(await fs.readFile(file, "utf8")).toBe(contents);
  });

  it("removes the temporary file when rename fails and preserves the previous file and error", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slack-progress-"));
    dirs.push(dir);
    const file = path.join(dir, "progress-messages.json");
    await fs.writeFile(file, "[]");
    const error = new Error("rename failed");
    vi.spyOn(fs, "rename").mockRejectedValueOnce(error);

    await expect(new SlackProgressStore(dir).add({
      owner: "bot", channel: "C1", ts: "1.0", updatedAt: 1,
    })).rejects.toBe(error);

    expect(await fs.readFile(file, "utf8")).toBe("[]");
    expect(await fs.readdir(dir)).toEqual(["progress-messages.json"]);
  });

  it("recovers only timed-out records", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slack-progress-"));
    dirs.push(dir);
    const store = new SlackProgressStore(dir);
    await store.add({ owner: "bot", channel: "C1", ts: "old", updatedAt: 1 });
    await store.add({ owner: "bot", channel: "C1", ts: "new", updatedAt: 99 });
    const update = vi.fn().mockResolvedValue(undefined);
    await store.recoverTimedOut(["bot"], 50, update, 100);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ ts: "old" }));
    expect(JSON.parse(await fs.readFile(path.join(dir, "progress-messages.json"), "utf8"))).toEqual([expect.objectContaining({ ts: "new" })]);
  });
});
