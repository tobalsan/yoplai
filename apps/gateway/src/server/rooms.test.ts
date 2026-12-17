import path from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;

function jsonPost(body: object) {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function createProject(gateway: Gateway, user: "local" | "alice", name: string) {
  const response = await gateway.request(user, "/api/chat-projects", jsonPost({ name }));
  expect(response.status).toBe(201);
  return await response.json() as { id: string; name: string };
}

it("keeps an existing project private and opens its room for the local owner", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false });
  try {
    const project = await createProject(gateway, "local", "Orchard");
    const list = async () => {
      const response = await gateway.request("local", "/api/rooms");
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await list()).toEqual({ items: [] });

    const room = "/api/rooms/" + project.id;
    const detail = await gateway.request("local", room);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toEqual({
      id: project.id, name: "Orchard", ownerUserId: "local", role: "owner", archived: false,
      owner: { id: "local", name: "Local user" }, shares: [], people: [{ id: "local", name: "Local user", image: null }], agents: [],
    });
    expect(await list()).toEqual({ items: [
      { id: project.id, name: "Orchard", ownerUserId: "local", role: "owner", archived: false, pinned: false, unread: false, working: false },
    ] });
    expect(await (await gateway.request("local", room + "/feed")).json()).toEqual({
      items: [], hasBefore: false, hasAfter: false, live: null, roomRuns: [], roomQueued: [],
    });
    expect((await gateway.request("local", "/api/chat-projects/" + project.id)).status).toBe(200);
  } finally {
    await gateway.close();
  }
});

it("persists each valid local send once, including concurrent retries and retries after restart", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false });
  try {
    const project = await createProject(gateway, "local", "Orchard");
    const room = "/api/rooms/" + project.id;
    for (const invalid of [
      { message: "Pick pears" }, { clientSendId: "bad id", message: "Pick pears" },
      { clientSendId: "stop", message: " /stop " },
      { clientSendId: "upload", message: "Pick pears", attachments: [{ path: "/inbound/notes.txt", mimeType: "text/plain", filename: "notes.txt" }] },
    ]) {
      expect((await gateway.request("local", room + "/messages", jsonPost(invalid))).status).toBe(400);
    }

    expect((await gateway.request("local", room + "/members", jsonPost({ userId: "anyone" }))).status).toBe(400);

    const send = (clientSendId: string) => gateway.request("local", room + "/messages", jsonPost({
      clientSendId, message: "Pick pears",
    }));
    const results = await Promise.all([send("harvest"), send("harvest")]);
    expect(results.map(({ status }) => status)).toEqual([200, 200]);
    expect(await Promise.all(results.map((result) => result.json()))).toEqual(expect.arrayContaining([
      { id: "r_1", seq: 1, duplicate: false },
      { id: "r_1", seq: 1, duplicate: true },
    ]));
    const item = {
      id: "r_1", role: "user", sender: "Local user", senderId: "local", surface: "web", text: "Pick pears", timestamp: expect.any(Number),
    };
    expect(await (await gateway.request("local", room + "/feed")).json()).toEqual({
      items: [item], hasBefore: false, hasAfter: false, live: null, roomRuns: [], roomQueued: [],
    });

    await gateway.restart();
    expect(await (await send("harvest")).json()).toEqual({ id: "r_1", seq: 1, duplicate: true });
    expect(await (await send("harvest-again")).json()).toEqual({ id: "r_2", seq: 2, duplicate: false });
    expect(await (await gateway.request("local", room + "/feed/messages/r_1")).json()).toEqual({
      ...item, reasoning: [], toolCalls: [],
    });
    expect((await gateway.request("local", room + "/feed/messages/r_3")).status).toBe(404);
    expect(await (await gateway.request("local", room + "/feed")).json()).toMatchObject({
      items: [{ id: "r_1" }, { id: "r_2" }],
    });
  } finally {
    await gateway.close();
  }
});

