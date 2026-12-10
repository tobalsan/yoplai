import { afterEach, expect, it } from "vitest";
import { MAX_TIMER_MS, envLimit, orderedRange } from "./limits.js";

const NAME = "YOPLAI_TEST_LIMIT_MS";
const DEFAULT = 3000;
const MIN = "YOPLAI_TEST_RECONNECT_MIN_MS";
const MAX = "YOPLAI_TEST_RECONNECT_MAX_MS";

afterEach(() => {
  for (const name of [NAME, MIN, MAX]) delete process.env[name];
});

it.each([
  ["unset", undefined],
  ["blank", "   "],
  ["a fraction", "0.5"],
  ["more than a timer takes", "2147483648"],
  ["zero", "0"],
  ["a negative number", "-1"],
  ["not a number", "NaN"],
  ["text", "abc"],
])("falls back to the default for %s", (_case, raw) => {
  if (raw !== undefined) process.env[NAME] = raw;
  expect(envLimit(NAME, DEFAULT)).toBe(DEFAULT);
});

it.each([
  ["the longest timer delay", String(MAX_TIMER_MS)],
  ["an integer with surrounding space", " 250 "],
  ["one", "1"],
])("accepts %s", (_case, raw) => {
  process.env[NAME] = raw;
  expect(envLimit(NAME, DEFAULT)).toBe(Number(raw));
});

it("keeps an inverted range inside its bounds by raising the maximum to the minimum", () => {
  process.env[MIN] = "500";
  process.env[MAX] = "100";
  expect(orderedRange(envLimit(MIN, 1000), envLimit(MAX, 30_000))).toEqual({ minMs: 500, maxMs: 500 });
  process.env[MAX] = "0";
  // An unusable maximum takes its default, which is above the minimum again.
  expect(orderedRange(envLimit(MIN, 1000), envLimit(MAX, 30_000))).toEqual({ minMs: 500, maxMs: 30_000 });
  expect(orderedRange(20, 80)).toEqual({ minMs: 20, maxMs: 80 });
});
