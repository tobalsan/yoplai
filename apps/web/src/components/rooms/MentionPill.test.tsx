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

it("lifts an isolated room row to the mention card's layer while the card is open", () => {
  const zIndex = (css: string, selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return css.match(new RegExp(escaped + "\\s*\\{[^}]*z-index:\\s*(\\d+)"))?.[1];
  };
  const card = zIndex(readFileSync(join(__dirname, "MentionPill.css"), "utf8"), ".room-mention-card");
  const room = readFileSync(join(__dirname, "../../pages/Room.css"), "utf8");
  // Each message row is its own stacking context (hover tint), which would trap the card under later rows.
  expect(room).toMatch(/\.feed-row:has\(> \.message\.user, > \.room-assistant-attribution\) \{[^}]*isolation: isolate/);
  expect(card).toBeDefined();
  expect(zIndex(room, ".room-view .feed-row:has(.room-mention-card)")).toBe(card);
});
