import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runtimeFixture } from "../test-utils/durable-runtime.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

// ALG-928 Testing Decisions: a Durable personal chat is refused for a user below the level before dispatch,
// including a follow-up into a live run after the level is narrowed. alice is the superadmin, bob a plain user.
const denied = "Your account can't use local CLI runtimes on this gateway. Ask a superadmin.";
const offMessage = 'Agent "pilot" cannot use single-user-only runtime "echo" on a multi-user gateway';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function start(run: Parameters<typeof runtimeFixture>[0]) {
  const gateway = await startDurableTestGateway({
    multiUser: true, extraYaml: "sdk: echo",
    fixtureExtensions: [runtimeFixture(run, { singleUserOnly: true })],
  });
  const setLevel = (level: string) => fs.writeFile(path.join(gateway.home, "cli-runtimes.json"), JSON.stringify({ level, acceptances: [] }));
  return { gateway, setLevel };
}

it("runs a Durable chat for a user at the level and refuses one below it before dispatch", async () => {
  const run = vi.fn(async () => ({ text: "Fixture reply" }));
  const { gateway, setLevel } = await start(run);
  try {
    await setLevel("superadmin");
    const allowed = await gateway.postMessage("alice", "hello", { clientSendId: "alice-1" });
    expect(allowed.status).toBe(202);
    await gateway.waitForIdle("alice");
    expect(run).toHaveBeenCalledTimes(1);

    const refused = await gateway.postMessage("bob", "hello", { clientSendId: "bob-1" });
    expect(refused.status).toBe(500);
    expect(await refused.json()).toEqual({ error: denied });
    expect(run).toHaveBeenCalledTimes(1);

    await setLevel("off");
    const off = await gateway.postMessage("alice", "again", { clientSendId: "alice-2" });
    expect(await off.json()).toEqual({ error: offMessage });
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    await gateway.close();
  }
});

it("refuses a follow-up into a live run once the level is narrowed, and lets the running turn finish", async () => {
  const release = latch();
  const run = vi.fn(async () => { await release.promise; return { text: "Finished" }; });
  const { gateway, setLevel } = await start(run);
  try {
    await setLevel("anyone");
    expect((await gateway.postMessage("bob", "start", { clientSendId: "bob-1" })).status).toBe(202);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await setLevel("superadmin");
    const followUp = await gateway.postMessage("bob", "and also", { clientSendId: "bob-2" });
    expect(followUp.status).toBe(500);
    expect(await followUp.json()).toEqual({ error: denied });
    release.resolve();
    const feed = await gateway.waitForIdle("bob");
    expect(feed.items.filter(({ role }) => role === "assistant")).toEqual([expect.objectContaining({ text: "Finished" })]);
    expect(feed.items.filter(({ role }) => role === "user")).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    await gateway.close();
  }
});

it("refuses a room message from a member below the level that mentions a CLI agent, and nothing is appended", async () => {
  const run = vi.fn(async () => ({ text: "Fixture reply" }));
  const { gateway, setLevel } = await start(run);
  const post = (user: "alice" | "bob", room: string, message: string, clientSendId: string) => gateway.request(user, room + "/messages", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, clientSendId }),
  });
  try {
    await setLevel("superadmin");
    const created = await gateway.request("alice", "/api/chat-projects", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Orchard" }),
    });
    const room = "/api/rooms/" + ((await created.json()) as { id: string }).id;
    const json = (body: object) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await gateway.request("alice", room + "/agents", json({ agentId: "pilot" }))).ok).toBe(true);
    expect((await gateway.request("alice", room + "/members", json({ userId: gateway.accountId("bob") }))).ok).toBe(true);

    const refused = await post("bob", room, "@pilot check the pears", "bob-1");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: denied });
    const plain = await post("bob", room, "anyone seen the pears?", "bob-2");
    expect(plain.status).toBe(200);
    const atLevel = await post("alice", room, "@pilot check the pears", "alice-1");
    expect(atLevel.status).toBe(200);

    const feed = await (await gateway.request("alice", room + "/feed")).json() as { items: { text?: string }[] };
    const texts = feed.items.map(({ text }) => text ?? "");
    expect(texts.some((text) => text.includes("anyone seen the pears?"))).toBe(true);
    expect(texts.some((text) => text.includes("@pilot check the pears"))).toBe(true);
    expect(texts.filter((text) => text.includes("@pilot check the pears"))).toHaveLength(1);
  } finally {
    await gateway.close();
  }
}, 30_000);
