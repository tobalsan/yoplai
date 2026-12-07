import { expect, it } from "vitest";
import { packTeamOutcomes } from "./team-outcomes.js";

const row = (name: string, at: number, text = "ok") => ({ sourceName: name, text, at });
const bytes = (rows: unknown[]) => Buffer.byteLength(JSON.stringify({ recentTeamOutcomes: rows }));

it("orders oldest first and reports the newest included time", () => {
  expect(packTeamOutcomes([row("B", 20), row("A", 10)], 10_000)).toEqual({ outcomes: [row("A", 10), row("B", 20)], through: 20 });
});

it("returns nothing for no rows", () => {
  expect(packTeamOutcomes([], 10_000)).toBeUndefined();
});

it("clips names to 60 and text to 200 characters", () => {
  const packed = packTeamOutcomes([row("n".repeat(90), 1, "t".repeat(300))], 10_000)!;
  expect(packed.outcomes[0]!.sourceName).toBe("n".repeat(60));
  expect(packed.outcomes[0]!.text).toBe("t".repeat(200));
});

it("keeps the framed field within the cap and drains the rest later", () => {
  const rows = [row("A", 1), row("B", 2), row("C", 3)];
  const cap = bytes(rows.slice(0, 2));
  const packed = packTeamOutcomes(rows, cap)!;
  expect(packed.outcomes.map(({ sourceName }) => sourceName)).toEqual(["A", "B"]);
  expect(packed.through).toBe(2);
});

it("falls back to the previous time when the cap splits an equal-time group", () => {
  const rows = [row("A", 1), row("B", 2), row("C", 2)];
  const packed = packTeamOutcomes(rows, bytes(rows.slice(0, 2)))!;
  expect(packed.outcomes.map(({ sourceName }) => sourceName)).toEqual(["A", "B"]);
  expect(packed.through).toBe(1);
});

it("uses the group time when the first group alone exceeds the cap", () => {
  const rows = [row("A", 5), row("B", 5)];
  const packed = packTeamOutcomes(rows, bytes(rows.slice(0, 1)))!;
  expect(packed.outcomes.map(({ sourceName }) => sourceName)).toEqual(["A"]);
  expect(packed.through).toBe(5);
});

it("shortens an oversized first row to fit, or gives up when the framing cannot fit", () => {
  const packed = packTeamOutcomes([row("A", 1, "x".repeat(200))], 120)!;
  expect(bytes(packed.outcomes)).toBeLessThanOrEqual(120);
  expect(packed.outcomes[0]!.text.length).toBeGreaterThan(0);
  expect(packTeamOutcomes([row("A", 1)], 20)).toBeUndefined();
});
