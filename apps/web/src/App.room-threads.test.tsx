// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import App from "./App";
import { resetCapabilitiesForTests } from "./lib/capabilities";

let root: HTMLElement;
let dispose: (() => void) | undefined;
const path = "/api/rooms/orchard";
const room = { id: "orchard", name: "Orchard", role: "owner", ownerUserId: "local",
  owner: { id: "local", name: "You" }, people: [], shares: [], agents: [{ id: "pilot", name: "Pilot" }] };
const feed = { items: [], hasBefore: false, hasAfter: false, live: null, roomRuns: [], roomQueued: [] };
const now = Date.now();
const thread = (id: string, patch: object = {}) => ({
  id, title: "Pear count " + id, preview: "Twelve crates", createdAt: now - 5000, lastActivityAt: now - 1000, closed: false,
  generation: 1, startedBy: { id: "local", name: "You" }, working: false, replyCount: 0, participants: [], workingAgents: [], ...patch,
});

class Socket {
  static OPEN = 1;
  static CONNECTING = 0;
  static sockets: Socket[] = [];
  readyState = 0;
  requests: unknown[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    Socket.sockets.push(this);
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  send(data: string) { this.requests.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  frame(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

function routes(handler?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const custom = handler?.(url, init);
    if (custom) return custom;
    if (url === "/api/capabilities") return Response.json({ multiUser: false, extensions: {}, agents: [], version: 2 });
    if (url === "/api/me/durable-mode") return Response.json({ enabled: true });
    if (url === "/api/me/sidebar-order") return Response.json({ agentIds: [] });
    if (url === "/api/me/agent-activity") return Response.json({ agents: {} });
    if (url === "/api/relay/gateways") return Response.json({ gateways: [] });
    if (url === "/api/rooms") return Response.json({ items: [{ ...room, pinned: false, unread: false, working: false }] });
    if (url === path) return Response.json(room);
    if (url === path + "/threads") return Response.json({ items: [] });
    if (url.startsWith(path + "/feed?")) return Response.json(feed);
    return Response.json([]);
  }));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  Socket.sockets = [];
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("scrollTo", vi.fn());
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
  history.replaceState({}, "", "/rooms/orchard");
  root = document.body.appendChild(document.createElement("div"));
});

afterEach(() => {
  vi.useRealTimers();
  dispose?.();
  root.remove();
  resetCapabilitiesForTests();
  vi.unstubAllGlobals();
});

it("shows the Room tab, open thread tabs, + and a Threads popup of closed threads", async () => {
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [
      thread("th_2", { title: "Crate sizes", createdAt: now - 2000 }),
      thread("th_1", { title: "Pear count", createdAt: now - 9000 }),
      thread("th_0", { title: "Old orchard map", closed: true, preview: "Filed in the room files" }),
    ] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const tabs = within(await page.findByRole("tablist", { name: "Room and threads" }));
  await tabs.findByRole("tab", { name: "Pear count" });
  expect(tabs.getAllByRole("tab").map((tab) => tab.textContent?.trim())).toEqual(["Room", "Pear count", "Crate sizes"]);
  expect(tabs.getByRole("tab", { name: "Room" }).getAttribute("aria-selected")).toBe("true");
  expect(page.getByRole("button", { name: "New thread" })).toBeTruthy();
  fireEvent.click(page.getByRole("button", { name: /Threads/ }));
  const popup = within(await page.findByRole("menu", { name: "Closed threads" }));
  expect(popup.getByText("Old orchard map")).toBeTruthy();
  expect(popup.queryByText("Crate sizes")).toBeNull();
  expect(popup.queryByRole("button", { name: /^Delete/ })).toBeNull();
});

const body = (init?: RequestInit) => JSON.parse(String(init?.body ?? "null"));
const watch = (threadId?: string) => Socket.sockets.find((socket) => socket.requests.some((request) => {
  const frame = request as { type?: string; roomId?: string; threadId?: string };
  return frame.type === "subscribeRoomFeed" && frame.roomId === "orchard" && frame.threadId === threadId;
}));
const person = { id: "r_1", role: "user", sender: "Morgan", senderId: "local", timestamp: now - 9000, text: "How many pear crates did we pick?" };
const answer = { id: "r_2", role: "assistant", sender: "Pilot", timestamp: now - 8000, text: "Twelve crates.", toolCallCount: 0 };

