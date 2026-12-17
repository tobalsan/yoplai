// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getByRole, queryByRole, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { MemoryRouter, Route, createMemoryHistory } from "@solidjs/router";
import { LeftNavShell } from "../components/LeftNavShell";
import { Dashboards } from "./Dashboards";
import { PageNavigationContext } from "../api/core";
import type { DashboardRow } from "../api/dashboards";
import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../lib/capabilities";
import { defaultAvatarSources, defaultAvatarUrl } from "../lib/default-avatar.fixture";

let root: HTMLDivElement;
let dispose: () => void;
beforeEach(() => { root = document.createElement("div"); document.body.appendChild(root); });
afterEach(() => { dispose?.(); root.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); resetCapabilitiesForTests(); });

const row = (id: string, isOwner: boolean): DashboardRow => ({
  id, title: id, agentId: "agent", agentName: "Agent", slug: `${id}.html`, link: `/d/${id}`,
  chatHref: null, params: [], linksTo: [], updatedAt: null, publishedAt: null, legacy: false,
  isOwner, shared: !isOwner, ownerName: isOwner ? "Alice" : "Bob", mode: "read", pinned: false,
});
const dashboard = (title: string) => Array.from(getByRole(root, "main").querySelectorAll("li")).find((element) => element.querySelector("strong")?.textContent === title)!;
const more = (title: string) => getByRole(root, "button", { name: `More actions for ${title}` });
const item = (name: string) => getByRole(root, "menuitem", { name }) as HTMLButtonElement;
const clickItem = (title: string, name: string) => { more(title).click(); item(name).click(); };
const sidebar = () => getByRole(root, "navigation", { name: "Dashboards" });
const pinnedLink = (title: string) => queryByRole(sidebar(), "link", { name: title });

function showPage(path = "/dashboards") {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("scrollTo", () => {});
  const history = createMemoryHistory();
  history.set({ value: path });
  dispose = render(() => <MemoryRouter history={history} root={(props) => <LeftNavShell>{props.children}</LeftNavShell>}>
    <Route path="/dashboards" component={Dashboards} />
    <Route path="/remote-gateways" component={() => <p>Links</p>} />
    <Route path="/remote-dashboards/:gateway/:id" component={() => <h1>Remote dashboard</h1>} />
  </MemoryRouter>, root);
  return history;
}

it("shows only the user's dashboards and hides sharing controls on an unlinked single-user gateway", async () => {
  setCapabilitiesForTests({ multiUser: false });
  vi.stubGlobal("fetch", async (input: string) => {
    if (input === "/api/relay/gateways") return Response.json({ gateways: [] });
    if (input === "/api/dashboards") return Response.json({ owned: [row("Local budget", true)], shared: [] });
    return Response.json([]);
  });
  showPage();
  await vi.waitFor(() => expect(dashboard("Local budget")).toBeDefined());

  expect(queryByRole(sidebar(), "link", { name: "Shared with me" })).toBeNull();
  expect(dashboard("Local budget").textContent).not.toContain("Private");
  more("Local budget").click();
  expect(queryByRole(root, "menuitem", { name: "Manage access" })).toBeNull();
  expect(item("Delete")).toBeDefined();
});

