import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { durableStorePath } from "../durable/store-path.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
type Row = { sessionId: string; readOnly?: boolean; title?: string; messageCount: number; firstUserMessage: string; archived: number | null };

const modes = [
  { name: "single-user", multiUser: false, owner: "local" as const, other: undefined },
  { name: "multi-user", multiUser: true, owner: "alice" as const, other: "bob" as const },
];

async function createThread(gateway: Gateway, user: "local" | "alice") {
  const response = await gateway.request(user, "/api/agents/pilot/threads", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
  expect(response.status).toBe(201);
  return (await response.json() as { id: string }).id;
}

async function rows(gateway: Gateway, user: "local" | "alice" | "bob") {
  const response = await gateway.request(user, "/api/agents/sessions");
  expect(response.status).toBe(200);
  return (await response.json() as { items: Row[] }).items;
}

const historyOf = (gateway: Gateway, user: "local" | "alice" | "bob", sessionId: string) =>
  gateway.request(user, "/api/agents/pilot/history?view=simple&sessionId=" + encodeURIComponent(sessionId));

it.each(modes)("keeps Durable Main and a private thread readable and read-only after rollback ($name)", async ({ multiUser, owner, other }) => {
  const gateway = await startDurableTestGateway({ multiUser, legacyAnswer: "Legacy reply" });
  try {
    expect((await gateway.send(owner, "Check the seedlings.", { clientSendId: "c1" })).status).toBe(202);
    const threadId = await createThread(gateway, owner);
    gateway.script("The beds are watered.");
    expect((await gateway.send(owner, "Water the beds.", { sessionId: "thread:" + threadId, clientSendId: "c2" })).status).toBe(202);
    for (const user of other ? [owner, other] as const : [owner] as const) await gateway.setDurableMode(user, false);

    const main = await (await historyOf(gateway, owner, "durable-main")).json();
    expect(main).toMatchObject({ sessionId: "durable-main", isStreaming: false, activeTurn: null });
    expect(main.messages.map((message: { role: string; content: string }) => [message.role, message.content])).toEqual([
      ["user", "Check the seedlings."], ["assistant", "The seedlings are ready."],
    ]);
    const thread = await (await historyOf(gateway, owner, "thread:" + threadId)).json();
    expect(thread.messages.map((message: { role: string; content: string }) => [message.role, message.content])).toEqual([
      ["user", "Water the beds."], ["assistant", "The beds are watered."],
    ]);

    const listed = await rows(gateway, owner);
    expect(listed.filter(({ readOnly }) => readOnly).map(({ sessionId }) => sessionId).sort())
      .toEqual(["durable-main", "thread:" + threadId].sort());
    expect(listed.find(({ sessionId }) => sessionId === "durable-main")).toMatchObject({
      title: "Durable chat (read-only)", messageCount: 2, firstUserMessage: "Check the seedlings.", archived: null,
    });
    if (other) {
      expect(await rows(gateway, other)).toEqual([]);
      expect(await (await historyOf(gateway, other, "durable-main")).json()).toMatchObject({ messages: [] });
      expect(await (await historyOf(gateway, other, "thread:" + threadId)).json()).toMatchObject({ messages: [] });
    }

    // Sends to the read-only chats are rejected and never become legacy sessions.
    expect((await gateway.postMessage(owner, "Hello?", { sessionId: "durable-main", clientSendId: "c3" })).status).toBe(409);
    expect((await gateway.postMessage(owner, "Hello?", { sessionId: "durable-main" })).status).toBe(409);
    expect((await gateway.postMessage(owner, "Hello?", { sessionId: "thread:" + threadId, clientSendId: "c4" })).status).toBe(404);
    const socket = await gateway.send(owner, "Hello?", { sessionId: "durable-main", clientSendId: "c5" }, "ws");
    await vi.waitFor(() => expect(socket.events).toContainEqual(expect.objectContaining({ type: "error", code: "send_rejected" })));
    const after = await rows(gateway, owner);
    expect(after.filter(({ readOnly }) => !readOnly)).toEqual([]);
    expect(gateway.callCount()).toBe(2);

    // The same transcript is back when the setting is on again.
    await gateway.setDurableMode(owner, true);
    const again = await (await historyOf(gateway, owner, "durable-main")).json();
    expect(again.messages.map((message: { content: string }) => message.content)).toEqual(["Check the seedlings.", "The seedlings are ready."]);
  } finally {
    await gateway.close();
  }
}, 30_000);

it.each(modes)("lists a private thread when it is the user's only Durable transcript ($name)", async ({ multiUser, owner }) => {
  const gateway = await startDurableTestGateway({ multiUser });
  try {
    const threadId = await createThread(gateway, owner);
    expect((await gateway.send(owner, "Water the beds.", { sessionId: "thread:" + threadId, clientSendId: "c1" })).status).toBe(202);
    await gateway.setDurableMode(owner, false);
    expect((await rows(gateway, owner)).map(({ sessionId, readOnly }) => [sessionId, readOnly])).toEqual([["thread:" + threadId, true]]);
    expect(await (await historyOf(gateway, owner, "durable-main")).json()).toMatchObject({ messages: [] });
    const thread = await (await historyOf(gateway, owner, "thread:" + threadId)).json();
    expect(thread.messages.map((message: { content: string }) => message.content)).toEqual(["Water the beds.", "The seedlings are ready."]);
  } finally {
    await gateway.close();
  }
}, 30_000);

it.each(modes)("creates no Durable store for an agent nobody used with Durable ($name)", async ({ multiUser, owner }) => {
  const gateway = await startDurableTestGateway({ multiUser, enableDurableMode: false });
  try {
    expect(await rows(gateway, owner)).toEqual([]);
    expect(await (await historyOf(gateway, owner, "durable-main")).json()).toMatchObject({ messages: [] });
    expect(await (await historyOf(gateway, owner, "thread:missing")).json()).toMatchObject({ messages: [] });
    await expect(fs.stat(durableStorePath(gateway.home, "pilot"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await gateway.close();
  }
}, 30_000);