it("starts a thread from + on the first send, then posts the message into it", async () => {
  const calls: { url: string; body: unknown }[] = [];
  const created = thread("th_9", { title: "Which orchard first?" });
  let listed: object[] = [];
  routes((url, init) => {
    if (url === path + "/threads" && !init?.method) return Response.json({ items: listed });
    if (init?.method === "POST" && url.startsWith(path + "/threads")) {
      calls.push({ url, body: body(init) });
      if (url === path + "/threads") { listed = [created]; return Response.json(created, { status: 201 }); }
      return Response.json({ id: "t_1", seq: 1, duplicate: false });
    }
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  fireEvent.click(await page.findByRole("button", { name: "New thread" }));
  expect(page.getByRole("tab", { name: "Draft" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.input(page.getByRole("combobox", { name: "Message" }), { target: { value: "Which orchard first?" } });
  fireEvent.click(page.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(page.getByRole("tab", { name: "Which orchard first?" }).getAttribute("aria-selected")).toBe("true"));
  expect(calls).toEqual([
    { url: path + "/threads", body: {} },
    { url: path + "/threads/th_9/messages", body: { clientSendId: expect.any(String), message: "Which orchard first?" } },
  ]);
  await waitFor(() => expect(location.search).toBe("?thread=th_9"));
  expect(page.queryByRole("tab", { name: "Draft" })).toBeNull();
});

it("opens a thread from a person's and from an agent's message and shows the source above the thread feed", async () => {
  const posts: unknown[] = [];
  let listed: object[] = [];
  routes((url, init) => {
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [person, answer] });
    if (url === path + "/threads" && !init?.method) return Response.json({ items: listed });
    if (url === path + "/threads" && init?.method === "POST") {
      posts.push(body(init));
      const source = body(init).messageId === "r_1" ? person : answer;
      const created = thread("th_" + source.id, { title: source.text, fork: { messageId: source.id, authorName: source.sender, text: source.text } });
      listed = [created];
      return Response.json(created, { status: 201 });
    }
    if (url.startsWith(path + "/threads/th_r_")) return Response.json({ ...feed, items: [] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByText("Twelve crates.");
  const replies = page.getAllByRole("button", { name: "Reply in thread" });
  expect(replies).toHaveLength(2);
  fireEvent.click(replies[0]!);
  const fork = within(await page.findByRole("group", { name: "Thread opened from Morgan’s message" }));
  expect(fork.getByText("How many pear crates did we pick?")).toBeTruthy();
  expect(posts).toEqual([{ messageId: "r_1" }]);
  expect(page.queryByRole("button", { name: "Reply in thread" })).toBeNull();
  await waitFor(() => expect(location.search).toBe("?thread=th_r_1"));
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining(path + "/threads/th_r_1/feed?"), expect.anything());

  fireEvent.click(page.getByRole("tab", { name: "Room" }));
  await page.findByText("Twelve crates.");
  const answerReply = page.getAllByRole("button", { name: "Reply in thread" });
  expect(answerReply).toHaveLength(1);
  fireEvent.click(answerReply[0]!);
  expect(await page.findByRole("group", { name: "Thread opened from Pilot’s message" })).toBeTruthy();
  expect(posts).toEqual([{ messageId: "r_1" }, { messageId: "r_2" }]);
});

it("shows a thread link under the source message and opens, or reopens, the thread from it", async () => {
  let closed = false;
  const link = () => thread("th_7", {
    title: "Crate sizes", closed, replyCount: 3, lastReplyAt: now - 60_000, working: !closed, generation: closed ? 2 : 1,
    workingAgents: closed ? [] : [{ id: "pilot", name: "Pilot" }],
    participants: [{ id: "pilot", name: "Pilot", kind: "agent" }, { id: "local", name: "Morgan", kind: "user" }],
    fork: { messageId: "r_2", authorName: "Pilot", text: answer.text },
  });
  const requests: string[] = [];
  routes((url, init) => {
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [person, answer] });
    if (url === path + "/threads" && !init?.method) return Response.json({ items: [link()] });
    if (url === path + "/threads/th_7/reopen") { closed = false; requests.push("reopen"); return Response.json(link()); }
    if (url.startsWith(path + "/threads/th_7/feed?")) return Response.json({ ...feed, items: [] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const open = await page.findByRole("button", { name: "3 replies in thread. Open thread" });
  expect(open.textContent).toContain("Pilot is working");
  // Only the message without a thread keeps the Reply in thread button.
  expect(page.getAllByRole("button", { name: "Reply in thread" })).toHaveLength(1);
  fireEvent.click(open);
  await waitFor(() => expect(page.getByRole("tab", { name: "Crate sizes" }).getAttribute("aria-selected")).toBe("true"));
  expect(page.queryByRole("button", { name: "Reply in thread" })).toBeNull();
  expect(requests).toEqual([]);

  closed = true;
  fireEvent.click(page.getByRole("tab", { name: "Room" }));
  fireEvent(window, new Event("focus"));
  const reopen = await page.findByRole("button", { name: "3 replies in thread, closed. Reopen" });
  expect(reopen.textContent).toContain("Closed · Last reply");
  fireEvent.click(reopen);
  await waitFor(() => expect(requests).toEqual(["reopen"]));
  await waitFor(() => expect(page.getByRole("tab", { name: "Crate sizes" }).getAttribute("aria-selected")).toBe("true"));
});

it("shows the weekday of a recent thread reply", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 17, 12));
  routes((url) => {
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [answer] });
    if (url === path + "/threads") return Response.json({ items: [thread("th_7", {
      replyCount: 4, lastReplyAt: new Date(2026, 11, 14, 12).getTime(),
      fork: { messageId: answer.id, authorName: answer.sender, text: answer.text },
    })] });
  });
  dispose = render(() => <App />, root);
  const link = await within(root).findByRole("button", { name: "4 replies in thread. Open thread" });
  expect(within(link).getByText("Last reply Monday")).toBeTruthy();
});

const th = path + "/threads/th_1";

it("runs a mention in a thread through the thread's feed, run, stop and cancel routes and never marks the room read", async () => {
  history.replaceState({}, "", "/rooms/orchard?thread=th_1");
  const calls: string[] = [];
  routes((url, init) => {
    if (url === path + "/threads") return Response.json({ items: [thread("th_1", { title: "Crate sizes" })] });
    if (url.startsWith(th + "/feed?")) return Response.json(feed);
    if (url === th + "/agents/pilot/run") return Response.json({ runId: "run-1", items: [], live: { text: "", reasoning: ["Weighing crates"], toolCalls: [] } });
    if (init?.method && (url.startsWith(th + "/") || url.includes("/read"))) {
      calls.push(init.method + " " + url + (init.body ? " " + init.body : ""));
      return Response.json(url.endsWith("/stop") ? { status: "stopped" } : { ok: true });
    }
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await waitFor(() => expect(watch("th_1")).toBeTruthy());
  expect(watch()).toBeUndefined();
  const asked = { id: "t_2", role: "user", sender: "Morgan", senderId: "local", timestamp: now,
    text: "> Weigh the crates\n\n`@pilot` or [@pilot](https://example.invalid)" };
  watch("th_1")!.frame({ ...feed, type: "feed_snapshot", roomId: "orchard", threadId: "th_1", seq: 1,
    items: [{ ...asked, mentions: [{ agentId: "pilot", state: "received" }] }], roomQueued: [{ agentId: "pilot", messageId: "t_2" }] });
  const pill = await page.findByRole("button", { name: "@pilot, Received" });
  const link = page.getByRole("link", { name: "@pilot" });
  expect(pill.closest("p")?.previousElementSibling).toBe(link.closest("p"));
  const row = pill.closest(".message.user");
  expect(row?.querySelector("blockquote p")?.textContent).toBe("Weigh the crates");
  expect(row?.querySelector("code")?.textContent).toBe("@pilot");
  pill.focus();
  fireEvent.click(await page.findByRole("button", { name: "Cancel request" }));
  await waitFor(() => expect(calls).toContain("DELETE " + th + "/messages/t_2/mentions/pilot"));

  watch("th_1")!.frame({ ...feed, type: "feed_delta", roomId: "orchard", threadId: "th_1", seq: 2, upsert: [{ ...asked, mentions: [{ agentId: "pilot", state: "working" }] }],
    roomRuns: [{ agentId: "pilot", messageId: "t_2", runId: "run-1", startedBy: { id: "local", name: "Morgan" } }] });
  expect(await page.findByText("Weighing crates")).toBeTruthy();
  fireEvent.click(page.getByRole("button", { name: "Open run" }));
  expect(await page.findByRole("complementary", { name: "Run" })).toBeTruthy();
  expect(fetch).toHaveBeenCalledWith(th + "/agents/pilot/run", expect.anything());
  fireEvent.click(page.getAllByRole("button", { name: "Stop" })[0]!);
  await waitFor(() => expect(calls).toContain("POST " + th + "/agents/pilot/stop " + JSON.stringify({ runId: "run-1" })));
  watch("th_1")!.frame({ ...feed, type: "feed_delta", roomId: "orchard", threadId: "th_1", seq: 3,
    upsert: [{ ...asked, id: "t_3", text: "See [@pilot](/api/media/download/crates.pdf) for details.",
      mentions: [{ agentId: "pilot", state: "ended" }] }] });
  const inlinePill = await waitFor(() => within(root.querySelector<HTMLElement>('[data-feed-message="t_3"]')!)
    .getByRole("button", { name: "@pilot, Ended" }));
  expect(inlinePill.closest("p")?.textContent).toBe("See @Pilot for details.");
  expect(inlinePill.closest(".message.user")?.querySelector("a")).toBeNull();
  expect(calls.filter((call) => call.includes("/read"))).toEqual([]);
});

it("ignores a late frame of another feed after switching from the room to thread A to thread B", async () => {
  history.replaceState({}, "", "/rooms/orchard");
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [thread("th_a", { title: "Thread A", createdAt: now - 9000 }), thread("th_b", { title: "Thread B" })] });
    if (url.startsWith(path + "/threads/th_b/feed?")) return Response.json({ ...feed, items: [{ id: "t_1", role: "user", sender: "Morgan", timestamp: now, text: "B opens" }] });
    if (url.startsWith(path + "/threads/")) return Response.json(feed);
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  fireEvent.click(await page.findByRole("tab", { name: "Thread A" }));
  await waitFor(() => expect(watch("th_a")).toBeTruthy());
  fireEvent.click(page.getByRole("tab", { name: "Thread B" }));
  await page.findByText("B opens");
  await waitFor(() => expect(watch("th_b")).toBeTruthy());
  // Frames of the room and of thread A reach thread B's socket after the switch.
  watch("th_b")!.frame({ ...feed, type: "feed_snapshot", roomId: "orchard", threadId: "th_a", seq: 9,
    items: [{ id: "t_1", role: "user", sender: "Morgan", timestamp: now, text: "A late frame" }] });
  watch("th_b")!.frame({ ...feed, type: "feed_snapshot", roomId: "orchard", seq: 9, items: [{ id: "r_9", role: "user", sender: "Morgan", timestamp: now, text: "Room frame" }] });
  watch("th_b")!.frame({ type: "feed_end", reason: "forbidden", roomId: "orchard", threadId: "th_a" });
  watch("th_b")!.frame({ ...feed, type: "feed_delta", roomId: "orchard", threadId: "th_b", seq: 2, upsert: [{ id: "t_2", role: "user", sender: "Morgan", timestamp: now, text: "B reply" }] });
  expect(await page.findByText("B reply")).toBeTruthy();
  expect(page.queryByText("A late frame")).toBeNull();
  expect(page.queryByText("Room frame")).toBeNull();
  expect(page.getByText("B opens")).toBeTruthy();
});

it("closes a thread tab with its generation, shows a refusal inline, and reopens it from the Threads popup", async () => {
  let refuse = true;
  let closed = false;
  const posts: string[] = [];
  const current = () => thread("th_3", { title: "Crate sizes", generation: 4, closed });
  routes((url, init) => {
    if (url === path + "/threads") return Response.json({ items: [current()] });
    if (url === th.replace("th_1", "th_3") + "/close") {
      posts.push("close " + JSON.stringify(body(init)));
      if (refuse) return Response.json({ error: "Stop the thread's runs before closing it" }, { status: 409 });
      closed = true;
      return Response.json(current());
    }
    if (url === path + "/threads/th_3/reopen") { posts.push("reopen"); closed = false; return Response.json(current()); }
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const close = await page.findByRole("button", { name: "Close Crate sizes" });
  fireEvent.click(close);
  expect((await page.findByRole("alert")).textContent).toBe("Stop the thread's runs before closing it");
  expect(page.getByRole("tab", { name: "Crate sizes" })).toBeTruthy();
  refuse = false;
  fireEvent.click(page.getByRole("button", { name: "Close Crate sizes" }));
  await waitFor(() => expect(page.queryByRole("tab", { name: "Crate sizes" })).toBeNull());
  expect(posts).toEqual(['close {"generation":4}', 'close {"generation":4}']);
  fireEvent.click(page.getByRole("button", { name: /Threads/ }));
  fireEvent.click(await page.findByRole("menuitem", { name: /Crate sizes/ }));
  await waitFor(() => expect(page.getByRole("tab", { name: "Crate sizes" }).getAttribute("aria-selected")).toBe("true"));
  expect(posts.at(-1)).toBe("reopen");
});

it("moves a thread that the gateway closed to the Threads popup and sends the view back to the room with a toast", async () => {
  history.replaceState({}, "", "/rooms/orchard?thread=th_3");
  let closed = false;
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [thread("th_3", { title: "Crate sizes", closed }), thread("th_4", { title: "Ladder rental" })] });
    if (url.startsWith(path + "/threads/")) return Response.json(feed);
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await waitFor(() => expect(page.getByRole("tab", { name: "Crate sizes" }).getAttribute("aria-selected")).toBe("true"));
  closed = true;
  fireEvent(window, new Event("focus"));
  expect(await within(document.body).findByText(/That thread was closed/)).toBeTruthy();
  await waitFor(() => expect(page.getByRole("tab", { name: "Room" }).getAttribute("aria-selected")).toBe("true"));
  expect(page.queryByRole("tab", { name: "Crate sizes" })).toBeNull();
  expect(page.getByRole("tab", { name: "Ladder rental" })).toBeTruthy();
  fireEvent.click(page.getByRole("button", { name: /Threads/ }));
  expect(within(await page.findByRole("menu", { name: "Closed threads" })).getByText("Crate sizes")).toBeTruthy();
  await waitFor(() => expect(location.search).toBe(""));
});

it("falls back to the room for a ?thread= link the gateway does not know", async () => {
  history.replaceState({}, "", "/rooms/orchard?thread=th_missing");
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [thread("th_3", { title: "Crate sizes" })] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await waitFor(() => expect(location.search).toBe(""));
  expect(page.getByRole("tab", { name: "Room" }).getAttribute("aria-selected")).toBe("true");
  expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("th_missing/feed"), expect.anything());
});

it("marks a working thread's tab and keeps the room's own unread out of thread tabs", async () => {
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [thread("th_3", { title: "Crate sizes", working: true }), thread("th_4", { title: "Ladder rental" })] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const tabs = within(await page.findByRole("tablist", { name: "Room and threads" }));
  await tabs.findByRole("tab", { name: "Crate sizes" });
  expect(tabs.getAllByRole("img", { name: "An agent is working" })).toHaveLength(1);
  const workingTab = tabs.getByRole("tab", { name: "Crate sizes", description: "An agent is working" });
  expect(within(workingTab).getByRole("img", { name: "An agent is working" })).toBeTruthy();
  expect(tabs.queryByRole("img", { name: "Unread messages" })).toBeNull();
  expect(tabs.queryByRole("button", { name: /^Delete/ })).toBeNull();
});

it("reads a linked gateway's thread with the qualified room ID and raw agent IDs", async () => {
  const linked = "/api/relay/gateways/Mac%20Studio/api";
  const remote = "orchard@Mac Studio";
  routes((url) => {
    if (url === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Mac Studio" }] });
    if (url === linked + "/capabilities") return Response.json({ multiUser: true, user: { id: "editor", name: "Morgan" } });
    if (url === linked + "/rooms") return Response.json({ items: [{ ...room, id: remote, pinned: false, unread: false, working: false }] });
    if (url === linked + "/rooms/orchard") return Response.json({ ...room, id: remote, role: "write", ownerUserId: "owner", owner: { id: "owner", name: "Audrey" },
      people: [{ id: "editor", name: "Morgan" }], agents: [{ id: "pilot@Mac Studio", name: "Pilot" }] });
    if (url === linked + "/rooms/orchard/threads") return Response.json({ items: [thread("th_1", { title: "Crate sizes" })] });
    if (url.startsWith(linked + "/rooms/orchard/threads/th_1/feed?")) return Response.json(feed);
  });
  history.replaceState({}, "", "/rooms/Mac%20Studio/orchard?thread=th_1");
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("tab", { name: "Crate sizes" });
  const socket = () => Socket.sockets.find((item) => item.requests.some((request) =>
    JSON.stringify(request) === JSON.stringify({ type: "subscribeRoomFeed", roomId: remote, threadId: "th_1", limit: 50 })));
  await waitFor(() => expect(socket()).toBeTruthy());
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining(linked + "/rooms/orchard/threads/th_1/feed?"), expect.anything());
  socket()!.frame({ ...feed, type: "feed_snapshot", roomId: remote, threadId: "th_1", seq: 1,
    roomRuns: [{ agentId: "pilot@Mac Studio", messageId: "t_1", runId: "run-9", startedBy: { id: "owner", name: "Audrey" } }],
    items: [{ id: "t_1", role: "user", sender: "Morgan", senderId: "editor", timestamp: now, text: "@pilot weigh the crates",
      mentions: [{ agentId: "pilot@Mac Studio", state: "working" }] }] });
  (await page.findByRole("button", { name: "@pilot, Working" })).focus();
  expect(await page.findByText("Only Audrey can stop it")).toBeTruthy();
});

it("lists every thread, open and closed, in the Threads menu on a phone and switches to the chosen one", async () => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} });
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [
      thread("th_3", { title: "Crate sizes" }), thread("th_0", { title: "Old orchard map", closed: true }),
    ] });
    if (url === path + "/threads/th_0/reopen") return Response.json(thread("th_0", { title: "Old orchard map", generation: 2 }));
    if (url.startsWith(path + "/threads/")) return Response.json(feed);
  });
  history.replaceState({}, "", "/rooms/orchard?thread=th_3");
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByRole("tab", { name: "Crate sizes" });
  fireEvent.click(page.getByRole("button", { name: /Threads/ }));
  const menu = within(await page.findByRole("menu", { name: "Threads" }));
  expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
    expect.stringContaining("Crate sizes"), expect.stringContaining("Old orchard map"), expect.stringContaining("New thread")]);
  expect(menu.getByRole("menuitem", { name: /Crate sizes/ }).getAttribute("aria-current")).toBe("true");
  fireEvent.click(menu.getByRole("menuitem", { name: /Old orchard map/ }));
  await waitFor(() => expect(page.getByRole("tab", { name: "Old orchard map" }).getAttribute("aria-selected")).toBe("true"));
  expect(fetch).toHaveBeenCalledWith(path + "/threads/th_0/reopen", expect.objectContaining({ method: "POST" }));
  expect(within(root).getByRole("heading", { level: 1 }).textContent).toContain("Old orchard map");
});