it("admits only current members, lets them catch up, and reserves management for the owner", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, enableDurableMode: false });
  try {
    const project = await createProject(gateway, "alice", "Orchard");
    const room = "/api/rooms/" + project.id;
    const bobId = gateway.accountId("bob");
    const carolId = gateway.accountId("carol");
    const send = (user: "alice" | "bob", clientSendId: string, message: string) =>
      gateway.request(user, room + "/messages", jsonPost({ clientSendId, message }));
    expect((await gateway.request("bob", "/api/chat-projects/" + project.id)).status).toBe(404);
    expect((await gateway.request("carol", room)).status).toBe(404);
    const original = { id: "r_1", seq: 1, duplicate: false };
    expect(await (await send("alice", "note", "Pear trees")).json()).toEqual(original);
    expect(await (await send("alice", "note", "Pear trees")).json()).toEqual({ ...original, duplicate: true });
    expect(await (await gateway.request("alice", room + "/feed")).json()).toMatchObject({ items: [{ id: "r_1" }] });
    expect(await (await send("alice", "note-2", "Pear trees")).json()).toEqual({ id: "r_2", seq: 2, duplicate: false });

    const add = (userId: string) => gateway.request("alice", room + "/members", jsonPost({ userId }));
    expect((await add("unknown-user")).status).toBe(400);
    const userPath = "/api/admin/users/" + carolId;
    expect((await gateway.request("alice", userPath, { ...jsonPost({ approved: false }), method: "PATCH" })).status).toBe(200);
    expect((await add(carolId)).status).toBe(400);
    expect((await gateway.request("alice", userPath, { ...jsonPost({ approved: true }), method: "PATCH" })).status).toBe(200);
    expect((await add(bobId)).status).toBe(200);
    expect((await add(bobId)).status).toBe(200);

    const summary = { id: project.id, name: "Orchard", role: "read", ownerUserId: gateway.accountId("alice") };
    expect(await (await gateway.request("bob", "/api/rooms")).json()).toEqual({ items: [
      { ...summary, archived: false, pinned: false, unread: false, working: false },
    ] });
    expect(await (await gateway.request("bob", room)).json()).toMatchObject({ ...summary, shares: [{ kind: "user", id: bobId, mode: "read" }], agents: [] });
    expect((await gateway.request("bob", "/api/chat-projects/" + project.id)).status).toBe(404);
    expect(await (await gateway.request("bob", room + "/feed")).json()).toMatchObject({
      items: [{ id: "r_1", sender: "alice" }, { id: "r_2", sender: "alice" }],
    });
    expect(await (await send("bob", "note", "Plum trees")).json()).toEqual({ id: "r_3", seq: 3, duplicate: false });
    expect(await (await gateway.request("bob", room + "/feed")).json()).toMatchObject({
      items: [{ id: "r_1" }, { id: "r_2" }, { id: "r_3", sender: "bob", text: "Plum trees" }],
    });

    for (const [query, ids, hasBefore, hasAfter] of [
      ["limit=1", ["r_3"], true, false],
      ["limit=1&before=r_2", ["r_1"], false, true],
      ["limit=1&after=r_2", ["r_3"], true, false],
      ["limit=2&around=r_2", ["r_1", "r_2"], false, true],
      ["limit=2&around=r_3", ["r_2", "r_3"], true, false],
      ["before=r_1", [], false, true],
      ["after=r_3", [], true, false],
    ] as const) {
      const response = await gateway.request("bob", room + "/feed?" + query);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ items: ids.map((id) => ({ id })), hasBefore, hasAfter, live: null });
    }
    for (const query of ["limit=0", "limit=201", "limit=1.5", "before=r_2&after=r_2", "around=r_1&around=r_2"]) {
      expect((await gateway.request("bob", room + "/feed?" + query)).status).toBe(400);
    }
    expect((await gateway.request("bob", room + "/feed?around=r_4")).status).toBe(404);

    const mutations = [
      ["/members", jsonPost({ userId: carolId })],
      ["/members/" + carolId, { method: "DELETE" }],
      ["/agents", jsonPost({ agentId: "pilot" })],
      ["/agents/pilot", { method: "DELETE" }],
    ] as const;
    for (const [suffix, init] of mutations) {
      expect((await gateway.request("bob", room + suffix, init)).status).toBe(403);
    }
    expect((await gateway.request("alice", room + "/members/" + gateway.accountId("alice"), { method: "DELETE" })).status).toBe(400);
    expect((await gateway.request("alice", room + "/agents", jsonPost({ agentId: "missing" }))).status).toBe(400);
    expect((await gateway.request("alice", room + "/agents", jsonPost({ agentId: "pilot" }))).status).toBe(200);
    expect(await (await gateway.request("bob", room)).json()).toMatchObject({ agents: [{ id: "pilot", name: "pilot" }] });
    expect((await gateway.request("alice", room + "/agents/pilot", { method: "DELETE" })).status).toBe(200);
    expect(await (await gateway.request("bob", room)).json()).toMatchObject({ agents: [] });

    expect(await (await gateway.request("carol", "/api/rooms")).json()).toEqual({ items: [] });
    for (const [suffix, init] of [
      ["", undefined], ["/feed", undefined], ["/feed/messages/r_1", undefined],
      ["/messages", jsonPost({ clientSendId: "note", message: "Outsider" })], ...mutations,
    ] as const) {
      const denied = await gateway.request("carol", room + suffix, init);
      const missing = await gateway.request("carol", "/api/rooms/missing-room" + suffix, init);
      expect(denied.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(await denied.text()).toBe(await missing.text());
    }

    expect((await gateway.request("alice", room + "/members/" + bobId, { method: "DELETE" })).status).toBe(200);
    expect(await (await gateway.request("bob", "/api/rooms")).json()).toEqual({ items: [] });
    for (const [suffix, init] of [
      ["", undefined], ["/feed", undefined], ["/feed/messages/r_1", undefined],
      ["/messages", jsonPost({ clientSendId: "note", message: "Removed" })], ...mutations,
    ] as const) {
      expect((await gateway.request("bob", room + suffix, init)).status).toBe(404);
    }
  } finally {
    await gateway.close();
  }
});

