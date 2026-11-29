import { expect, it } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const focus = "/api/me/agent-focus";
const threads = "/api/agents/pilot/threads";
const json = (method: string, body: object) => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

it("remembers a focused tab across restarts and saves Main explicitly", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const created = await gateway.request("local", threads, json("POST", { title: "Orchard" }));
    expect(created.status).toBe(201);
    const { id } = await created.json();

    const saved = await gateway.request("local", focus, json("PUT", { agentId: "pilot", thread: id }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ok: true });
    await gateway.restart();

    const restored = await gateway.request("local", focus + "?agentId=pilot");
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ thread: id });

    expect((await gateway.request("local", focus, json("PUT", { agentId: "pilot", thread: null }))).status).toBe(200);
    expect(await (await gateway.request("local", focus + "?agentId=pilot")).json()).toEqual({ thread: null });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("opens the newest unseen reply, including Main, until the agent is marked read", async () => {
  const gateway = await startDurableTestGateway();
  const get = async () => (await gateway.request("local", focus + "?agentId=pilot")).json();
  const createThread = async (title: string) => {
    const response = await gateway.request("local", threads, json("POST", { title }));
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  try {
    const orchard = await createThread("Orchard");
    const nursery = await createThread("Nursery");
    const garden = await createThread("Garden");
    expect((await gateway.request("local", focus, json("PUT", { agentId: "pilot", thread: orchard }))).status).toBe(200);
    expect(await get()).toEqual({ thread: orchard });

    gateway.script("The nursery has three beds.", "The greenhouse is open.", "The garden has six apple trees.");
    expect((await gateway.send("local", "Check the nursery.", { sessionId: "thread:" + nursery, clientSendId: "nursery" })).status).toBe(202);
    expect(await get()).toEqual({ thread: nursery });

    expect((await gateway.send("local", "Check the greenhouse.", { clientSendId: "greenhouse" })).status).toBe(202);
    expect(await get()).toEqual({ thread: null });
    expect((await gateway.send("local", "Check the garden.", { sessionId: "thread:" + garden, clientSendId: "garden" })).status).toBe(202);
    expect(await get()).toEqual({ thread: garden });
    expect(await get()).toEqual({ thread: garden });

    const activity = await gateway.request("local", "/api/me/agent-activity");
    const { agents } = await activity.json();
    expect(agents.pilot).toMatchObject({ unread: true, threadReply: { thread: "Garden" } });
    expect((await gateway.request("local", "/api/me/agent-read",
      json("PUT", { agentId: "pilot", seenAt: agents.pilot.lastResponseAt }))).status).toBe(200);
    expect(await get()).toEqual({ thread: orchard });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("keeps focus and thread ownership separate for two users of the same agent", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const alice = await gateway.request("alice", threads, json("POST", { title: "Orchard" }));
    const bob = await gateway.request("bob", threads, json("POST", { title: "Nursery" }));
    expect(alice.status).toBe(201);
    expect(bob.status).toBe(201);
    const { id: orchard } = await alice.json();
    const { id: nursery } = await bob.json();
    const save = (user: "alice" | "bob", thread: string) => gateway.request(user, focus, json("PUT", { agentId: "pilot", thread }));
    const get = async (user: "alice" | "bob") => (await gateway.request(user, focus + "?agentId=pilot")).json();

    expect((await save("alice", orchard)).status).toBe(200);
    expect((await save("bob", nursery)).status).toBe(200);
    expect(await get("alice")).toEqual({ thread: orchard });
    expect(await get("bob")).toEqual({ thread: nursery });
    expect((await save("bob", orchard)).status).toBe(200);
    expect(await get("bob")).toEqual({ thread: null });
    expect(await get("alice")).toEqual({ thread: orchard });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("falls back to Main for closed, deleted and unknown saved threads", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const created = await gateway.request("local", threads, json("POST", { title: "Orchard" }));
    expect(created.status).toBe(201);
    const { id, generation } = await created.json();
    const get = async () => (await gateway.request("local", focus + "?agentId=pilot")).json();
    const save = (thread: string) => gateway.request("local", focus, json("PUT", { agentId: "pilot", thread }));

    expect((await save(id)).status).toBe(200);
    expect(await get()).toEqual({ thread: id });
    expect((await gateway.request("local", threads + "/" + id + "/close", json("POST", { generation }))).status).toBe(200);
    expect(await get()).toEqual({ thread: null });
    expect((await gateway.request("local", threads + "/" + id, { method: "DELETE" })).ok).toBe(true);
    expect(await get()).toEqual({ thread: null });
    expect((await save("unknown-thread")).status).toBe(200);
    expect(await get()).toEqual({ thread: null });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("requires an authenticated caller in multi-user mode and a visible Durable agent", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const get = (user: "local" | "alice" | "carol", agentId: string) =>
      gateway.request(user, focus + "?agentId=" + agentId);
    const save = (user: "local" | "alice" | "carol", body: object) => gateway.request(user, focus, json("PUT", body));

    expect((await get("local", "pilot")).status).toBe(401);
    expect((await save("local", { agentId: "pilot", thread: null })).status).toBe(401);
    expect((await get("carol", "pilot")).status).toBe(404);
    expect((await save("carol", { agentId: "pilot", thread: null })).status).toBe(404);
    expect((await get("alice", "missing")).status).toBe(404);
    expect((await save("alice", { agentId: "missing", thread: null })).status).toBe(404);
    expect((await save("alice", { agentId: "pilot" })).status).toBe(400);
    expect((await save("alice", { agentId: "pilot", thread: 4 })).status).toBe(400);
  } finally {
    await gateway.close();
  }
}, 15_000);