it("goes back to Room from the phone toolbar without closing the thread or losing drafts", async () => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} });
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [thread("th_3", { title: "Crate sizes" })] });
    if (url.startsWith(path + "/threads/")) return Response.json(feed);
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const composer = () => page.getByRole<HTMLTextAreaElement>("combobox", { name: "Message" });
  await page.findByRole("tab", { name: "Crate sizes" });
  expect(page.queryByRole("button", { name: "Back to room" })).toBeNull();
  fireEvent.input(composer(), { target: { value: "Count the crates" } });
  fireEvent.click(page.getByRole("tab", { name: "Crate sizes" }));
  fireEvent.input(await page.findByPlaceholderText("Reply in thread…"), { target: { value: "Try the small ones" } });
  fireEvent.click(page.getByRole("button", { name: "Back to room" }));
  await waitFor(() => expect(page.getByRole("tab", { name: "Room" }).getAttribute("aria-selected")).toBe("true"));
  expect(composer().value).toBe("Count the crates");
  fireEvent.click(page.getByRole("tab", { name: "Crate sizes" }));
  await waitFor(() => expect(composer().value).toBe("Try the small ones"));
});

it("opens the thread mention picker at the draft selection", async () => {
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [thread("th_3", { title: "Crate sizes" })] });
    if (url.startsWith(path + "/threads/")) return Response.json(feed);
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByPlaceholderText("Message Orchard");
  expect(page.queryByRole("button", { name: "Mention an agent" })).toBeNull();
  fireEvent.click(await page.findByRole("tab", { name: "Crate sizes" }));
  const composer = await page.findByPlaceholderText<HTMLTextAreaElement>("Reply in thread…");
  fireEvent.input(composer, { target: { value: "Check with today" } });
  composer.setSelectionRange(6, 10);
  fireEvent.click(page.getByRole("button", { name: "Mention an agent" }));
  expect(document.activeElement).toBe(composer);
  const picker = within(page.getByRole("listbox", { name: "Agents in this room" }));
  fireEvent.click(picker.getByRole("option", { name: "Pilot" }));
  expect(composer.value).toBe("Check @pilot today");
});