it("streams room messages only to current members and rejects excluded reconnects", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, enableDurableMode: false });
  try {
    const { id } = await createProject(gateway, "alice", "Orchard");
    const room = "/api/rooms/" + id;
    const subscribe = { type: "subscribeRoomFeed", roomId: id, limit: 1 } as const;
    const denied = { type: "error", message: "Room not found" };
    const firstOutsider = await gateway.socket("carol");
    firstOutsider.send(subscribe);
    await vi.waitFor(() => expect(firstOutsider.events).toEqual([denied]));
    firstOutsider.close();
    const outsider = await gateway.socket("carol");
    outsider.send(subscribe);
    await vi.waitFor(() => expect(outsider.events).toEqual([denied]));
    const bobId = gateway.accountId("bob");
    expect((await gateway.request("alice", room + "/members", jsonPost({ userId: bobId }))).status).toBe(200);

    const watcher = await gateway.socket("bob");
    const owner = await gateway.socket("alice");
    watcher.send(subscribe);
    owner.send(subscribe);
    const snapshot = {
      type: "feed_snapshot", roomId: id, seq: 1, items: [], hasBefore: false, live: null, roomRuns: [], roomQueued: [],
    };
    await vi.waitFor(() => {
      expect(watcher.events).toEqual([snapshot]);
      expect(owner.events).toEqual([snapshot]);
    });
    const first = jsonPost({ clientSendId: "pear", message: "Pear trees" });
    expect((await gateway.request("alice", room + "/messages", first)).status).toBe(200);
    const delta = {
      type: "feed_delta", roomId: id, seq: 2, hasBefore: false, live: null, roomRuns: [], roomQueued: [],
      upsert: [{ id: "r_1", role: "user", sender: "alice", senderId: gateway.accountId("alice"), surface: "web", text: "Pear trees", timestamp: expect.any(Number) }],
    };
    await vi.waitFor(() => expect(watcher.events).toEqual([snapshot, delta]));
    expect(await (await gateway.request("alice", room + "/messages", first)).json()).toMatchObject({ duplicate: true });
    await watcher.flush();
    expect(watcher.events).toEqual([snapshot, delta]);

    const ended = { type: "feed_end", roomId: id, reason: "forbidden" };
    expect((await gateway.request("alice", room + "/members/" + bobId, { method: "DELETE" })).status).toBe(200);
    await vi.waitFor(() => expect(watcher.events).toEqual([snapshot, delta, ended]));
    expect((await gateway.request("alice", room + "/messages", jsonPost({ clientSendId: "plum", message: "Plum trees" }))).status).toBe(200);
    await vi.waitFor(() => expect(owner.events[2]).toMatchObject({
      type: "feed_delta", roomId: id, seq: 3, dropBefore: "r_2", upsert: [{ id: "r_2", text: "Plum trees" }], hasBefore: true,
    }));
    await watcher.flush();
    expect(watcher.events).toEqual([snapshot, delta, ended]);

    const reconnected = await gateway.socket("bob");
    reconnected.send(subscribe);
    await vi.waitFor(() => expect(reconnected.events).toEqual([denied]));

    owner.send(subscribe);
    await vi.waitFor(() => expect(owner.events[3]).toMatchObject({
      type: "feed_snapshot", roomId: id, seq: 1, items: [{ id: "r_2" }],
    }));
    owner.send({ type: "unsubscribeFeed" });
    await owner.flush();
    expect((await gateway.request("alice", room + "/messages", jsonPost({ clientSendId: "apple", message: "Apple trees" }))).status).toBe(200);
    await owner.flush();
    expect(owner.events).toHaveLength(4);
    await outsider.flush();
    expect(outsider.events).toEqual([denied]);
  } finally {
    await gateway.close();
  }
});