it.each(["failure", "timeout"])("rolls back a pin on %s and lets another gateway’s same-ID row pin independently", async (failure) => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Request timed out", "TimeoutError")), milliseconds);
    return controller.signal;
  });
  const remote = "/api/relay/gateways/Mac-Studio/api/dashboards";
  let failLocal!: () => void;
  let finishRemote!: () => void;
  const request = vi.fn((input: string, init?: RequestInit) => {
    if (input === "/api/relay/gateways") return Promise.resolve(Response.json({ gateways: [{ name: "Mac-Studio" }] }));
    if (input === "/api/agents") return Promise.resolve(Response.json([]));
    if (input === "/api/dashboards") return Promise.resolve(Response.json({ owned: [{ ...row("budget", true), title: "Local budget" }], shared: [] }));
    if (input === remote) return Promise.resolve(Response.json({ owned: [{
      ...row("budget", true), title: "Remote budget", agentId: "agent@Mac-Studio",
    }], shared: [] }));
    if (input === "/api/dashboards/budget/pin") return new Promise<Response>((resolve, reject) => {
      failLocal = () => resolve(new Response("Unavailable", { status: 500 }));
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
    if (input === `${remote}/budget/pin`) return new Promise<Response>((resolve) => {
      finishRemote = () => resolve(Response.json({ ok: true, pinned: true }));
    });
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", request);
  showPage();
  await vi.advanceTimersByTimeAsync(0);
  expect(pinnedLink("Local budget")).toBeNull();
  expect(dashboard("Local budget")).toBeTruthy();
  expect(dashboard("Remote budget")).toBeTruthy();
  clickItem("Local budget", "Pin");
  expect(pinnedLink("Local budget")).toBeTruthy();
  expect(dashboard("Local budget")).toBeTruthy();
  more("Local budget").click();
  expect(item("Unpin").disabled).toBe(true);
  more("Local budget").click();

  await vi.advanceTimersByTimeAsync(1000);
  clickItem("Remote budget", "Pin");
  expect(request.mock.calls.some(([url, init]) => url === `${remote}/budget/pin` && init?.method === "PUT")).toBe(true);
  expect(pinnedLink("Remote budget")).toBeTruthy();
  finishRemote();
  if (failure === "timeout") await vi.advanceTimersByTimeAsync(14_000);
  else { failLocal(); await vi.advanceTimersByTimeAsync(0); }
  expect(getByRole(root, "alert").textContent).toContain(failure === "timeout" ? "Unable to update pin" : "500");
  expect(pinnedLink("Local budget")).toBeNull();
  expect(pinnedLink("Remote budget")).toBeTruthy();
  expect(dashboard("Local budget")).toBeTruthy();
  more("Local budget").click();
  expect(item("Pin").disabled).toBe(false);
});

it("keeps a successful pin when an overlapping delete refresh returns an older snapshot", async () => {
  let finishPin!: () => void;
  let finishRefresh!: () => void;
  let refreshing = false;
  vi.stubGlobal("fetch", vi.fn((input: string, init?: RequestInit) => {
    if (input === "/api/relay/gateways") return Promise.resolve(Response.json({ gateways: [] }));
    if (input === "/api/agents") return Promise.resolve(Response.json([]));
    if (input === "/api/dashboards" && !refreshing) return Promise.resolve(Response.json({ owned: [row("Own", true), row("Other", true)], shared: [] }));
    if (input === "/api/dashboards") return new Promise<Response>((resolve) => {
      finishRefresh = () => resolve(Response.json({ owned: [row("Own", true), row("Other", true)], shared: [] }));
    });
    if (input === "/api/dashboards/Own/pin") return new Promise<Response>((resolve) => {
      finishPin = () => resolve(Response.json({ ok: true, pinned: true }));
    });
    if (input === "/api/dashboards/Other" && init?.method === "DELETE") {
      refreshing = true;
      return Promise.resolve(Response.json({ ok: true }));
    }
    throw new Error(`Unexpected request: ${input}`);
  }));
  showPage();
  await vi.waitFor(() => expect(dashboard("Other")).toBeTruthy());
  clickItem("Own", "Pin");
  clickItem("Other", "Delete");
  within(getByRole(document.body, "alertdialog", { name: "Delete dashboard" })).getByRole("button", { name: "Delete" }).click();
  await vi.waitFor(() => expect(finishRefresh).toBeTypeOf("function"));
  finishPin();
  finishRefresh();
  await vi.waitFor(() => expect(queryByRole(document.body, "alertdialog")).toBeNull());
  expect(dashboard("Other")).toBeUndefined();
  expect(pinnedLink("Own")).toBeTruthy();
  more("Own").click();
  expect(item("Unpin").disabled).toBe(false);
});

it("updates cached sidebar pins and counts after deleting a linked dashboard", async () => {
  const remote = "/api/relay/gateways/Mac-Studio/api/dashboards";
  const localBudget = { ...row("budget", true), title: "Local budget", pinned: true };
  const remoteBudget = { ...row("budget", true), title: "Remote budget", agentId: "agent@Mac-Studio", pinned: true };
  let deleted = false;
  const request = vi.fn(async (input: string, init?: RequestInit) => {
    if (input === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Mac-Studio" }] });
    if (input === "/api/agents") return Response.json([]);
    if (input === "/api/dashboards") return Response.json({ owned: [localBudget], shared: [] });
    if (input === remote) return Response.json({ owned: deleted ? [] : [remoteBudget], shared: [] });
    if (input === `${remote}/budget` && init?.method === "DELETE") {
      deleted = true;
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", request);
  const history = showPage();
  const ownedCount = (label: string) => within(within(sidebar()).getByRole("link", { name: /Your dashboards/ }))
    .getByRole("img", { name: label });
  await vi.waitFor(() => expect(ownedCount("2 items")).toBeTruthy());
  expect(pinnedLink("Remote budget")).toBeTruthy();

  const picker = within(sidebar()).getByRole<HTMLSelectElement>("combobox", { name: "Gateway" });
  picker.value = "Mac-Studio";
  picker.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(ownedCount("1 item")).toBeTruthy());
  clickItem("Remote budget", "Delete");
  within(getByRole(document.body, "alertdialog", { name: "Delete dashboard" })).getByRole("button", { name: "Delete" }).click();
  await vi.waitFor(() => expect(ownedCount("0 items")).toBeTruthy());

  const callsBeforeNavigation = request.mock.calls.length;
  history.set({ value: "/remote-dashboards/Mac-Studio/another-dashboard" });
  await vi.waitFor(() => expect(getByRole(root, "heading", { name: "Remote dashboard" })).toBeTruthy());
  expect(pinnedLink("Remote budget")).toBeNull();
  expect(pinnedLink("Local budget")).toBeTruthy();
  expect(ownedCount("1 item")).toBeTruthy();
  expect(request.mock.calls).toHaveLength(callsBeforeNavigation);
});

it.each([
  { action: "Unpin", nextAction: "Pin", method: "DELETE", initiallyPinned: true, pinned: false },
  { action: "Pin", nextAction: "Unpin", method: "PUT", initiallyPinned: false, pinned: true },
])("updates the All gateways sidebar after $action on a linked gateway", async ({ action, nextAction, method, initiallyPinned, pinned }) => {
  const remote = "/api/relay/gateways/Mac-Studio/api/dashboards";
  const localBudget = { ...row("budget", true), title: "Local budget", pinned: true };
  const remoteBudget = { ...row("budget", true), title: "Remote budget", agentId: "agent@Mac-Studio", pinned: initiallyPinned };
  const request = vi.fn(async (input: string, init?: RequestInit) => {
    if (input === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Mac-Studio" }] });
    if (input === "/api/agents") return Response.json([]);
    if (input === "/api/dashboards") return Response.json({ owned: [localBudget], shared: [] });
    if (input === remote) return Response.json({ owned: [remoteBudget], shared: [] });
    if (input === `${remote}/budget/pin` && init?.method === method) {
      return Response.json({ ok: true, pinned });
    }
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", request);
  const history = showPage();
  await vi.waitFor(() => expect(within(sidebar()).getByRole("img", { name: "2 items" })).toBeTruthy());
  expect(Boolean(pinnedLink("Remote budget"))).toBe(initiallyPinned);

  const picker = within(sidebar()).getByRole<HTMLSelectElement>("combobox", { name: "Gateway" });
  picker.value = "Mac-Studio";
  picker.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(within(sidebar()).getByRole("img", { name: "1 item" })).toBeTruthy());
  clickItem("Remote budget", action);
  more("Remote budget").click();
  await vi.waitFor(() => expect(item(nextAction).disabled).toBe(false));

  const callsBeforeNavigation = request.mock.calls.length;
  history.set({ value: "/remote-dashboards/Mac-Studio/another-dashboard" });
  await vi.waitFor(() => expect(getByRole(root, "heading", { name: "Remote dashboard" })).toBeTruthy());
  expect(pinnedLink("Remote budget")?.getAttribute("href")).toBe(pinned ? "/remote-dashboards/Mac-Studio/budget" : undefined);
  expect(pinnedLink("Local budget")).toBeTruthy();
  expect(request.mock.calls).toHaveLength(callsBeforeNavigation);
});

it("shows the default avatar on a row from an agent without an avatar", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (input === "/api/relay/gateways") return Response.json({ gateways: [] });
    if (input === "/api/agents") return Response.json([{ id: "a", name: "Agent" }]);
    if (input === "/api/dashboards") return Response.json({ owned: [{ ...row("Own", true), agentId: "a" }], shared: [] });
    throw new Error(`Unexpected request: ${input}`);
  }));
  showPage();
  await vi.waitFor(() => expect(defaultAvatarSources(dashboard("Own"))).toContain(defaultAvatarUrl("a")));
});

it("shows local dashboards immediately and merges linked rows when they arrive", async () => {
  let answerRemote!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn((input: string) => {
    if (input === "/api/relay/gateways") return Promise.resolve(Response.json({ gateways: [{ name: "Mac-Studio" }] }));
    if (input === "/api/agents") return Promise.resolve(Response.json([]));
    if (input === "/api/dashboards") return Promise.resolve(Response.json({ owned: [{ ...row("Local budget", true), pinned: true }], shared: [] }));
    if (input === "/api/relay/gateways/Mac-Studio/api/dashboards") return new Promise<Response>((resolve) => { answerRemote = resolve; });
    throw new Error(`Unexpected request: ${input}`);
  }));
  showPage();
  await vi.waitFor(() => expect(dashboard("Local budget").textContent).toContain("This computer"));
  expect(root.textContent).toContain("Loading dashboards…");
  const shortcut = pinnedLink("Local budget")!;
  shortcut.focus();
  answerRemote(Response.json({ owned: [{ ...row("Team budget", true), agentId: "agent@Mac-Studio" }], shared: [] }));
  await vi.waitFor(() => expect(dashboard("Team budget").textContent).toContain("Mac-Studio"));
  expect(document.activeElement).toBe(shortcut);
  expect(Array.from(root.querySelectorAll("main li strong")).map((title) => title.textContent)).toEqual(["Local budget", "Team budget"]);
});

it("keeps category and gateway in history and loads only local dashboards for _local", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("scrollTo", () => {});
  const request = vi.fn(async (input: string) => {
    if (input === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Mac-Studio" }] });
    if (input === "/api/relay/gateways/Mac-Studio/api/capabilities") return Response.json({ version: 2, multiUser: true, extensions: {}, agents: [] });
    if (input === "/api/agents") return Response.json([]);
    if (input === "/api/dashboards") return Response.json({ owned: [row("Local budget", true)], shared: [] });
    if (input === "/api/relay/gateways/Mac-Studio/api/dashboards") {
      return Response.json({ owned: [], shared: [{ ...row("Team budget", false), agentId: "agent@Mac-Studio" }] });
    }
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", request);
  const history = createMemoryHistory();
  history.set({ value: "/dashboards?gateway=_local", replace: true });
  dispose = render(() => <MemoryRouter history={history} root={(props) => <LeftNavShell>{props.children}</LeftNavShell>}>
    <Route path="/dashboards" component={Dashboards} />
  </MemoryRouter>, root);
  const nav = () => root.querySelector('nav[aria-label="Dashboards"]')!;
  const category = (text: string) => Array.from(nav().querySelectorAll("a")).find((link) => link.textContent?.startsWith(text))!;
  const picker = () => nav().querySelector<HTMLSelectElement>('select[aria-label="Gateway"]')!;
  await vi.waitFor(() => expect(picker().value).toBe("_local"));
  await vi.waitFor(() => expect(category("Your dashboards").querySelector('[aria-label="1 item"]')).toBeTruthy());
  expect(category("Your dashboards").getAttribute("aria-current")).toBe("page");
  expect([...picker().options].map(({ text }) => text)).toEqual(["All gateways", "This computer", "Mac-Studio"]);
  expect(dashboard("Local budget").textContent).not.toContain("This computer");
  expect(request.mock.calls.some(([url]) => url.includes("/Mac-Studio/api/dashboards"))).toBe(false);
  await vi.waitFor(() => expect(category("Shared with me")).toBeDefined());
  category("Shared with me").click();
  await vi.waitFor(() => expect(history.get()).toBe("/dashboards?view=shared&gateway=_local"));
  expect(category("Shared with me").getAttribute("aria-current")).toBe("page");
  expect(category("Shared with me").querySelector('[aria-label="0 items"]')).toBeTruthy();
  picker().value = "Mac-Studio";
  picker().dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(history.get()).toBe("/dashboards?view=shared&gateway=Mac-Studio"));
  await vi.waitFor(() => expect(dashboard("Team budget").textContent).toContain("Shared by Bob"));
  expect(dashboard("Team budget").textContent).not.toContain("Mac-Studio");
  history.back();
  await vi.waitFor(() => expect(picker().value).toBe("_local"));
  expect(category("Shared with me").getAttribute("aria-current")).toBe("page");
});

it.each(["500 response", "timeout"])("retries only the failed gateway after a %s, keeping local rows and withholding partial counts", async (failure) => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Request timed out", "TimeoutError")), milliseconds);
    return controller.signal;
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("scrollTo", () => {});
  let remoteAttempts = 0;
  let finishRetry!: (response: Response) => void;
  const request = vi.fn(async (input: string, init?: RequestInit) => {
    if (input === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Mac-Studio" }] });
    if (input === "/api/relay/gateways/Mac-Studio/api/capabilities") return Response.json({ version: 2, multiUser: true, extensions: {}, agents: [] });
    if (input === "/api/agents") return Response.json([]);
    if (input === "/api/dashboards") return Response.json({ owned: [row("Local budget", true)], shared: [] });
    if (input === "/api/relay/gateways/Mac-Studio/api/dashboards") {
      if (++remoteAttempts === 1) {
        if (failure === "500 response") return new Response(null, { status: 500 });
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      }
      return new Promise<Response>((resolve) => { finishRetry = resolve; });
    }
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", request);
  const history = createMemoryHistory();
  history.set({ value: "/dashboards" });
  dispose = render(() => <MemoryRouter history={history} root={(props) => <LeftNavShell>{props.children}</LeftNavShell>}>
    <Route path="/dashboards" component={Dashboards} />
  </MemoryRouter>, root);
  const warning = () => root.querySelector('[role="alert"]');
  const retry = () => root.querySelector<HTMLButtonElement>("main button")!;
  const counts = () => root.querySelectorAll('nav[aria-label="Dashboards"] [role="img"]');
  await vi.advanceTimersByTimeAsync(0);
  expect(dashboard("Local budget")).toBeTruthy();
  expect(counts()).toHaveLength(0);
  if (failure === "timeout") await vi.advanceTimersByTimeAsync(15_000);
  await vi.waitFor(() => expect(warning()?.textContent).toContain("Couldn't load dashboards from Mac-Studio."));
  expect(dashboard("Local budget")).toBeTruthy();
  expect(counts()).toHaveLength(0);
  expect(retry().textContent).toBe("Retry");
  retry().click();
  expect(retry().disabled).toBe(true);
  expect(dashboard("Local budget")).toBeTruthy();
  finishRetry(Response.json({ owned: [{ ...row("Team budget", true), agentId: "agent@Mac-Studio" }], shared: [] }));
  await vi.waitFor(() => expect(dashboard("Team budget")).toBeTruthy());
  expect(warning()).toBeNull();
  expect(Array.from(counts(), (count) => count.getAttribute("aria-label"))).toEqual(["2 items", "0 items"]);
  expect(request.mock.calls.filter(([url]) => url === "/api/dashboards")).toHaveLength(1);
  expect(remoteAttempts).toBe(2);
});

it("opens the row actions from the keyboard, restores focus, and reserves owner actions for owners", async () => {
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (input === "/api/relay/gateways") return Response.json({ gateways: [] });
    if (input === "/api/agents") return Response.json([]);
    if (input === "/api/dashboards") return Response.json({
      owned: [row("Budget", true)], shared: [row("Team report", false)],
    });
    throw new Error(`Unexpected request: ${input}`);
  }));
  const history = createMemoryHistory();
  history.set({ value: "/dashboards" });
  dispose = render(() => <MemoryRouter history={history}>
    <Route path="/dashboards" component={Dashboards} />
  </MemoryRouter>, root);
  const more = (title: string) => getByRole(root, "button", { name: `More actions for ${title}` });
  const items = () => within(getByRole(root, "menu")).getAllByRole("menuitem");
  await vi.waitFor(() => expect(more("Budget").getAttribute("aria-expanded")).toBe("false"));
  const button = more("Budget");
  button.focus();
  button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(items().map((item) => item.textContent?.trim())).toEqual(["Pin", "Copy link", "Manage access", "Delete"]);
  expect(document.activeElement).toBe(items()[0]);
  items()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(queryByRole(root, "menu")).toBeNull();
  expect(document.activeElement).toBe(button);
  button.click();
  getByRole(root, "heading", { name: "Your dashboards" }).click();
  expect(queryByRole(root, "menu")).toBeNull();
  expect(document.activeElement).toBe(button);
  history.set({ value: "/dashboards?view=shared", scroll: false });
  await vi.waitFor(() => expect(more("Team report")).toBeTruthy());
  more("Team report").click();
  expect(items().map((item) => item.textContent?.trim())).toEqual(["Pin", "Copy link"]);
});

it("shows the linked agent's avatar and opens pinned rows through the same targets as the page", async () => {
  const avatar = "/api/agents/assistant%40east/avatar?v=distinct-remote-avatar";
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (input === "/api/relay/gateways") return Response.json({ gateways: [{ name: "east" }] });
    if (input === "/api/agents") return Response.json([
      { id: "assistant", name: "Local Assistant", avatar: "/local.png" },
      { id: "assistant@east", name: "Remote Assistant", avatar },
    ]);
    if (input === "/api/dashboards") return Response.json({ owned: [], shared: [] });
    if (input === "/api/relay/gateways/east/api/dashboards") return Response.json({
      owned: [
        { ...row("report", true), agentId: "assistant@east", pinned: true, chatHref: "/chat/assistant?session=review" },
        { ...row("by-week", true), agentId: "assistant@east", pinned: true, params: ["week"], chatHref: "/chat/assistant" },
        { ...row("detached", true), agentId: "assistant@east", pinned: true, params: ["week"] },
      ], shared: [],
    });
    throw new Error(`Unexpected request: ${input}`);
  }));
  showPage();
  await vi.waitFor(() => expect(pinnedLink("report")?.querySelector("img")?.getAttribute("src")).toBe(avatar));
  const open = within(dashboard("report")).getByRole("link", { name: "Open" });
  expect(open.getAttribute("href")).toBe("/remote-dashboards/east/report");
  expect(pinnedLink("report")?.getAttribute("href")).toBe("/remote-dashboards/east/report");
  expect(open.getAttribute("target")).toBeNull();
  expect(pinnedLink("report")?.getAttribute("target")).toBeNull();
  expect(within(dashboard("report")).getByRole("link", { name: /^report/ }).getAttribute("href")).toBe("/remote-dashboards/east/report");
  expect(dashboard("report").querySelector("img")?.getAttribute("src")).toBe(avatar);
  expect(within(dashboard("report")).getByRole("link", { name: "Chat" }).getAttribute("href"))
    .toBe("/chat/assistant%40east?session=review&dashboard=report");
  expect(within(dashboard("by-week")).queryByRole("link", { name: "Open" })).toBeNull();
  expect(within(dashboard("by-week")).queryByRole("link", { name: /^by-week/ })).toBeNull();
  expect(pinnedLink("by-week")?.getAttribute("href")).toBe("/chat/assistant%40east?dashboard=by-week&new=1");
  expect(pinnedLink("detached")).toBeNull();
  expect(within(sidebar()).getByText("detached")).toBeTruthy();
});

