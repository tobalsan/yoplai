import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const focus = "/api/me/agent-focus";
const threads = "/api/agents/pilot/threads";
const json = (method: string, body: object) => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

const linkedAgent = "pilot@studio";
const linkedFocus = focus + "?agentId=pilot%40studio";

async function withFocusPeer(handler: RequestListener, run: (gateway: Awaited<ReturnType<typeof startDurableTestGateway>>) => Promise<void>) {
  const gateway = await startDurableTestGateway();
  const peer = createServer(handler);
  try {
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const { port } = peer.address() as AddressInfo;
    const { getRemoteGatewayStore } = await import("../relay/state.js");
    const links = getRemoteGatewayStore();
    links.save({ name: "studio", url: "http://127.0.0.1:" + port, token: "test-link-bearer" });
    try {
      await run(gateway);
    } finally {
      links.remove("studio");
    }
  } finally {
    const closed = new Promise<void>((resolve) => peer.close(() => resolve()));
    peer.closeAllConnections();
    await closed;
    await gateway.close();
  }
}

it("saves linked focus on the owning gateway using its plain agent ID", async () => {
  const writes: unknown[] = [];
  await withFocusPeer(async (request, response) => {
    if (request.method !== "PUT" || request.url !== focus) {
      response.writeHead(404).end();
      return;
    }
    if (request.headers.authorization !== "Bearer test-link-bearer") {
      response.writeHead(401).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const setting = JSON.parse(body);
    writes.push(setting);
    response.writeHead(setting.thread === "unavailable" ? 503 : 200).end();
  }, async (gateway) => {
    const save = (thread: string | null) => gateway.request("local", focus, json("PUT", { agentId: linkedAgent, thread }));
    const saved = await save("orchard");
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ok: true });
    expect((await save(null)).status).toBe(200);
    expect((await save("unavailable")).status).toBe(502);
    expect(writes).toEqual([
      { agentId: "pilot", thread: "orchard" },
      { agentId: "pilot", thread: null },
      { agentId: "pilot", thread: "unavailable" },
    ]);
  });
}, 15_000);

it("uses the local linked-agent read mark to choose between peer replies and saved focus", async () => {
  const seenAt = 4_102_444_800_000;
  let peerFocus = { thread: "orchard", replies: { main: 0, threads: { orchard: 0, nursery: seenAt } } };
  await withFocusPeer((request, response) => {
    if (request.method !== "GET" || request.url !== focus + "?agentId=pilot&local=1") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(peerFocus));
  }, async (gateway) => {
    const get = async () => {
      const response = await gateway.request("local", linkedFocus);
      expect(response.status).toBe(200);
      return response.json();
    };
    expect((await gateway.request("local", "/api/me/agent-read",
      json("PUT", { agentId: linkedAgent, seenAt }))).status).toBe(200);
    expect(await get()).toEqual({ thread: "orchard" });
    peerFocus.replies.threads.nursery = seenAt + 1;
    expect(await get()).toEqual({ thread: "nursery" });
    peerFocus.replies.main = seenAt + 2;
    expect(await get()).toEqual({ thread: null });
    peerFocus = { thread: "closed-orchard", replies: { main: 0, threads: { orchard: 0, nursery: seenAt } } };
    expect(await get()).toEqual({ thread: null });
  });
}, 15_000);

it("opens Main when a peer has no usable focus response, even if its body stalls", async () => {
  let outcome: "old" | "missing" | "unreachable" | "stalled" = "old";
  await withFocusPeer((request, response) => {
    switch (outcome) {
      case "old":
        response.writeHead(200, { "content-type": "application/json" }).end('{"thread":"orchard"}');
        break;
      case "missing":
        response.writeHead(404).end();
        break;
      case "unreachable":
        request.socket.destroy();
        break;
      case "stalled":
        response.writeHead(200, { "content-type": "application/json" }).write('{"thread":');
        break;
    }
  }, async (gateway) => {
    for (const failure of ["old", "missing", "unreachable", "stalled"] as const) {
      outcome = failure;
      const response = await gateway.request("local", linkedFocus, { signal: AbortSignal.timeout(2_000) });
      expect(response.status, failure).toBe(200);
      expect(await response.json(), failure).toEqual({ thread: null });
    }
  });
}, 15_000);

