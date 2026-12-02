// @vitest-environment jsdom
import { expect, it } from "vitest";
import { resultSummary } from "./RoomRunTrace";

it("summarizes tool results as one short line", () => {
  expect(resultSummary("[1,2,3]")).toBe("3 items");
  expect(resultSummary("[1]")).toBe("1 item");
  expect(resultSummary('{"items":[{"a":1},{"a":2}]}')).toBe("2 items");
  expect(resultSummary('{"items":[1]}')).toBe("1 item");
  expect(resultSummary('{"ok": true}')).toBe('{"ok":true}');
  const long = JSON.stringify({ text: "x".repeat(300) });
  const summary = resultSummary(long);
  expect(summary).toHaveLength(121);
  expect(summary.endsWith("…")).toBe(true);
  expect(resultSummary("plain text result")).toBe("plain text result");
});