it("deletes the room and ends its existing watch when the owner deletes the project", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false });
  try {
    const { id } = await createProject(gateway, "local", "Orchard");
    const room = "/api/rooms/" + id;
    const message = jsonPost({ clientSendId: "pear", message: "Pear trees" });
    expect((await gateway.request("local", room + "/messages", message)).status).toBe(200);
    const watcher = await gateway.socket();
    watcher.send({ type: "subscribeRoomFeed", roomId: id });
    await vi.waitFor(() => expect(watcher.events).toMatchObject([
      { type: "feed_snapshot", roomId: id, items: [{ id: "r_1", text: "Pear trees" }] },
    ]));
    expect((await gateway.request("local", "/api/chat-projects/" + id, { method: "DELETE" })).status).toBe(200);
    await vi.waitFor(() => expect(watcher.events[1]).toEqual({
      type: "feed_end", roomId: id, reason: "forbidden",
    }));
    expect((await gateway.request("local", room)).status).toBe(404);
    expect(await (await gateway.request("local", "/api/rooms")).json()).toEqual({ items: [] });

    await gateway.restart();
    expect((await gateway.request("local", room + "/messages", message)).status).toBe(404);
    expect((await gateway.request("local", room + "/feed/messages/r_1")).status).toBe(404);
  } finally {
    await gateway.close();
  }
});

