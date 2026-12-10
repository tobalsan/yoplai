import type { FeedWindow } from "@yoplai/shared";
import { expect, it, vi } from "vitest";
import { crashFixture, enableDurable, json, post, send } from "../test-utils/durable-crash.js";

const feed = "/api/agents/pilot/feed";

it("resumes an interrupted thread and retains its dashboard and feed after a killed gateway", async () => {
  const fixture = await crashFixture();
  try {
    const original = await fixture.start("stream");
    await enableDurable(original);
    const threads = "/api/agents/pilot/threads";
    const created = await original.request(threads, post("POST", { dashboardId: "orchard/board" }));
    expect(created.status).toBe(201);
    const thread = await created.json() as { id: string };
    const threadFeed = feed + "?thread=" + thread.id;
    const accepted = await original.request("/api/agents/pilot/messages", post("POST", {
      message: "Account for the orchard.", clientSendId: "thread-crash", sessionId: "thread:" + thread.id,
    }));
    expect(accepted.status).toBe(202);
    await vi.waitFor(async () => {
      expect((await json<FeedWindow>(await original.request(threadFeed))).live?.text).toContain("An unfinished");
    }, { timeout: 5000 });
    expect(await original.kill()).toEqual([null, "SIGKILL"]);

    const recovered = await fixture.start("resume");
    await vi.waitFor(async () => {
      expect(await fixture.read("model-resume.jsonl")).toContain("Account for the orchard.");
    }, { timeout: 5000 });
    expect(await json(await recovered.request(threads))).toMatchObject([{
      id: thread.id, dashboardId: "orchard/board", closed: false, generation: 1,
    }]);
    await vi.waitFor(async () => {
      const window = await json<FeedWindow>(await recovered.request(threadFeed));
      expect(window.live).toBeNull();
      expect(window.items.map(({ text }) => text)).toEqual([
        "Account for the orchard.", "The greenhouse is accounted for.",
      ]);
    });
    expect((await json<FeedWindow>(await recovered.request(feed))).items).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 45_000);



it("remembers a native session after a crash and never replays its interrupted input", async () => {
  const fixture = await crashFixture();
  const calls = async () => (await fixture.read("runtime-calls.jsonl")).trim().split("\n").map((line) => JSON.parse(line));
  try {
    const original = await fixture.start("runtime-hold");
    await enableDurable(original);
    expect((await send(original, "Open the orchard.", "open-orchard")).status).toBe(202);
    await vi.waitFor(async () => expect((await json<FeedWindow>(await original.request(feed))).items.at(-1))
      .toMatchObject({ role: "assistant", text: "New orchard session." }));
    expect((await send(original, "Hold before replying.", "hold-runtime")).status).toBe(202);
    await vi.waitFor(async () => expect(await calls()).toHaveLength(2));
    expect(await original.kill()).toEqual([null, "SIGKILL"]);

    const recovered = await fixture.start("runtime-resume");
    await vi.waitFor(async () => {
      const window = await json<FeedWindow>(await recovered.request(feed));
      expect(window.live).toBeNull();
      expect(window.items.at(-1)).toMatchObject({ role: "failure", text: "Something went wrong, please try again." });
    }, { timeout: 5000 });
    expect(await calls()).toHaveLength(2);
    expect((await send(recovered, "Count the trees.", "after-crash")).status).toBe(202);
    await vi.waitFor(async () => expect((await json<FeedWindow>(await recovered.request(feed))).items.at(-1))
      .toMatchObject({ role: "assistant", text: "Resumed orchard session." }));
    expect(await calls()).toEqual([
      { message: "[from Local user via web]\nOpen the orchard." },
      { message: "[from Local user via web]\nHold before replying.", saved: { id: "orchard-session" } },
      { message: "[previous reply failed: model error]\n\n[from Local user via web]\nCount the trees.", saved: { id: "orchard-session" } },
    ]);
  } finally {
    await fixture.close();
  }
}, 30_000);

it("starts from the new runtime input after a Pi request was interrupted before any output", async () => {
  const fixture = await crashFixture();
  try {
    const original = await fixture.start("pi-no-output");
    await enableDurable(original);
    expect((await send(original, "Run this only in Pi.", "pi-interrupted")).status).toBe(202);
    await vi.waitFor(async () => expect(await fixture.read("pi-request-ready.txt")).toBe("ready"));
    expect(await original.kill()).toEqual([null, "SIGKILL"]);

    const recovered = await fixture.start("runtime-resume");
    await vi.waitFor(async () => {
      const window = await json<FeedWindow>(await recovered.request(feed));
      expect(window.items.map(({ role }) => role)).toEqual(["user", "failure"]);
    });
    expect(await fixture.exists("runtime-calls.jsonl")).toBe(false);
    expect((await send(recovered, "Start a native session.", "runtime-after-pi")).status).toBe(202);
    await vi.waitFor(async () => expect((await json<FeedWindow>(await recovered.request(feed))).items.at(-1))
      .toMatchObject({ role: "assistant", text: "New orchard session." }));
    expect(JSON.parse((await fixture.read("runtime-calls.jsonl")).trim())).toEqual({
      message: "[from Local user via web]\nStart a native session.",
    });
  } finally {
    await fixture.close();
  }
}, 30_000);

it("does not send an interrupted runtime request to Pi after an SDK switch", async () => {
  const fixture = await crashFixture();
  try {
    const original = await fixture.start("runtime-hold-switch");
    await enableDurable(original);
    expect((await send(original, "Hold before replying.", "runtime-to-pi")).status).toBe(202);
    await vi.waitFor(async () => expect(await fixture.read("runtime-calls.jsonl")).toContain("Hold before replying."));
    expect(await original.kill()).toEqual([null, "SIGKILL"]);

    const recovered = await fixture.start("pi-after-runtime");
    await vi.waitFor(async () => {
      const window = await json<FeedWindow>(await recovered.request(feed));
      expect(window.items.at(-1)).toMatchObject({ role: "failure", text: "Something went wrong, please try again." });
    }, { timeout: 5000 });
    expect(await fixture.exists("model-pi-after-runtime.jsonl")).toBe(false);
    expect((await send(recovered, "Send a new command in Pi.", "new-pi-command")).status).toBe(202);
    await vi.waitFor(async () => expect((await json<FeedWindow>(await recovered.request(feed))).items.at(-1))
      .toMatchObject({ role: "assistant", text: "The greenhouse is accounted for." }));
  } finally {
    await fixture.close();
  }
}, 30_000);