it("shows the source in the Room tab and preserves each tab's draft", async () => {
  const around: string[] = [];
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [thread("th_3", {
      title: "Crate sizes", fork: { messageId: person.id, authorName: person.sender, text: person.text },
    })] });
    if (url.startsWith(path + "/feed?")) {
      const anchor = new URL(url, "http://localhost").searchParams.get("around");
      if (anchor) {
        around.push(anchor);
        return Response.json({ ...feed, items: [person], hasAfter: true });
      }
    }
    if (url.startsWith(path + "/threads/")) return Response.json(feed);
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  const composer = () => page.getByRole<HTMLTextAreaElement>("combobox", { name: "Message" });
  await page.findByRole("tab", { name: "Crate sizes" });
  fireEvent.input(composer(), { target: { value: "room draft" } });
  fireEvent.click(page.getByRole("tab", { name: "Crate sizes" }));
  await waitFor(() => expect(composer().placeholder).toBe("Reply in thread…"));
  expect(composer().value).toBe("");
  expect(page.getByRole("button", { name: "Attach files" })).toBeTruthy();
  fireEvent.input(composer(), { target: { value: "thread draft" } });
  const source = within(page.getByRole("group", { name: "Thread opened from Morgan’s message" }));
  expect(source.getByText("in Room", { exact: true })).toBeTruthy();
  fireEvent.click(source.getByRole("button", { name: "Show in room" }));
  await waitFor(() => expect(page.getByRole("tab", { name: "Room" }).getAttribute("aria-selected")).toBe("true"));
  const message = await within(page.getByLabelText("Room feed")).findByText(person.text);
  expect(around).toEqual(["r_1"]);
  await waitFor(() => expect(message.closest(".feed-flash")).toBeTruthy());
  await waitFor(() => expect(composer().value).toBe("room draft"));
  fireEvent.click(page.getByRole("tab", { name: "Crate sizes" }));
  await waitFor(() => expect(composer().value).toBe("thread draft"));
});

