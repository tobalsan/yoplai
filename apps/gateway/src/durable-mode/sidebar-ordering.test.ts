import { expect, it } from "vitest";
import { applyVisibleOrder, mergeGatewayOrder, mergeSidebarLayout, projectForGateway, projectSidebarLayout } from "./sidebar-ordering.js";

it("keeps populated pins and group membership when an older peer only sends order", () => {
  const current = {
    agentIds: ["pilot@work", "local", "scout@work"],
    pinned: ["pilot@work"],
    groups: [{ id: "research", name: "Research", agentIds: ["local", "scout@work"] }],
    updatedAt: "2026-08-01T12:00:00.000Z",
  };
  expect(mergeSidebarLayout(current, "work", {
    agentIds: ["scout", "pilot"], updatedAt: "2026-08-01T13:00:00.000Z",
  }, (id) => id === "local")).toEqual({
    agentIds: ["scout@work", "local", "pilot@work"],
    pinned: ["pilot@work"],
    groups: [{ id: "research", name: "Research", agentIds: ["local", "scout@work"] }],
    updatedAt: "2026-08-01T12:00:00.000Z",
  });
});

it("preserves hidden slots and inserts a new visible agent where it was dropped", () => {
  const stored = ["A", "B", "C", "D", "E", "F"];
  expect(applyVisibleOrder(stored, ["B", "C", "E"])).toEqual(["A", "B", "C", "D", "E", "F"]);
  expect(applyVisibleOrder(stored, ["E", "B", "C"])).toEqual(["A", "E", "B", "D", "C", "F"]);
  expect(applyVisibleOrder(["A", "B"], ["A", "R", "B"])).toEqual(["A", "R", "B"]);
});

it("projects only the gateway's IDs and refills its slots with the peer's order", () => {
  const isLocal = (id: string) => id === "local@Studio";
  const stored = ["pilot@Studio", "L", "offline@Studio", "other@Cabin", "local@Studio", "name@team@Studio"];
  expect(projectForGateway(stored, "Studio", isLocal)).toEqual(["pilot", "offline", "name@team"]);
  const peerOrder = ["new", "name@team", "pilot", "local", "../unsupported"];
  const merged = mergeGatewayOrder(stored, "Studio", peerOrder, isLocal);
  expect(merged).toEqual(["new@Studio", "L", "offline@Studio", "other@Cabin", "local@Studio", "name@team@Studio", "pilot@Studio"]);
  expect(mergeGatewayOrder(merged, "Studio", peerOrder, isLocal))
    .toEqual(["new@Studio", "L", "offline@Studio", "other@Cabin", "local@Studio", "name@team@Studio", "pilot@Studio"]);
});

it("projects and merges agent pins while leaving room pins in their device's slots", () => {
  const local = {
    agentIds: ["pilot@Studio", "scout@Studio"],
    pinned: ["pilot@Studio", "room//local@Studio", "scout@Studio", "room/Mac%20Studio/remote"],
    updatedAt: "2026-08-01T12:00:00.000Z",
  };
  const isLocal = () => false;
  expect(projectSidebarLayout(local, "Studio", isLocal)).toEqual({
    agentIds: ["pilot", "scout"], pinned: ["pilot", "scout"], groups: [], updatedAt: local.updatedAt,
  });
  expect(mergeSidebarLayout(local, "Studio", {
    agentIds: ["scout", "pilot"], pinned: ["scout", "room//peer", "pilot"],
  }, isLocal)).toEqual({
    agentIds: ["scout@Studio", "pilot@Studio"],
    pinned: ["scout@Studio", "room//local@Studio", "pilot@Studio", "room/Mac%20Studio/remote"],
    updatedAt: local.updatedAt,
  });
});
