import { expect, it } from "vitest";
import { roomMentions, roomMentionTokens } from "./index.js";

it("resolves room mention tokens with offsets and deduplicates the request targets", () => {
  const text = "x@pilot @PILOT. @Scout @scout @SCOUT @pilot";
  const agents = ["pilot", "Scout", "scout"];
  expect(roomMentionTokens(text, agents)).toEqual([
    { agentId: "pilot", index: 8 },
    { agentId: "Scout", index: 16 },
    { agentId: "scout", index: 23 },
    { agentId: "pilot", index: 37 },
  ]);
  expect(roomMentions(text, agents)).toEqual(["pilot", "Scout", "scout"]);
});
it("recognizes complete agent IDs and resolves case collisions only by exact spelling", () => {
  expect(roomMentions(
    "email@Scout @ghost @PILOT-X @pilot_x @PilotX @Pilot.notes @Pilot, @SCOUT @Scout: @scout.",
    ["Pilot", "pilot-x", "Scout", "scout"],
  )).toEqual(["pilot-x", "Pilot", "Scout", "scout"]);
});

it("keeps the qualified member ID when a room message mentions a borrowed agent", () => {
  const text = "Ask @IRIS, then @pilot.";
  const agents = ["Iris@ridge", "pilot"];
  expect(roomMentionTokens(text, agents)).toEqual([
    { agentId: "Iris@ridge", index: 4 },
    { agentId: "pilot", index: 16 },
  ]);
  expect(roomMentions(text, agents)).toEqual(["Iris@ridge", "pilot"]);
});
