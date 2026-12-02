import { expect, it } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

it("persists a normalized layout and keeps pins and groups on an order-only write", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, additionalAgents: [{ id: "scout" }] });
  const route = "/api/me/sidebar-order";
  const put = (layout: object) => gateway.request("alice", route, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(layout),
  });
  try {
    const first = await put({
      agentIds: ["pilot", "pilot"],
      pinned: ["scout", "scout", "missing"],
      groups: [
        { id: "a", name: " Research ", agentIds: ["scout", "pilot", "pilot"] },
        { id: "b", name: "Planning", agentIds: ["pilot", "missing"] },
      ],
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      agentIds: ["pilot", "scout"],
      pinned: ["scout"],
      groups: [
        { id: "a", name: "Research", agentIds: ["scout", "pilot"] },
        { id: "b", name: "Planning", agentIds: [] },
      ],
      updatedAt: expect.any(String),
    });

    const saved = await put({ agentIds: ["scout", "pilot"] });
    expect(saved.status).toBe(200);
    await gateway.restart();
    expect(await (await gateway.request("alice", route)).json()).toEqual({
      agentIds: ["scout", "pilot"],
      pinned: ["scout"],
      groups: [
        { id: "a", name: "Research", agentIds: ["scout", "pilot"] },
        { id: "b", name: "Planning", agentIds: [] },
      ],
      updatedAt: expect.any(String),
    });
    expect(await (await gateway.request("bob", route)).json()).toEqual({ agentIds: [], pinned: [], groups: [] });
  } finally {
    await gateway.close();
  }
}, 10_000);

it("retains each authenticated account's visible sidebar order across restart", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, enableDurableMode: false });
  const route = "/api/me/sidebar-order";
  const save = (agentIds: unknown): RequestInit => ({
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agentIds }),
  });
  try {
    expect((await gateway.request("local", route)).status).toBe(401);
    expect((await gateway.request("local", route, save(["pilot"]))).status).toBe(401);
    expect(await (await gateway.request("alice", route)).json()).toEqual({ agentIds: [], pinned: [], groups: [] });
    const saved = await gateway.request("alice", route, save(["unknown", "pilot", "pilot"]));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ agentIds: ["pilot"], pinned: [], groups: [], updatedAt: expect.any(String) });
    expect(await (await gateway.request("bob", route)).json()).toEqual({ agentIds: [], pinned: [], groups: [] });
    expect((await gateway.request("alice", route, save([""]))).status).toBe(400);
    expect((await gateway.request("alice", route, save([42]))).status).toBe(400);
    const group = { id: "group", name: "Research", agentIds: ["pilot"] };
    expect((await gateway.request("bob", route, {
      ...save(["pilot"]),
      body: JSON.stringify({ agentIds: ["pilot"], pinned: ["pilot"], groups: [group] }),
    })).status).toBe(200);
    const setPublic = (isPublic: boolean) => gateway.request("alice", "/api/admin/forks/pilot/visibility", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ public: isPublic }),
    });
    expect((await setPublic(false)).status).toBe(200);
    expect(await (await gateway.request("bob", route + "?local=1")).json()).toEqual({
      agentIds: [], pinned: [], groups: [{ ...group, agentIds: [] }], updatedAt: expect.any(String),
    });
    expect((await setPublic(true)).status).toBe(200);
    expect(await (await gateway.request("bob", route)).json()).toEqual({
      agentIds: ["pilot"], pinned: ["pilot"], groups: [group], updatedAt: expect.any(String),
    });
    expect((await setPublic(false)).status).toBe(200);
    expect((await gateway.request("bob", route, {
      ...save([]),
      body: JSON.stringify({ agentIds: [], pinned: [], groups: [{ ...group, agentIds: [] }] }),
    })).status).toBe(200);
    expect((await setPublic(true)).status).toBe(200);
    await gateway.restart();
    expect(await (await gateway.request("alice", route)).json()).toEqual({ agentIds: ["pilot"], pinned: [], groups: [], updatedAt: expect.any(String) });
    expect(await (await gateway.request("bob", route)).json()).toEqual({
      agentIds: ["pilot"], pinned: ["pilot"], groups: [group], updatedAt: expect.any(String),
    });
  } finally {
    await gateway.close();
  }
}, 10_000);