it("stops an open room feed when the member's account loses access", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, enableDurableMode: false, recheckMs: 50 });
  try {
    const { id } = await createProject(gateway, "alice", "Orchard");
    const room = "/api/rooms/" + id;
    const userId = gateway.accountId("bob");
    expect((await gateway.request("alice", room + "/members", jsonPost({ userId }))).status).toBe(200);
    const watcher = await gateway.socket("bob");
    const subscribe = { type: "subscribeRoomFeed", roomId: id } as const;
    watcher.send(subscribe);
    const snapshot = { type: "feed_snapshot", roomId: id, seq: 1, items: [], hasBefore: false, live: null, roomRuns: [], roomQueued: [] };
    await vi.waitFor(() => expect(watcher.events).toEqual([snapshot]));

    expect((await gateway.request("alice", "/api/admin/users/" + userId, {
      ...jsonPost({ approved: false }), method: "PATCH",
    })).status).toBe(200);
    expect(await (await gateway.request("alice", room)).json()).toMatchObject({ shares: [{ kind: "user", id: userId, mode: "read" }] });
    expect((await gateway.request("alice", room + "/messages", jsonPost({
      clientSendId: "pear", message: "Pear trees",
    }))).status).toBe(200);
    const ended = { type: "feed_end", roomId: id, reason: "forbidden" };
    await vi.waitFor(() => expect(watcher.events).toEqual([snapshot, ended]));
    expect((await gateway.request("bob", room + "/feed")).status).toBe(403);
    watcher.send(subscribe);
    await vi.waitFor(() => expect(watcher.events).toEqual([snapshot, ended, { type: "error", message: "Room not found" }]));
  } finally {
    await gateway.close();
  }
});

it("creates rooms before any message and rejects invalid initial agents without creating a project", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const create = (body: object) => gateway.request("local", "/api/rooms", jsonPost(body));
    for (const agentIds of [["missing"], ["pilot", "pilot"]]) {
      expect((await create({ name: "Rejected", agentIds })).status).toBe(400);
    }
    expect(await (await gateway.request("local", "/api/chat-projects")).json()).toEqual({ items: [] });
    const empty = await create({ name: "Empty" });
    expect(empty.status).toBe(201);
    const { id: emptyId } = await empty.json();
    const staffed = await create({ name: "Staffed", agentIds: ["pilot"] });
    expect(staffed.status).toBe(201);
    const { id: staffedId } = await staffed.json();
    expect(await (await gateway.request("local", "/api/rooms")).json()).toEqual({ items: expect.arrayContaining([
      expect.objectContaining({ id: emptyId, name: "Empty", role: "owner" }),
      expect.objectContaining({ id: staffedId, name: "Staffed", role: "owner" }),
    ]) });
    expect(await (await gateway.request("local", "/api/rooms/" + staffedId)).json()).toMatchObject({
      agents: [{ id: "pilot" }],
    });
    expect((await gateway.request("local", "/api/rooms/" + staffedId, { method: "DELETE" })).status).toBe(200);
    expect((await gateway.request("local", "/api/chat-projects/" + staffedId)).status).toBe(404);
  } finally {
    await gateway.close();
  }
});