it("offers Reply in thread to a Can chat member but not on a thread digest row", async () => {
  const digest = { id: "r_5", role: "user", sender: "Thread digest", senderId: "th_0", timestamp: now, text: '[thread "Old orchard map" closed] Filed in the room files.' };
  routes((url) => {
    if (url === path) return Response.json({ ...room, role: "read" });
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [person, digest] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByText(/Filed in the room files/);
  expect(page.getAllByRole("button", { name: "Reply in thread" })).toHaveLength(1);
  expect(page.getByRole("button", { name: "New thread" })).toBeTruthy();
});

it("offers no Reply in thread in an archived room", async () => {
  routes((url) => {
    if (url === path) return Response.json({ ...room, archived: true });
    if (url.startsWith(path + "/feed?")) return Response.json({ ...feed, items: [person, answer] });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByText("This room is archived.");
  await page.findByText("Twelve crates.");
  expect(page.queryByRole("button", { name: "Reply in thread" })).toBeNull();
});

it("starts no thread from an archived room, by + or by Threads > New thread", async () => {
  const requests: string[] = [];
  routes((url, init) => {
    if (init?.method === "POST") requests.push(url);
    if (url === path) return Response.json({ ...room, archived: true });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  await page.findByText("This room is archived.");
  const plus = page.getByRole("button", { name: "New thread" }) as HTMLButtonElement;
  expect(plus.disabled).toBe(true);
  fireEvent.click(plus);
  fireEvent.click(page.getByRole("button", { name: /Threads/ }));
  const row = await page.findByRole("menuitem", { name: /New thread/ }) as HTMLButtonElement;
  expect(row.disabled).toBe(true);
  fireEvent.click(row);
  expect(page.queryByRole("tab", { name: /Draft|New thread/ })).toBeNull();
  expect(requests).toEqual([]);
});

it("takes the composer from a draft that is open when the room becomes archived", async () => {
  const requests: string[] = [];
  let archived = false;
  routes((url, init) => {
    if (init?.method === "POST") requests.push(url);
    if (url === path) return Response.json({ ...room, archived });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  fireEvent.click(await page.findByRole("button", { name: "New thread" }));
  const composer = await page.findByPlaceholderText("Start a thread in Orchard");
  fireEvent.input(composer, { target: { value: "Count the pears" } });
  archived = true;
  fireEvent.focus(window);
  await page.findByText("This room is archived.");
  expect(page.queryByPlaceholderText("Start a thread in Orchard")).toBeNull();
  expect(requests).toEqual([]);
});

it("shows the agents' status of the visible thread in the Room panel", async () => {
  history.replaceState({}, "", "/rooms/orchard?thread=th_3");
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [thread("th_3", { title: "Crate sizes" })] });
    if (url.startsWith(path + "/threads/")) return Response.json(feed);
    if (url === path + "/files") return Response.json({ items: [] });
    if (url === path + "/instructions" || url === path + "/notes") return Response.json({ text: "" });
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  expect(await page.findByRole("heading", { name: /^Orchard\s*Crate sizes$/, level: 1 })).toBeTruthy();
  await waitFor(() => expect(watch("th_3")).toBeTruthy());
  watch("th_3")!.frame({ ...feed, type: "feed_snapshot", roomId: "orchard", threadId: "th_3", seq: 1, items: [],
    roomRuns: [{ agentId: "pilot", messageId: "t_1", runId: "run-2", startedBy: { id: "local", name: "Morgan" } }] });
  fireEvent.click(await page.findByRole("button", { name: "Room: agents and files" }));
  const panel = within(await page.findByRole("complementary", { name: "Room" }));
  expect(await panel.findByText("Status in this thread.")).toBeTruthy();
  expect(panel.getByText("Working")).toBeTruthy();
});

it("retries a draft's first message in the thread it already created, even after switching tabs", async () => {
  let created = 0;
  let failPost = true;
  const posts: string[] = [];
  routes((url, init) => {
    if (url === path + "/threads" && init?.method === "POST") { created += 1; return Response.json(thread("th_9", { title: "Which orchard first?" }), { status: 201 }); }
    if (url === path + "/threads/th_9/messages") {
      posts.push(url);
      return failPost ? Response.json({ error: "Gateway offline" }, { status: 503 }) : Response.json({ id: "t_1", seq: 1, duplicate: false });
    }
    if (url.startsWith(path + "/threads/th_9/feed?")) return Response.json(feed);
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  fireEvent.click(await page.findByRole("button", { name: "New thread" }));
  fireEvent.input(page.getByRole("combobox", { name: "Message" }), { target: { value: "Which orchard first?" } });
  fireEvent.click(page.getByRole("button", { name: "Send" }));
  expect(await page.findByText("Gateway offline")).toBeTruthy();
  fireEvent.click(page.getByRole("tab", { name: "Room" }));
  fireEvent.click(await page.findByRole("tab", { name: "Draft" }));
  expect((await page.findByRole<HTMLTextAreaElement>("combobox", { name: "Message" })).value).toBe("Which orchard first?");
  failPost = false;
  fireEvent.click(page.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(created).toBe(1);
});

it("keeps a failed draft and retries only the failed upload before creating its thread", async () => {
  const uploads: string[] = [];
  const posts: unknown[] = [];
  let started = 0;
  let offline = true;
  routes((url, init) => {
    if (url === path + "/files" && init?.method === "POST") {
      const file = (init.body as FormData).get("file") as File;
      uploads.push(file.name);
      if (offline && file.name === "notes.txt") return Response.json({ error: "Offline" }, { status: 503 });
      return Response.json({ id: file.name === "notes.txt" ? "notes-id" : "plan-id" }, { status: 201 });
    }
    if (url === path + "/files") return Response.json({ items: [] });
    if (url === path + "/threads" && init?.method === "POST") {
      started++;
      return Response.json(thread("th_9"), { status: 201 });
    }
    if (url === path + "/threads/th_9/messages") {
      const { message, attachments } = body(init);
      posts.push({ message, attachments });
      return Response.json({ id: "t_1", seq: 1, duplicate: false });
    }
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  fireEvent.click(await page.findByRole("button", { name: "New thread" }));
  const message = () => page.getByRole<HTMLTextAreaElement>("combobox", { name: "Message" });
  fireEvent.input(message(), { target: { value: "Review these files" } });
  fireEvent.change(page.getByLabelText("Choose attachments"), { target: { files: [
    new File(["plan"], "plan.txt", { type: "text/plain" }),
    new File(["notes"], "notes.txt", { type: "text/plain" }),
  ] } });
  fireEvent.click(page.getByRole("button", { name: "Send" }));
  expect(await page.findByText("Could not upload notes.txt.", { selector: "[role=alert].upload-error" })).toBeTruthy();
  expect(started).toBe(0);
  expect(posts).toEqual([]);

  fireEvent.click(page.getByRole("tab", { name: "Room" }));
  expect(page.queryByRole("button", { name: "Remove plan.txt" })).toBeNull();
  fireEvent.click(page.getByRole("tab", { name: "Draft" }));
  expect(message().value).toBe("Review these files");
  expect(page.getByRole("button", { name: "Remove plan.txt" })).toBeTruthy();
  expect(page.getByRole("button", { name: "Remove notes.txt" })).toBeTruthy();

  offline = false;
  fireEvent.click(page.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(posts).toEqual([
    { message: "Review these files", attachments: [{ fileId: "plan-id" }, { fileId: "notes-id" }] },
  ]));
  expect(uploads).toEqual(["plan.txt", "notes.txt", "notes.txt"]);
  expect(started).toBe(1);
});

it("does not start a discarded draft after its upload finishes", async () => {
  let completeUpload!: (response: Response) => void;
  let threadStarts = 0;
  routes((url, init) => {
    if (url === path + "/files" && init?.method === "POST") {
      return new Promise((resolve) => { completeUpload = resolve; });
    }
    if (url === path + "/threads" && init?.method === "POST") {
      threadStarts++;
      return Response.json(thread("th_9"), { status: 201 });
    }
  });
  dispose = render(() => <App />, root);
  const page = within(root);
  fireEvent.click(await page.findByRole("button", { name: "New thread" }));
  fireEvent.change(page.getByLabelText("Choose attachments"), { target: { files: [
    new File(["discarded"], "discarded.txt", { type: "text/plain" }),
  ] } });
  fireEvent.click(page.getByRole("button", { name: "Send" }));
  await page.findByText("Uploading…", { exact: true });
  expect(page.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  expect(page.getByRole<HTMLButtonElement>("button", { name: "Remove discarded.txt" }).disabled).toBe(true);
  fireEvent.click(page.getByRole("button", { name: "Close draft" }));
  fireEvent.click(page.getByRole("button", { name: "New thread" }));
  expect(page.queryByRole("button", { name: "Remove discarded.txt" })).toBeNull();
  completeUpload(Response.json({ id: "discarded-id" }, { status: 201 }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(threadStarts).toBe(0);
  expect(page.getByPlaceholderText("Start a thread in Orchard")).toBeTruthy();
});

it("shows the source message's day and time in the thread", async () => {
  vi.setSystemTime(new Date(2026, 11, 17, 15));
  history.replaceState({}, "", "/rooms/orchard?thread=th_3");
  routes((url) => {
    if (url === path + "/threads") return Response.json({ items: [thread("th_3", {
      fork: { messageId: person.id, authorName: person.sender, text: person.text, timestamp: new Date(2026, 11, 14, 12, 29).getTime() },
    })] });
    if (url.startsWith(path + "/threads/th_3/feed?")) return Response.json(feed);
  });
  dispose = render(() => <App />, root);
  const source = within(await within(root).findByRole("group", { name: "Thread opened from Morgan’s message" }));
  expect(source.getByText(/^in Room · Monday 12:29\s*PM$/i)).toBeTruthy();
});
