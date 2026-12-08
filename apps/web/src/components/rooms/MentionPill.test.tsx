import { readFileSync } from "node:fs";
import { join } from "node:path";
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

it("lifts a room row with an open mention card above later rows but under the composer picker", () => {
  const zIndex = (css: string, selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const value = css.match(new RegExp(escaped + "\\s*\\{[^}]*z-index:\\s*(\\d+)"))?.[1];
    return value === undefined ? undefined : Number(value);
  };
  const room = readFileSync(join(__dirname, "../../pages/Room.css"), "utf8");
  const composer = readFileSync(join(__dirname, "RoomComposer.css"), "utf8");
  // Each message row is its own stacking context (hover tint), which would trap the card under later rows.
  expect(room).toMatch(/\.feed-row:has\(> \.message\.user, > \.room-assistant-attribution\) \{[^}]*isolation: isolate/);
  const row = zIndex(room, ".room-view .feed-row:has(.room-mention-card)");
  const picker = zIndex(composer, ".room-comp-menu");
  expect(row).toBeGreaterThan(0);
  expect(picker).toBeDefined();
  expect(row).toBeLessThan(picker!);
});
