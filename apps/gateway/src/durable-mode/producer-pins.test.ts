import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ProducerPins } from "./producer-pins.js";

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-pins-")); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const HOUR = 60 * 60_000;

it("keeps the first backend that took an event and tells a retry which one it was", () => {
  const pins = new ProducerPins(dir);
  expect(pins.pinned("alice", "pilot", "slack:T1:D1:Ev-1")).toBeUndefined();
  expect(pins.claim("alice", "pilot", "slack:T1:D1:Ev-1", "legacy")).toEqual({ pinned: "legacy" });
  expect(pins.claim("alice", "pilot", "slack:T1:D1:Ev-1", "durable")).toEqual({ pinned: "legacy" });
  expect(pins.pinned("alice", "pilot", "slack:T1:D1:Ev-1")).toBe("legacy");
  expect(pins.pinned("bob", "pilot", "slack:T1:D1:Ev-1")).toBeUndefined();
  expect(pins.pinned("alice", "other", "slack:T1:D1:Ev-1")).toBeUndefined();
  pins.close();
});

it("keeps a pin over a restart and forgets it after the retry window", () => {
  let now = 1_000_000;
  const first = new ProducerPins(dir, () => now);
  first.claim("alice", "pilot", "mm:chat:post-1", "durable");
  first.close();
  const restarted = new ProducerPins(dir, () => now);
  now += HOUR - 1;
  expect(restarted.pinned("alice", "pilot", "mm:chat:post-1")).toBe("durable");
  now += 2;
  expect(restarted.pinned("alice", "pilot", "mm:chat:post-1")).toBeUndefined();
  expect(restarted.claim("alice", "pilot", "mm:chat:post-1", "legacy")).toEqual({ pinned: "legacy" });
  restarted.close();
});
