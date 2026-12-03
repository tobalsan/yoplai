import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchBorrowableRoomAgents, fetchRoom, roomAgentLabel } from "./rooms";

describe("roomAgentLabel", () => {
  it("names a borrowed agent with its gateway, without the domain", () => {
    expect(roomAgentLabel({ id: "iris@Thinhs-MacBook-Pro.local", name: "Iris", borrowed: true })).toBe("Iris · Thinhs-MacBook-Pro");
  });

  it("keeps a gateway name that has no dot", () => {
    expect(roomAgentLabel({ id: "iris@ridge", name: "Iris", borrowed: true })).toBe("Iris · ridge");
  });

  it("shows only the name when nothing is left of the gateway label", () => {
    expect(roomAgentLabel({ id: "iris@.local", name: "Iris", borrowed: true })).toBe("Iris");
  });

  it("shows a local agent by name", () => {
    expect(roomAgentLabel({ id: "iris", name: "Iris" })).toBe("Iris");
  });
});

describe("avatars of lent agents on a linked gateway", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => Response.json(body)));

  it("loads a room's avatar through the relay of its gateway, keeping the agent query intact", async () => {
    answer({
      id: "orchard@east", name: "Orchard", role: "owner", ownerUserId: "u", owner: { id: "u", name: "U" }, people: [], shares: [],
      agents: [
        { id: "iris@ridge@east", name: "Iris", borrowed: true, avatar: "/api/rooms/orchard/agent-avatar?agent=iris%40ridge&v=1-2-3" },
        { id: "fox@ridge@east", name: "Fox", borrowed: true, avatar: "🦊" },
      ],
    });
    const room = await fetchRoom({ id: "orchard", gateway: "east" });
    expect(room.agents.map(({ id, avatar }) => [id, avatar])).toEqual([
      ["iris@ridge", "/api/relay/gateways/east/api/rooms/orchard/agent-avatar?agent=iris%40ridge&v=1-2-3"],
      ["fox@ridge", "🦊"],
    ]);
  });

  it("loads a picker avatar through the relay of its gateway", async () => {
    answer({ items: [{ id: "iris@ridge@east", name: "Iris", avatar: "/api/rooms/borrowable-avatar?agent=iris%40ridge&v=1-2-3" }] });
    expect(await fetchBorrowableRoomAgents("east")).toEqual([{
      id: "iris@ridge", name: "Iris", borrowed: true,
      avatar: "/api/relay/gateways/east/api/rooms/borrowable-avatar?agent=iris%40ridge&v=1-2-3",
    }]);
  });

  it("leaves avatars of a local gateway as they are", async () => {
    answer({ items: [{ id: "iris@ridge", name: "Iris", avatar: "/api/rooms/borrowable-avatar?agent=iris%40ridge&v=1" }] });
    expect((await fetchBorrowableRoomAgents(undefined))[0]?.avatar).toBe("/api/rooms/borrowable-avatar?agent=iris%40ridge&v=1");
  });
});