it("re-reads configured gateway names after linking and disconnecting without a reload", async () => {
  let linked = false;
  const request = vi.fn(async (input: string) => {
    if (input === "/api/relay/gateways") return Response.json({ gateways: linked ? [{ name: "Mac-Studio" }] : [] });
    if (input === "/api/agents") return Response.json([]);
    if (input === "/api/dashboards") return Response.json({ owned: [row("Local budget", true)], shared: [] });
    if (input === "/api/relay/gateways/Mac-Studio/api/dashboards") {
      return Response.json({ owned: [{ ...row("Team budget", true), agentId: "agent@Mac-Studio" }], shared: [] });
    }
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", request);
  const history = showPage();
  const picker = () => within(sidebar()).queryByRole("combobox", { name: "Gateway" });
  await vi.waitFor(() => expect(dashboard("Local budget")).toBeTruthy());
  expect(picker()).toBeNull();
  history.set({ value: "/remote-gateways", scroll: false });
  await vi.waitFor(() => expect(root.textContent).toContain("Links"));
  linked = true;
  history.back();
  await vi.waitFor(() => expect(dashboard("Team budget")).toBeTruthy());
  expect(picker()).toBeTruthy();
  history.set({ value: "/remote-gateways", scroll: false });
  await vi.waitFor(() => expect(root.textContent).toContain("Links"));
  linked = false;
  history.back();
  await vi.waitFor(() => expect(picker()).toBeNull());
  expect(dashboard("Team budget")).toBeUndefined();
  expect(request.mock.calls.filter(([url]) => url === "/api/relay/gateways/Mac-Studio/api/dashboards")).toHaveLength(1);
});

it("offers Retry when the names request fails and makes no list call for an unknown gateway", async () => {
  let namesReady = false;
  const request = vi.fn(async (input: string) => {
    if (input === "/api/relay/gateways") {
      return namesReady ? Response.json({ gateways: [{ name: "east" }] }) : new Response(null, { status: 500 });
    }
    if (input === "/api/agents") return Response.json([]);
    if (input === "/api/dashboards") return Response.json({ owned: [row("Local budget", true)], shared: [] });
    if (input === "/api/relay/gateways/east/api/dashboards") return Response.json({ owned: [], shared: [] });
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", request);
  const history = showPage();
  await vi.waitFor(() => expect(getByRole(root, "alert").textContent).toContain("Could not read the linked gateways."));
  expect(dashboard("Local budget")).toBeTruthy();
  namesReady = true;
  getByRole(root, "button", { name: "Retry" }).click();
  await vi.waitFor(() => expect(within(sidebar()).getByRole("combobox", { name: "Gateway" })).toBeTruthy());
  const before = request.mock.calls.filter(([url]) => url.endsWith("/api/dashboards")).length;
  history.set({ value: "/dashboards?gateway=missing", scroll: false });
  await vi.waitFor(() => expect(getByRole(root, "alert").textContent).toContain('The gateway "missing" is not linked.'));
  expect(dashboard("Local budget")).toBeUndefined();
  expect(request.mock.calls.filter(([url]) => url.endsWith("/api/dashboards"))).toHaveLength(before);
});

it("keeps a navigation-scoped local request alive as the gateway list resolves", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    if (input === "/api/relay/gateways") return Response.json({ gateways: [{ name: "east" }] });
    if (input === "/api/agents") return Response.json([]);
    if (input === "/api/relay/gateways/east/api/dashboards") return Response.json({ owned: [], shared: [] });
    if (input === "/api/dashboards") return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      setTimeout(() => resolve(Response.json({ owned: [row("Local budget", true)], shared: [] })), 10);
    });
    throw new Error(`Unexpected request: ${input}`);
  }));
  const history = createMemoryHistory();
  history.set({ value: "/dashboards" });
  dispose = render(() => <MemoryRouter history={history}>
    <Route path="/dashboards" component={() => <PageNavigationContext.Provider value={() => true}>
      <Dashboards />
    </PageNavigationContext.Provider>} />
  </MemoryRouter>, root);
  await vi.waitFor(() => expect(dashboard("Local budget")).toBeTruthy());
  history.set({ value: "/dashboards?gateway=_local", scroll: false });
  await vi.waitFor(() => {
    expect(dashboard("Local budget")?.textContent).toContain("Local budget");
    expect(dashboard("Local budget")?.textContent).not.toContain("This computer");
  });
  expect(queryByRole(root, "alert")).toBeNull();
});

