import { parseDeviceLinkMessage } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const picker = "/api/rooms/borrowable-avatar?agent=iris%40ridge&v=1-2-3";
const json = (method: string, value: unknown): RequestInit => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
});

/** Alice's device link to a lending gateway "ridge" that answers `room_avatar` with `reply`. */
async function lenderLink(gateway: Gateway, reply: () => unknown, iris: { avatar?: string; avatarVersion?: string } = { avatarVersion: "1-2-3" }) {
  const asked: unknown[] = [];
  const link = gateway.roomPeers.connect({
    key: "ridge#1", name: "ridge", userId: gateway.accountId("alice"),
    agents: [{ id: "iris", name: "Iris", ...iris }],
  }, (text) => {
    const message = parseDeviceLinkMessage(text);
    if (message?.type !== "room" || message.payload.kind !== "frame") return true;
    const { frame } = message.payload;
    if (frame.op === "room_attach") {
      const { roomId, agent, generation } = frame as unknown as { roomId: string; agent: string; generation: number };
      queueMicrotask(() => link.receive({ type: "room", payload: { kind: "frame", frame: { op: "room_ready", roomId, agent, generation, seq: 0 } } }));
    }
    if (!message.requestId) return true;
    asked.push(frame);
    queueMicrotask(() => {
      if (frame.op === "room_avatar") {
        try { link.receive({ type: "room", requestId: message.requestId, payload: { kind: "result", value: reply() } }); }
        catch (error) { link.receive({ type: "room", requestId: message.requestId, payload: { kind: "error", error: String(error) } }); }
      } else link.receive({ type: "room", requestId: message.requestId, payload: { kind: "result", value: true } });
    });
    return true;
  });
  return { asked, link };
}

const image = () => ({ mime: "image/png", version: "1-2-3", data: pixel.toString("base64") });

async function roomWithIris(gateway: Gateway) {
  const creation = await gateway.request("alice", "/api/rooms", json("POST", { name: "Beds", agentIds: ["iris@ridge"] }));
  expect(creation.status).toBe(201);
  const { id } = await creation.json() as { id: string };
  return { id, avatar: `/api/rooms/${id}/agent-avatar?agent=iris%40ridge&v=1-2-3` };
}

async function expectNoImage(response: Response) {
  expect(response.status).not.toBe(200);
  expect(response.headers.get("content-type")).not.toMatch(/^image\//);
}

it("serves a lent agent's avatar to the user who owns the link, with cache and safety headers", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { asked } = await lenderLink(gateway, image);
    const response = await gateway.request("alice", picker);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(pixel);
    expect(Object.fromEntries(["content-type", "x-content-type-options", "content-security-policy", "cache-control"]
      .map((name) => [name, response.headers.get(name)]))).toEqual({
      "content-type": "image/png", "x-content-type-options": "nosniff", "content-security-policy": "sandbox",
      "cache-control": "private, max-age=3600",
    });
    expect(response.headers.get("vary")).toMatch(/Cookie, Authorization/);
    expect(asked).toContainEqual({ op: "room_avatar", agent: "iris" });
  } finally { await gateway.close(); }
}, 30_000);

it("gives another user no image on the picker route", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    await lenderLink(gateway, image);
    await expectNoImage(await gateway.request("bob", picker));
  } finally { await gateway.close(); }
}, 30_000);

it("answers 404 with no-store when the lender is offline, or replies with something that is not a small image", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const offline = await gateway.request("alice", picker);
    expect([offline.status, offline.headers.get("cache-control")]).toEqual([404, "no-store"]);

    let reply: unknown = { mime: "text/html", version: "1-2-3", data: Buffer.from("<script>1</script>").toString("base64") };
    await lenderLink(gateway, () => reply);
    for (reply of [
      reply,
      { mime: "image/png", version: "1-2-3", data: Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64") },
      { mime: "image/png", version: "1-2-3" },
      "oops",
    ]) {
      const response = await gateway.request("alice", picker);
      expect([response.status, response.headers.get("cache-control")]).toEqual([404, "no-store"]);
    }
  } finally { await gateway.close(); }
}, 30_000);

it("answers 404 for an agent the link does not advertise", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { asked } = await lenderLink(gateway, image);
    for (const agent of ["fox%40ridge", "iris", "iris%40other"]) {
      const response = await gateway.request("alice", `/api/rooms/borrowable-avatar?agent=${agent}&v=1`);
      expect([response.status, response.headers.get("cache-control")]).toEqual([404, "no-store"]);
    }
    expect(asked).toEqual([]);
  } finally { await gateway.close(); }
}, 30_000);

it("lists a borrowed agent's avatar as a room URL, and shows the image to its readers only", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    await lenderLink(gateway, image);
    const { id, avatar } = await roomWithIris(gateway);
    await vi.waitFor(async () => expect(((await (await gateway.request("alice", "/api/rooms/" + id)).json()) as { agents: unknown[] }).agents).toHaveLength(1));
    const detail = await (await gateway.request("alice", "/api/rooms/" + id)).json() as { agents: unknown[] };
    expect(detail.agents).toEqual([{ id: "iris@ridge", name: "Iris", avatar, borrowed: true }]);

    const owner = await gateway.request("alice", avatar);
    expect(owner.status).toBe(200);
    expect(Buffer.from(await owner.arrayBuffer())).toEqual(pixel);
    expect(owner.headers.get("cache-control")).toBe("private, max-age=3600");

    await expectNoImage(await gateway.request("bob", avatar));

    const shared = await gateway.request("alice", `/api/rooms/${id}/sharing`,
      json("PATCH", { shares: [{ kind: "user", id: gateway.accountId("bob"), mode: "read" }] }));
    expect(shared.status).toBe(200);
    const reader = await gateway.request("bob", avatar);
    expect(reader.status).toBe(200);
    expect(Buffer.from(await reader.arrayBuffer())).toEqual(pixel);
  } finally { await gateway.close(); }
}, 30_000);

it("answers 404 on the room route for an agent that is not a borrowed member of the room", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { asked } = await lenderLink(gateway, image);
    const { id } = await roomWithIris(gateway);
    asked.length = 0;
    for (const agent of ["pilot", "fox%40ridge", "iris"]) {
      const response = await gateway.request("alice", `/api/rooms/${id}/agent-avatar?agent=${agent}&v=1`);
      expect([response.status, response.headers.get("cache-control")]).toEqual([404, "no-store"]);
    }
    expect(asked).toEqual([]);
  } finally { await gateway.close(); }
}, 30_000);

it("keeps showing the inline image of a lender that is not upgraded", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const inline = `data:image/png;base64,${pixel.toString("base64")}`;
    const { asked } = await lenderLink(gateway, image, { avatar: inline });
    const offered = await (await gateway.request("alice", "/api/rooms/borrowable-agents")).json();
    expect(offered).toEqual({ items: [{ id: "iris@ridge", name: "Iris", avatar: inline }] });
    const { id } = await roomWithIris(gateway);
    await vi.waitFor(async () => expect(((await (await gateway.request("alice", "/api/rooms/" + id)).json()) as { agents: unknown[] }).agents).toHaveLength(1));
    const detail = await (await gateway.request("alice", "/api/rooms/" + id)).json() as { agents: unknown[] };
    expect(detail.agents).toEqual([{ id: "iris@ridge", name: "Iris", avatar: inline, borrowed: true }]);
    expect(asked).not.toContainEqual(expect.objectContaining({ op: "room_avatar" }));
  } finally { await gateway.close(); }
}, 30_000);