it("rejects untrusted linked focus reads and writes before contacting the peer", async () => {
  let requests = 0;
  await withFocusPeer((_request, response) => {
    requests++;
    response.writeHead(200).end();
  }, async (gateway) => {
    const headers = { Origin: "https://untrusted.test" };
    expect((await gateway.request("local", linkedFocus, { headers })).status).toBe(404);
    const save = json("PUT", { agentId: linkedAgent, thread: "orchard" });
    expect((await gateway.request("local", focus, { ...save, headers: { ...save.headers, ...headers } })).status).toBe(404);
    expect(requests).toBe(0);
  });
}, 15_000);

it("shares saved focus and open-thread replies only with trusted local-mode requests", async () => {
  const gateway = await startDurableTestGateway();
  const localFocus = focus + "?agentId=pilot";
  const get = async (query = "", headers?: Record<string, string>) => {
    const response = await gateway.request("local", localFocus + query, { headers });
    expect(response.status).toBe(200);
    return response.json();
  };
  const create = async (title: string) => {
    const response = await gateway.request("local", threads, json("POST", { title }));
    expect(response.status).toBe(201);
    return response.json() as Promise<{ id: string; generation: number }>;
  };
  try {
    const orchard = await create("Orchard");
    const nursery = await create("Nursery");
    expect((await gateway.request("local", focus, json("PUT", { agentId: "pilot", thread: orchard.id }))).status).toBe(200);
    expect(await get()).toEqual({ thread: orchard.id });
    gateway.script("The nursery has three beds.");
    expect((await gateway.send("local", "Check the nursery.", {
      sessionId: "thread:" + nursery.id, clientSendId: "nursery",
    })).status).toBe(202);
    const { agents } = await (await gateway.request("local", "/api/me/agent-activity")).json();
    expect(agents.pilot).toMatchObject({ unread: true, threadReply: { thread: "Nursery" } });

    expect(await get("&local=1")).toEqual({
      thread: orchard.id,
      replies: { main: 0, threads: { [orchard.id]: 0, [nursery.id]: agents.pilot.lastResponseAt } },
    });
    expect(await get()).toEqual({ thread: nursery.id });
    expect(await get("&local=1", { Origin: "https://untrusted.test" })).toEqual({ thread: nursery.id });
    expect(await get("&local=1", { "X-Forwarded-For": "192.0.2.1" })).toEqual({ thread: nursery.id });
    expect((await gateway.request("local", threads + "/" + orchard.id + "/close",
      json("POST", { generation: orchard.generation }))).status).toBe(200);
    expect(await get("&local=1")).toEqual({
      thread: null,
      replies: { main: 0, threads: { [nursery.id]: agents.pilot.lastResponseAt } },
    });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("shares saved focus through a reverse proxy with a verified bearer and no browser credentials", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  const localFocus = focus + "?agentId=pilot";
  try {
    const key = await gateway.request("alice", "/api/auth/api-key/create", json("POST", { name: "linked device" }));
    expect(key.status).toBe(200);
    const { key: token } = await key.json();
    const created = await gateway.request("alice", threads, json("POST", { title: "Orchard" }));
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const authorization = { Authorization: `Bearer ${token}` };
    const save = json("PUT", { agentId: "pilot", thread: id });
    const forwarded = { "X-Forwarded-For": "192.0.2.1" };
    expect((await gateway.request("local", focus, { ...save, headers: { ...save.headers, ...forwarded, ...authorization } })).status).toBe(200);

    const get = async (user: "local" | "alice", headers: Record<string, string>, query = "&local=1") => {
      const response = await gateway.request(user, localFocus + query, { headers: { ...forwarded, ...headers } });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await get("local", authorization)).toEqual({ thread: id, replies: { main: 0, threads: { [id]: 0 } } });
    expect(await get("local", { ...authorization, Origin: "https://untrusted.test" })).toEqual({ thread: id });
    expect(await get("local", { ...authorization, "Sec-Fetch-Site": "same-origin" })).toEqual({ thread: id });
    expect(await get("alice", authorization)).toEqual({ thread: id });
    expect(await get("alice", {})).toEqual({ thread: id });
    expect(await get("local", authorization, "")).toEqual({ thread: id });
  } finally {
    await gateway.close();
  }
}, 15_000);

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
    gateway.script("The orchard has six trees.");
    expect((await gateway.send("local", "Check the orchard.", {
      sessionId: `thread:${id}`, clientSendId: "orchard",
    })).status).toBe(202);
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

const scout = { id: "scout", model: { provider: "faux", model: "fixture" } };

it("loads focus files saved before timestamps and ignores them for last focus", async () => {
  const gateway = await startDurableTestGateway();
  try {
    await fs.writeFile(path.join(gateway.home, "agent-focus.json"), JSON.stringify({ pilot: { thread: "old" } }));
    expect(await (await gateway.request("local", focus + "?agentId=pilot")).json()).toEqual({ thread: null });
    expect(await (await gateway.request("local", focus)).json()).toEqual({ agentId: null, thread: null });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("returns the newest focused agent with its open thread, skipping unavailable agents", async () => {
  const gateway = await startDurableTestGateway({ additionalAgents: [scout] });
  try {
    const created = await gateway.request("local", threads, json("POST", { title: "Orchard" }));
    const { id, generation } = await created.json();
    const save = (agentId: string, thread: string | null) => gateway.request("local", focus, json("PUT", { agentId, thread }));
    const last = async () => (await gateway.request("local", focus)).json();
    expect(await last()).toEqual({ agentId: null, thread: null });

    expect((await save("scout", null)).status).toBe(200);
    expect((await save("pilot", id)).status).toBe(200);
    expect(await last()).toEqual({ agentId: "pilot", thread: id });
    expect((await gateway.request("local", threads + "/" + id + "/close", json("POST", { generation }))).status).toBe(200);
    expect(await last()).toEqual({ agentId: "pilot", thread: null });

    const file = path.join(gateway.home, "agent-focus.json");
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...saved, ghost: { thread: null, at: Date.now() + 10_000 } }));
    expect(await last()).toEqual({ agentId: "pilot", thread: null });

    await fs.writeFile(file, JSON.stringify({ ...saved, pilot: { thread: null, at: 1 } }));
    expect(await last()).toEqual({ agentId: "scout", thread: null });

    await gateway.setDurableMode("local", false);
    expect(await last()).toEqual({ agentId: null, thread: null });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("orders focus saves made in the same millisecond by write", async () => {
  const gateway = await startDurableTestGateway({ additionalAgents: [scout] });
  const now = vi.spyOn(Date, "now");
  try {
    const save = async (agentId: string) => expect((await gateway.request("local", focus, json("PUT", { agentId, thread: null }))).status).toBe(200);
    const last = async () => (await (await gateway.request("local", focus)).json()).agentId;
    now.mockReturnValue(Date.UTC(2026, 10, 30, 12));
    await save("scout");
    await save("pilot");
    expect(await last()).toBe("pilot");
    await save("scout");
    expect(await last()).toBe("scout");
  } finally {
    now.mockRestore();
    await gateway.close();
  }
});

it("keeps last focus separate per user and skips agents the user cannot see", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const last = (user: "local" | "alice" | "bob" | "carol") => gateway.request(user, focus);
    expect((await last("local")).status).toBe(401);
    expect((await gateway.request("alice", focus, json("PUT", { agentId: "pilot", thread: null }))).status).toBe(200);
    expect(await (await last("alice")).json()).toEqual({ agentId: "pilot", thread: null });
    expect(await (await last("bob")).json()).toEqual({ agentId: null, thread: null });
    expect(await (await last("carol")).json()).toEqual({ agentId: null, thread: null });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("remembers a linked agent as the last focus and reads its open thread from the peer", async () => {
  let peerFocus: { thread: string; replies: { main: number; threads: Record<string, number> } } =
    { thread: "orchard", replies: { main: 0, threads: { orchard: 0 } } };
  await withFocusPeer(async (request, response) => {
    if (request.method === "PUT") {
      response.writeHead(200).end();
    } else if (request.url === focus + "?agentId=pilot&local=1") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(peerFocus));
    } else {
      response.writeHead(404).end();
    }
  }, async (gateway) => {
    const last = async () => (await gateway.request("local", focus)).json();
    expect(await last()).toEqual({ agentId: null, thread: null });
    expect((await gateway.request("local", focus, json("PUT", { agentId: linkedAgent, thread: "orchard" }))).status).toBe(200);
    expect(await last()).toEqual({ agentId: linkedAgent, thread: "orchard" });
    peerFocus = { thread: "orchard", replies: { main: 0, threads: {} } };
    expect(await last()).toEqual({ agentId: linkedAgent, thread: null });
    const untrusted = await gateway.request("local", focus, { headers: { Origin: "https://untrusted.test" } });
    expect(await untrusted.json()).toEqual({ agentId: null, thread: null });
  });
}, 15_000);