it("re-reads names on a new visit while the previous visit’s names request is pending", async () => {
  vi.useFakeTimers();
  let attempts = 0;
  let finishOld!: (value: Response) => void;
  const initialNames = new Promise<Response>((resolve) => { finishOld = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (input === "/api/relay/gateways") {
      if (++attempts <= 2) return initialNames.then((response) => response.clone());
      return Response.json({ gateways: [{ name: "Mac-Studio" }] });
    }
    if (input === "/api/agents") return Response.json([]);
    if (input === "/api/dashboards") return Response.json({ owned: [row("Local budget", true)], shared: [] });
    if (input === "/api/relay/gateways/Mac-Studio/api/dashboards") {
      return Response.json({ owned: [{ ...row("Team budget", true), agentId: "agent@Mac-Studio" }], shared: [] });
    }
    throw new Error(`Unexpected request: ${input}`);
  }));
  const history = showPage();
  await vi.advanceTimersByTimeAsync(0);
  expect(dashboard("Local budget")).toBeTruthy();
  expect(within(sidebar()).queryByRole("combobox", { name: "Gateway" })).toBeNull();
  history.set({ value: "/remote-gateways", scroll: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(root.textContent).toContain("Links");
  history.back();
  await vi.advanceTimersByTimeAsync(0);
  expect(dashboard("Team budget")).toBeTruthy();
  finishOld(Response.json({ gateways: [] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(within(sidebar()).getByRole("option", { name: "Mac-Studio" })).toBeTruthy();
  expect(dashboard("Team budget")).toBeTruthy();
});
