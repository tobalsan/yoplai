import { expect, it } from "vitest";
import { formatElapsed, mentionStatusLine } from "./MentionPill";

it("words the hover card status line", () => {
  expect(formatElapsed(48_900)).toBe("0:48");
  expect(formatElapsed(125_000)).toBe("2:05");
  expect(mentionStatusLine("working", { elapsed: 48_000 })).toBe("Working · 0:48");
  expect(mentionStatusLine("working")).toBe("Working");
  expect(mentionStatusLine("replied")).toBe("Replied");
  expect(mentionStatusLine("replied", { repliedAt: new Date(2026, 0, 1, 15, 5).getTime() })).toMatch(/^Replied · 3:05\s?PM$/);
  expect(mentionStatusLine("received")).toBe("Received · waiting to start");
  expect(mentionStatusLine("ended")).toBe("Ended");
});
