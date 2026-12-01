import { expect, it } from "vitest";
import { projectRoomMessage } from "./projection.js";

it("exposes only the public fields of a room message", () => {
  const row = {
    id: "r_3", roomId: "orchard", seq: 3, producerId: "web:fixture:note",
    authorId: "fixture", authorName: "Alice", audience: "room:orchard",
    text: "Pick the pears", timestamp: 1234, privateNote: "internal",
  };
  expect(projectRoomMessage(row)).toEqual({
    id: "r_3", role: "user", text: "Pick the pears", timestamp: 1234, sender: "Alice", senderId: "fixture", surface: "web",
  });
});

it.each(["slack", "mattermost"] as const)("projects a public %s mention with its surface", (surface) => {
  expect(projectRoomMessage({
    id: "r_4", roomId: "orchard", seq: 4, producerId: "platform:fixture:mention",
    authorId: "fixture", authorName: "Morgan", audience: "room:orchard",
    text: "Water the pears", timestamp: 1234, surface,
  })).toEqual({ id: "r_4", role: "user", sender: "Morgan", senderId: "fixture", text: "Water the pears", timestamp: 1234, surface });
});