it("manages room shares and only ends a watch when effective access is lost", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { id } = await createProject(gateway, "alice", "Orchard");
    const room = "/api/rooms/" + id;
    const aliceId = gateway.accountId("alice");
    const bobId = gateway.accountId("bob");
    const carolId = gateway.accountId("carol");
    const bob = { kind: "user", id: bobId, mode: "write" };
    const carol = { kind: "user", id: carolId, mode: "read" };
    const all = { kind: "all", mode: "read" };
    const share = (shares: object[], user: "alice" | "bob" = "alice") =>
      gateway.request(user, room + "/sharing", { ...jsonPost({ shares }), method: "PATCH" });
    expect(await (await gateway.request("alice", "/api/rooms/recipients")).json()).toMatchObject({
      users: expect.arrayContaining([{ id: bobId, name: "bob", email: "bob@example.test", image: null }]),
    });
    expect((await gateway.request("alice", room)).status).toBe(200);
    for (const shares of [[bob, bob], [{ ...bob, extra: true }], [{ ...bob, id: "missing" }]]) {
      const bad = await share(shares);
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: "invalid_shares" });
    }
    expect((await share([bob, carol])).status).toBe(200);
    expect((await share([], "bob")).status).toBe(403);
    expect((await gateway.request("dave", room)).status).toBe(404);
    expect(await (await gateway.request("bob", room)).json()).toEqual({
      id, name: "Orchard", role: "write", archived: false, ownerUserId: aliceId, owner: { id: aliceId, name: "alice" },
      shares: expect.arrayContaining([bob, carol]),
      people: expect.arrayContaining([
        { id: aliceId, name: "alice", image: null }, { id: bobId, name: "bob", image: null }, { id: carolId, name: "carol", image: null },
      ]),
      agents: [],
    });

    const watcher = await gateway.socket("bob");
    watcher.send({ type: "subscribeRoomFeed", roomId: id });
    await vi.waitFor(() => expect(watcher.events[0]).toMatchObject({ type: "feed_snapshot" }));

    expect((await share([{ ...bob, mode: "read" }, carol])).status).toBe(200);
    expect((await gateway.request("alice", room + "/messages", jsonPost({ clientSendId: "downgraded", message: "Pear trees" }))).status).toBe(200);
    await vi.waitFor(() => expect(watcher.events[1]).toMatchObject({ type: "feed_delta", upsert: [{ text: "Pear trees" }] }));

    expect((await share([all, carol])).status).toBe(200);
    expect(await (await gateway.request("dave", "/api/rooms")).json()).toMatchObject({ items: [{ id, role: "read" }] });
    expect(await (await gateway.request("bob", room)).json()).toMatchObject({ role: "read", shares: [carol, all] });
    expect((await gateway.request("bob", room + "/members/" + bobId, { method: "DELETE" })).status).toBe(400);
    expect((await gateway.request("alice", room + "/messages", jsonPost({ clientSendId: "general", message: "Plum trees" }))).status).toBe(200);
    await vi.waitFor(() => expect(watcher.events[2]).toMatchObject({ type: "feed_delta", upsert: [{ text: "Plum trees" }] }));

    expect((await share([carol])).status).toBe(200);
    await vi.waitFor(() => expect(watcher.events[3]).toEqual({ type: "feed_end", roomId: id, reason: "forbidden" }));
    expect((await gateway.request("bob", room)).status).toBe(404);
    expect((await gateway.request("carol", room + "/members/" + carolId, { method: "DELETE" })).status).toBe(200);
    expect((await gateway.request("carol", room)).status).toBe(404);
    expect((await share([{ ...all, mode: "write" }, carol])).status).toBe(200);
    expect(await (await gateway.request("carol", room)).json()).toMatchObject({ role: "write" });
  } finally {
    await gateway.close();
  }
});

it("tracks pins and unread messages independently for each room member", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { id } = await createProject(gateway, "alice", "Orchard");
    const room = "/api/rooms/" + id;
    const send = async (user: "alice" | "bob", message: string, clientSendId: string) =>
      expect((await gateway.request(user, room + "/messages", jsonPost({ message, clientSendId }))).status).toBe(200);
    const list = async (user: "alice" | "bob", pinned: boolean, unread: boolean) =>
      expect(await (await gateway.request(user, "/api/rooms")).json()).toMatchObject({
        items: [{ id, pinned, unread, working: false }],
      });
    const read = async (seq: number) =>
      expect((await gateway.request("bob", room + "/read", { ...jsonPost({ seq }), method: "PUT" })).status).toBe(200);

    await send("alice", "Old pears", "old");
    expect((await gateway.request("alice", room + "/members", jsonPost({ userId: gateway.accountId("bob") }))).status).toBe(200);
    await list("bob", false, false);
    await list("alice", false, false);
    expect((await gateway.request("bob", room + "/pin", { method: "PUT" })).status).toBe(200);
    await send("bob", "My pears", "mine");
    await list("bob", true, false);
    await list("alice", false, true);
    await send("alice", "New pears", "new");
    await list("bob", true, true);
    await read(3);
    await read(2);
    await gateway.restart();
    await list("bob", true, false);
    expect((await gateway.request("bob", room + "/pin", { method: "DELETE" })).status).toBe(200);
    await list("bob", false, false);
  } finally {
    await gateway.close();
  }
});

