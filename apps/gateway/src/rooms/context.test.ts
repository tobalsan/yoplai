import { expect, it } from "vitest";
import { roomInput, roomHandoffTranscript, roomRenewalTranscript } from "./context.js";
import type { RoomMessage } from "./projection.js";

function event(seq: number, authorName: string, text: string, detail: Partial<RoomMessage> = {}): RoomMessage {
  return {
    roomId: "orchard", seq, id: "r_" + seq, producerId: "test-" + seq, authorId: authorName,
    authorName, audience: "room:orchard", text, timestamp: 100 + seq, ...detail,
  };
}

it("builds ordered attributed input from a delivery window and a public handoff from history", () => {
  const rows = [
    event(1, "Alice", "Two pear trees"),
    event(2, "Scout", "The south bed is ready", { authorKind: "agent", agentId: "scout" }),
    event(3, "Pilot", "I already checked the shed", { authorKind: "agent", agentId: "pilot" }),
    event(4, "Internal", "Order new stakes", { authorKind: "digest" }),
    event(5, "Bob", "@pilot Check the order", { mentions: ["pilot"] }),
  ];
  expect(roomInput(rows.slice(1), "pilot")).toEqual({
    eventIds: ["r_2", "r_4", "r_5"],
    anchor: "r_5",
    mentionIds: ["r_5"],
    content: "[from Scout via web]\nThe south bed is ready\n\n[from Thread digest via web]\nOrder new stakes\n\n[from Bob via web]\n@pilot Check the order",
  });
  expect(roomHandoffTranscript(rows.slice(0, 4), "pilot")).toEqual([
    { id: "r_1", role: "user", timestamp: 101, author: { name: "Alice" }, text: "Two pear trees" },
    { id: "r_2", role: "assistant", timestamp: 102, author: { name: "Scout" }, text: "The south bed is ready" },
    { id: "r_4", role: "user", timestamp: 104, author: { name: "Thread digest" }, text: "Order new stakes", digest: true },
  ]);
});

it("attributes each channel mention to its platform", () => {
  const rows = [
    event(1, "Morgan", "Use the north bed", { surface: "slack", mentions: ["pilot"] }),
    event(2, "Jules", "Water the pears", { surface: "mattermost", mentions: ["pilot"] }),
  ];
  expect(roomInput(rows, "pilot")?.content).toBe(
    "[from Morgan via slack]\nUse the north bed\n\n[from Jules via mattermost]\nWater the pears",
  );
});

it("delivers an already answered mention as context and never as a new trigger", () => {
  const rows = [
    event(1, "Alice", "@pilot check the shed", { mentions: ["pilot"], mentionStates: [{ agentId: "pilot", state: "replied", replyId: "r_2" }] }),
    event(2, "Pilot", "The shed is locked", { authorKind: "agent", agentId: "pilot" }),
    event(3, "Bob", "@pilot and the barn?", { mentions: ["pilot"], mentionStates: [{ agentId: "pilot", state: "received" }] }),
  ];
  expect(roomInput(rows, "pilot")).toEqual({
    eventIds: ["r_1", "r_3"],
    anchor: "r_3",
    mentionIds: ["r_3"],
    content: "[from Alice via web]\n@pilot check the shed\n\n[from Bob via web]\n@pilot and the barn?",
  });
});

it("renews with rows before the first undispatched input plus this agent's own answers at any seq", () => {
  const rows = [
    event(1, "Alice", "Two pear trees"),
    event(2, "Pilot", "Both are healthy", { authorKind: "agent", agentId: "pilot" }),
    event(3, "Bob", "Silent note"),
    event(4, "Pilot", "Late answer", { authorKind: "agent", agentId: "pilot" }),
    event(5, "Scout", "Scout after the cutoff", { authorKind: "agent", agentId: "scout" }),
    event(6, "Alice", "@pilot now"),
  ];
  expect(roomRenewalTranscript(rows, "pilot", 3).map(({ id, role }) => [id, role]))
    .toEqual([["r_1", "user"], ["r_2", "assistant"], ["r_4", "assistant"]]);
});

it("tells agents how to open the room files in live and historical context", () => {
  const rows = [event(1, "Alice", "@pilot Check the files", {
    mentions: ["pilot"],
    attachments: [
      { fileId: "file-1", filename: "pears.png", mimeType: "image/png" },
      { fileId: "file-2", filename: "notes.md", mimeType: "text/markdown" },
    ],
  })];
  const text = "@pilot Check the files\nAttachments (room files): pears.png [fileId file-1], notes.md [fileId file-2]. Open them with room_file_read.";
  expect(roomInput(rows, "pilot")?.content).toBe("[from Alice via web]\n" + text);
  expect(roomHandoffTranscript(rows, "pilot")[0]?.text).toBe(text);
  expect(roomRenewalTranscript(rows, "pilot", 2)[0]?.text).toBe(text);
});
