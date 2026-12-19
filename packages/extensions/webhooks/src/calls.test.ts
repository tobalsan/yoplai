import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWebhookCallStore } from "./calls.js";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "webhook-calls-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

it("preserves the latest delivery across restart and ignores a stale settlement", () => {
  const store = createWebhookCallStore(dir, vi.fn());
  store.recordCall("pif", "build", { at: "2026-01-01T00:00:00.000Z", requestId: "old", outcome: "running" });
  store.recordCall("pif", "build", { at: "2026-01-01T00:01:00.000Z", requestId: "new", outcome: "running" });
  store.settleCall("pif", "build", "old", "done");
  expect(store.readCall("pif", "build")).toEqual({ at: "2026-01-01T00:01:00.000Z", outcome: "running" });

  const restarted = createWebhookCallStore(dir, vi.fn());
  expect(restarted.readCall("pif", "build")).toEqual({ at: "2026-01-01T00:01:00.000Z" });
  restarted.forgetCall("pif", "build");
  expect(createWebhookCallStore(dir, vi.fn()).readCall("pif", "build")).toBeUndefined();
});

it("treats a broken call file as empty and records subsequent deliveries", () => {
  fs.writeFileSync(path.join(dir, "webhook-calls.json"), "{");
  const warn = vi.fn();
  const store = createWebhookCallStore(dir, warn);
  expect(store.readCall("pif", "build")).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  store.recordCall("pif", "build", { at: "2026-01-01T00:00:00.000Z", outcome: "refused", reason: "too_large" });
  expect(createWebhookCallStore(dir, vi.fn()).readCall("pif", "build")).toEqual({
    at: "2026-01-01T00:00:00.000Z", outcome: "refused", reason: "too_large",
  });
});