it("keeps a legacy explicit member in the room with read access after restart", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, enableDurableMode: false });
  try {
    const { id } = await createProject(gateway, "alice", "Orchard");
    const room = "/api/rooms/" + id;
    expect((await gateway.request("alice", room)).status).toBe(200);
    const userId = gateway.accountId("bob");
    const db = new Database(path.join(gateway.home, "rooms.sqlite"));
    try {
      const columns = db.pragma("table_info(room_members)") as { name: string }[];
      if (columns.some(({ name }) => name === "mode")) db.exec("ALTER TABLE room_members DROP COLUMN mode");
      db.prepare("INSERT INTO room_members (roomId, userId) VALUES (?, ?)").run(id, userId);
    } finally {
      db.close();
    }
    await gateway.restart();
    expect(await (await gateway.request("bob", room)).json()).toMatchObject({
      role: "read", shares: [{ kind: "user", id: userId, mode: "read" }],
    });
    expect((await gateway.request("bob", room + "/notes", { ...jsonPost({ text: "Attempt" }), method: "PUT" })).status).toBe(403);
  } finally {
    await gateway.close();
  }
});

it("archives a room for every member, keeps its history and pin, and refuses new messages until restored", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { id } = await createProject(gateway, "alice", "Orchard");
    const room = "/api/rooms/" + id;
    const send = (user: "alice" | "bob", clientSendId: string) =>
      gateway.request(user, room + "/messages", jsonPost({ clientSendId, message: "Pears " + clientSendId }));
    const put = (user: "alice" | "bob", method: "PUT" | "DELETE", suffix: string) =>
      gateway.request(user, room + suffix, { method });
    const ids = async (user: "alice" | "bob", query = "") =>
      ((await (await gateway.request(user, "/api/rooms" + query)).json()) as { items: { id: string }[] }).items.map((item) => item.id);

    expect((await send("alice", "first")).status).toBe(200);
    expect((await gateway.request("alice", room + "/members", jsonPost({ userId: gateway.accountId("bob") }))).status).toBe(200);
    expect(await ids("bob")).toEqual([id]);
    expect((await put("bob", "PUT", "/pin")).status).toBe(200);
    expect((await send("alice", "second")).status).toBe(200);

    expect((await put("bob", "PUT", "/archive")).status).toBe(403);
    const archived = await put("alice", "PUT", "/archive");
    expect(archived.status).toBe(200);
    expect(await archived.json()).toEqual({ ok: true, archived: true });

    for (const user of ["alice", "bob"] as const) {
      expect(await ids(user)).toEqual([]);
      expect(await ids(user, "?archived=1")).toEqual([id]);
    }
    const [listed] = ((await (await gateway.request("bob", "/api/rooms?archived=1")).json()) as { items: { archivedAt: number }[] }).items;
    expect(listed.archivedAt).toBeGreaterThan(0);
    expect(await (await gateway.request("bob", room)).json()).toMatchObject({ id, archived: true, role: "read" });
    expect(await (await gateway.request("bob", room + "/feed")).json()).toMatchObject({
      items: [{ id: "r_1", sender: "alice" }, { id: "r_2", sender: "alice" }],
    });
    const refused = await send("alice", "third");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "Room is archived" });

    expect((await put("bob", "DELETE", "/archive")).status).toBe(403);
    const restored = await put("alice", "DELETE", "/archive");
    expect(await restored.json()).toEqual({ ok: true, archived: false });
    expect(await ids("alice", "?archived=1")).toEqual([]);
    expect(await (await gateway.request("bob", "/api/rooms")).json()).toMatchObject({
      items: [{ id, pinned: true, unread: true }],
    });
    expect(await (await gateway.request("bob", room)).json()).toMatchObject({ archived: false });
    expect((await send("alice", "third")).status).toBe(200);
  } finally {
    await gateway.close();
  }
});

it("deletes an archived room", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { id } = await createProject(gateway, "alice", "Orchard");
    const room = "/api/rooms/" + id;
    expect((await gateway.request("alice", room + "/archive", { method: "PUT" })).status).toBe(200);
    expect((await gateway.request("alice", room, { method: "DELETE" })).status).toBe(200);
    expect((await gateway.request("alice", room)).status).toBe(404);
    expect(await (await gateway.request("alice", "/api/rooms?archived=1")).json()).toEqual({ items: [] });
  } finally {
    await gateway.close();
  }
});

