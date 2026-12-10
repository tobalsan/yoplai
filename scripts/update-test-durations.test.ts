import path from "node:path";
import { expect, it } from "vitest";
import { importReports, parseArgs } from "./update-test-durations.mjs";

const ciRoot = "/home/runner/work/yoplai/yoplai";
const table = { note: "kept", medianMs: 0, files: { "old.test.ts": 20 } };
const report = (file: string, status = "passed") => ({
  report: "ci.json",
  testResults: [{ name: file, status, startTime: 1_000, endTime: 2_500 }],
});

it("imports a report of this checkout with keys relative to the root", () => {
  const { updated, table: next } = importReports(table, [report(path.join(process.cwd(), "apps/gateway/a.test.ts"), "failed"),
    report(path.join(process.cwd(), "apps/gateway/b.test.ts"))]);
  expect(updated).toBe(1);
  expect(next.files).toEqual({ "apps/gateway/b.test.ts": 1500, "old.test.ts": 20 });
  expect(next).toMatchObject({ note: "kept", medianMs: 1500 });
});

it("imports a report from another checkout under its own root", () => {
  expect(importReports({ files: {}, medianMs: 0 }, [report(`${ciRoot}/apps/gateway/b.test.ts`)], ciRoot).table.files)
    .toEqual({ "apps/gateway/b.test.ts": 1500 });
  expect(parseArgs(["--root", ciRoot, "a.json", "b.json"])).toEqual({ root: ciRoot, reports: ["a.json", "b.json"] });
  expect(parseArgs(["a.json"])).toEqual({ root: process.cwd(), reports: ["a.json"] });
  expect(() => parseArgs(["--root"])).toThrow(/--root/);
});

it("normalizes Windows separators to the slash keys of the sequencer", () => {
  const { table: next } = importReports({ files: {}, medianMs: 0 }, [report(`${ciRoot}\\apps\\web\\b.test.ts`)], ciRoot);
  expect(Object.keys(next.files)).toEqual(["apps/web/b.test.ts"]);
});

it("rejects a report file outside the root before changing the table", () => {
  expect(() => importReports(table, [report(`${ciRoot}/apps/gateway/b.test.ts`)], "/Users/me/yoplai"))
    .toThrow(/\/home\/runner\/work\/yoplai\/yoplai\/apps\/gateway\/b\.test\.ts \(ci\.json\) lies outside the checkout root .* --root/);
  expect(() => importReports(table, [report("../outside/b.test.ts")], "/Users/me/yoplai")).toThrow(/lies outside/);
});