it("accepts only newer sync orders with valid timestamps", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, enableDurableMode: false, additionalAgents: [{ id: "scout" }] });
  const route = "/api/me/sidebar-order";
  const sync = (agentIds: string[], updatedAt: unknown, pinned = agentIds.slice(0, 1)) => gateway.request("alice", route, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agentIds, pinned, groups: [{ id: "group", name: "Research", agentIds: pinned }], updatedAt }),
  });
  try {
    const expected = {
      agentIds: ["pilot", "scout"], pinned: ["pilot"],
      groups: [{ id: "group", name: "Research", agentIds: ["pilot"] }],
      updatedAt: "2026-08-01T12:00:00.000Z",
    };
    const saved = await sync(expected.agentIds, expected.updatedAt);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual(expected);
    const swapped = ["scout", "pilot"];
    expect(await (await sync(swapped, "2026-08-01T11:00:00.000Z")).json()).toEqual(expected);
    expect(await (await sync(swapped, expected.updatedAt)).json()).toEqual(expected);
    const newer = {
      agentIds: swapped, pinned: ["scout"],
      groups: [{ id: "group", name: "Research", agentIds: ["scout"] }],
      updatedAt: "2026-08-01T13:00:00.000Z",
    };
    expect(await (await sync(swapped, newer.updatedAt)).json()).toEqual(newer);
    expect((await sync([], "not a timestamp")).status).toBe(400);
    expect((await sync([], "2026-08-01T12:00:00+99:99")).status).toBe(400);
    expect((await sync([], null)).status).toBe(400);
    expect(await (await gateway.request("alice", route)).json()).toEqual(newer);
  } finally {
    await gateway.close();
  }
}, 10_000);

it("saves mixed pins across restart and accepts room keys only as pins", async () => {
  const gateway = await startDurableTestGateway({
    multiUser: true, additionalAgents: [{ id: "scout" }, { id: "room:x" }],
  });
  const route = "/api/me/sidebar-order";
  const put = (layout: object) => gateway.request("alice", route, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(layout),
  });
  try {
    const saved = await put({
      agentIds: ["pilot", "room//planning", "scout"],
      pinned: ["pilot", "room//planning", "room/Mac%20Studio/design", "room:x", "room/no-delimiter", "room/%ZZ/invalid", "room//", "scout"],
      groups: [{ id: "work", name: "Work", agentIds: ["room//planning", "room:x"] }],
    });
    const expected = {
      agentIds: ["pilot", "scout", "room:x"],
      pinned: ["pilot", "room//planning", "room/Mac%20Studio/design", "room:x", "scout"],
      groups: [{ id: "work", name: "Work", agentIds: ["room:x"] }],
      updatedAt: expect.any(String),
    };
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual(expected);
    await gateway.restart();
    expect(await (await gateway.request("alice", route)).json()).toEqual(expected);
    const reordered = await put({
      agentIds: ["pilot", "scout", "room:x"],
      pinned: ["room:x", "room/Mac%20Studio/design", "pilot", "scout"],
    });
    expect(await reordered.json()).toEqual({
      ...expected, pinned: ["room:x", "room/Mac%20Studio/design", "pilot", "scout"],
    });
  } finally {
    await gateway.close();
  }
}, 10_000);

it("keeps local room slots private when reading or saving a peer layout", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, additionalAgents: [{ id: "scout" }] });
  const route = "/api/me/sidebar-order";
  const put = (layout: object) => gateway.request("alice", route, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(layout),
  });
  try {
    expect((await put({ agentIds: ["pilot", "scout"], pinned: ["pilot", "room//planning", "scout"] })).status).toBe(200);
    const peer = {
      agentIds: ["scout", "room//noise", "pilot"], pinned: ["scout", "room//noise", "pilot"],
      updatedAt: "2099-12-01T00:00:00.000Z",
    };
    const shared = { agentIds: ["scout", "pilot"], pinned: ["scout", "pilot"], groups: [], updatedAt: peer.updatedAt };
    const response = await put(peer);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(shared);
    expect(await (await put({ ...peer, updatedAt: "2098-12-01T00:00:00.000Z" })).json()).toEqual(shared);
    expect(await (await gateway.request("alice", route + "?local=1")).json()).toEqual(shared);
    expect(await (await gateway.request("alice", route)).json())
      .toEqual({ ...shared, pinned: ["scout", "room//planning", "pilot"] });
  } finally {
    await gateway.close();
  }
}, 10_000);