it("adds archiving to a rooms database created before it existed", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { id } = await createProject(gateway, "alice", "Orchard");
    const room = "/api/rooms/" + id;
    expect((await gateway.request("alice", room)).status).toBe(200);
    await gateway.restart();
    const db = new Database(path.join(gateway.home, "rooms.sqlite"));
    try {
      db.exec("ALTER TABLE rooms DROP COLUMN archivedAt");
    } finally {
      db.close();
    }
    await gateway.restart();
    expect(await (await gateway.request("alice", room)).json()).toMatchObject({ id, archived: false });
    expect((await gateway.request("alice", room + "/archive", { method: "PUT" })).status).toBe(200);
    expect(await (await gateway.request("alice", "/api/rooms?archived=1")).json()).toMatchObject({ items: [{ id }] });
  } finally {
    await gateway.close();
  }
});

it("posts only this room's uploaded files and preserves the stored names after deletion", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false });
  try {
    const room = "/api/rooms/" + (await createProject(gateway, "local", "Orchard")).id;
    const other = "/api/rooms/" + (await createProject(gateway, "local", "Other")).id;
    const upload = new FormData();
    upload.set("file", new File(["Pear forecast"], "brief.txt", { type: "text/plain" }));
    const response = await gateway.request("local", room + "/files", { method: "POST", body: upload });
    expect(response.status).toBe(201);
    const { id } = await response.json() as { id: string };
    const post = (scope: string, fileId: string) => gateway.request("local", scope + "/messages", jsonPost({
      clientSendId: "harvest-file", message: "Forecast", attachments: [{ fileId, filename: "wrong.txt", mimeType: "image/png" }],
    }));
    expect((await post(room, "missing")).status).toBe(400);
    expect((await post(other, id)).status).toBe(400);
    expect((await post(room, id)).status).toBe(200);
    expect((await gateway.request("local", room + "/files/" + id, { method: "DELETE" })).status).toBe(200);
    await gateway.restart();
    expect(await (await gateway.request("local", room + "/feed")).json()).toMatchObject({
      items: [{ text: "Forecast\n\nAttachments: brief.txt", attachments: [{ fileId: id, filename: "brief.txt", mimeType: "text/plain" }] }],
    });
  } finally {
    await gateway.close();
  }
});

it("opens a legacy room and thread log without attachment metadata", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false });
  try {
    const room = "/api/rooms/" + (await createProject(gateway, "local", "Orchard")).id;
    const send = (scope: string, clientSendId: string, message: string) =>
      gateway.request("local", scope + "/messages", jsonPost({ clientSendId, message }));
    expect((await send(room, "old-room", "Old room note")).status).toBe(200);
    const created = await gateway.request("local", room + "/threads", jsonPost({}));
    expect(created.status).toBe(201);
    const thread = room + "/threads/" + (await created.json() as { id: string }).id;
    expect((await send(thread, "old-thread", "Old thread note")).status).toBe(200);
    const db = new Database(path.join(gateway.home, "rooms.sqlite"));
    try {
      db.exec("ALTER TABLE room_log DROP COLUMN attachments; ALTER TABLE room_thread_log DROP COLUMN attachments;");
    } finally {
      db.close();
    }
    await gateway.restart();
    for (const [scope, oldText] of [[room, "Old room note"], [thread, "Old thread note"]]) {
      expect((await send(scope!, "new", "New note")).status).toBe(200);
      const { items } = await (await gateway.request("local", scope + "/feed")).json() as {
        items: { text: string; attachments?: unknown }[];
      };
      expect(items.map(({ text, attachments }) => [text, attachments])).toEqual([[oldText, undefined], ["New note", undefined]]);
    }
  } finally {
    await gateway.close();
  }
});
