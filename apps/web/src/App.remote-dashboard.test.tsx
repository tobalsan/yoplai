// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, getByRole, getByTitle, queryByRole, waitFor, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import App from "./App";
import { resetCapabilitiesForTests } from "./lib/capabilities";

const ID = "d".repeat(32);
const NEXT = "e".repeat(32);
const origin = window.location.origin;
const handleOf = (n: number) => String(n).padStart(43, "h");
const meta = { dashboardId: ID, agentId: "agent-7", canWrite: true, canEdit: true, chat: { sessionId: "sess-1" }, annotation: true };
const localReport = {
  id: ID, title: "Local report", agentId: "iris", agentName: "Iris",
  link: `http://localhost:4000/d/${ID}`, chatHref: `/chat/iris?session=review&dashboard=${ID}`,
  params: [], updatedAt: "2026-11-28T16:12:00Z", pinned: true,
};
const linkedReport = {
  ...localReport, title: "Linked report", agentId: "agent-7@east", agentName: "Ray",
  chatHref: "/chat/agent-7?session=from-list",
};

let root: HTMLDivElement;
let dispose: (() => void) | undefined;
let prepareBodies: Array<Record<string, unknown>>;
let hasAgentAccess: boolean;
class Socket {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  onopen?: () => void;
  constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
  send() {}
  close() { this.readyState = 3; }
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  prepareBodies = [];
  hasAgentAccess = true;
  history.replaceState({}, "", "/");
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/capabilities") return Response.json({ multiUser: false, extensions: [], agents: [], apps: { available: false }, version: "test" });
    if (path === "/api/relay/gateways") return Response.json({ gateways: [{ name: "east" }] });
    if (path === "/api/dashboards") return Response.json({ owned: [localReport], shared: [] });
    if (path === "/api/relay/gateways/east/api/capabilities") return Response.json({ version: 2, multiUser: true, extensions: {}, agents: [] });
    if (path === "/api/relay/gateways/east/api/dashboards") return Response.json({ owned: [], shared: [linkedReport] });
    if (path === "/api/relay/dashboard-views") {
      const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
      prepareBodies.push(body);
      const n = prepareBodies.length;
      return Response.json({
        handle: handleOf(n), instance: `instance-${n}`, shellUrl: `/api/relay/dashboard-views/${handleOf(n)}/shell`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(), gateway: body.gateway, dashboardId: body.dashboardId,
      }, { status: 201 });
    }
    if (path === "/api/relay/dashboard-views/read") {
      const dashboardId = prepareBodies.at(-1)!.dashboardId;
      return Response.json({
        expiresAt: new Date(Date.now() + 60_000).toISOString(), state: "delivered", gateway: "east", dashboardId,
        meta: { ...meta, dashboardId, chat: hasAgentAccess ? meta.chat : null, annotation: hasAgentAccess },
      });
    }
    return Response.json([]);
  }));
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => {
  dispose?.();
  root.remove();
  resetCapabilitiesForTests();
  vi.unstubAllGlobals();
});

const shell = (title = "Linked report") => getByTitle(root, `${title} dashboard`) as HTMLIFrameElement;
const fromShell = (frame: HTMLIFrameElement, n: number, event: string, extra: Record<string, unknown> = {}) =>
  window.dispatchEvent(new MessageEvent("message", { data: { channel: "yoplai-shell", instance: `instance-${n}`, event, ...extra }, source: frame.contentWindow, origin }));

it("opens a local dashboard in the app on a fresh visit", async () => {
  history.replaceState({}, "", `/dashboards/${ID}?week=3`);
  dispose = render(() => <App />, root);
  const page = await waitFor(() => {
    const page = within(getByRole(root, "main"));
    expect(page.getByRole("heading", { name: "Local report", level: 1 })).toBeTruthy();
    return page;
  });
  expect(page.getByText(/^Built by Iris on This computer · Updated /)).toBeTruthy();
  expect(page.getByRole("link", { name: "Your dashboards" }).getAttribute("href")).toBe("/dashboards");
  expect(page.getByRole("link", { name: "Ask Iris" }).getAttribute("href")).toBe(`/chat/iris?session=review&dashboard=${ID}`);
  const open = page.getByRole("link", { name: "Open in new tab" });
  expect(open.getAttribute("href")).toBe(`http://localhost:4000/d/${ID}`);
  expect(open.getAttribute("target")).toBe("_blank");
  expect(open.getAttribute("rel")).toBe("noopener noreferrer");
  expect(page.getByTitle("Local report dashboard").getAttribute("src")).toBe(`/d/${ID}`);
  expect(page.queryByRole("link", { name: "Open in browser" })).toBeNull();
});

it("opens a linked dashboard with Ask based on checked access and follows its history", async () => {
  history.replaceState({}, "", `/remote-dashboards/east/${ID}?week=3`);
  dispose = render(() => <App />, root);
  await waitFor(() => expect(prepareBodies).toHaveLength(1));
  expect(prepareBodies[0]).toMatchObject({ gateway: "east", dashboardId: ID, query: "week=3" });
  await waitFor(() => expect(shell().getAttribute("src")).toBe(`/api/relay/dashboard-views/${handleOf(1)}/shell`));
  const page = within(getByRole(root, "main"));
  expect(page.getByRole("heading", { name: "Linked report", level: 1 })).toBeTruthy();
  expect(page.getByText(/^Built by Ray on east · Updated /)).toBeTruthy();
  expect(page.getByRole("link", { name: "Shared with me" }).getAttribute("href")).toBe("/dashboards?view=shared");
  const open = page.getByRole("link", { name: "Open in new tab" });
  expect(open.getAttribute("href")).toBe(`/remote-dashboards/east/${ID}?week=3`);
  expect(open.getAttribute("target")).toBe("_blank");
  expect(open.getAttribute("rel")).toBe("noopener noreferrer");
  expect(page.queryByRole("link", { name: "Ask Ray" })).toBeNull();
  expect(page.queryByRole("button", { name: "Copy link" })).toBeNull();
  // The address bar holds the public route only.
  expect(location.pathname + location.search).toBe(`/remote-dashboards/east/${ID}?week=3`);
  const frame = shell();
  fromShell(frame, 1, "renderer-loaded");
  fromShell(frame, 1, "renderer-ready");
  await waitFor(() => expect(page.getByRole("link", { name: "Ask Ray" }).getAttribute("href")).toBe(`/chat/agent-7%40east?session=sess-1&dashboard=${ID}`));

  // A dashboard link of the same gateway moves the route and prepares a fresh view.
  fromShell(frame, 1, "link-request", { href: `${origin}/api/relay/dashboard-views/${NEXT}/?week=4` });
  await waitFor(() => expect(location.pathname + location.search).toBe(`/remote-dashboards/east/${NEXT}?week=4`));
  await waitFor(() => expect(prepareBodies).toHaveLength(2));
  expect(prepareBodies[1]).toMatchObject({ gateway: "east", dashboardId: NEXT, query: "week=4" });
  expect(queryByRole(root, "link", { name: /^Ask / })).toBeNull();
  await waitFor(() => expect(shell("Dashboard").getAttribute("src")).toContain(handleOf(2)));
  expect(shell("Dashboard")).not.toBe(frame);
  fromShell(shell("Dashboard"), 2, "renderer-loaded");
  fromShell(shell("Dashboard"), 2, "renderer-ready");
  await waitFor(() => expect(page.getByRole("link", { name: "Ask agent" }).getAttribute("href"))
    .toBe(`/chat/agent-7%40east?session=sess-1&dashboard=${NEXT}`));

  // Back prepares a new view of the first dashboard. The old frame never returns.
  hasAgentAccess = false;
  history.back();
  await waitFor(() => expect(prepareBodies).toHaveLength(3));
  expect(prepareBodies[2]).toMatchObject({ dashboardId: ID, query: "week=3" });
  await waitFor(() => expect(shell().getAttribute("src")).toContain(handleOf(3)));
  fromShell(shell(), 3, "renderer-loaded");
  fromShell(shell(), 3, "renderer-ready");
  await waitFor(() => expect(page.queryByRole("status")).toBeNull());
  expect(queryByRole(root, "link", { name: /^Ask / })).toBeNull();
});

it("marks only the open linked dashboard current on a cold visit with a same-ID local pin", async () => {
  history.replaceState({}, "", `/remote-dashboards/east/${ID}?gateway=_local&view=shared`);
  dispose = render(() => <App />, root);
  await waitFor(() => expect(prepareBodies[0]).toMatchObject({
    gateway: "east", dashboardId: ID, query: "gateway=_local&view=shared",
  }));
  const sidebar = within(getByRole(root, "navigation", { name: "Dashboards" }));
  await waitFor(() => expect((sidebar.getByRole("combobox", { name: "Gateway" }) as HTMLSelectElement).value).toBe(""));
  expect(sidebar.getByRole("link", { name: "Your dashboards" }).getAttribute("href")).toBe("/dashboards");
  expect((await sidebar.findByRole("link", { name: /^Shared with me/ })).getAttribute("href")).toBe("/dashboards?view=shared");
  await waitFor(() => expect(sidebar.getByRole("link", { name: "Linked report", current: "page" }).getAttribute("href"))
    .toBe(`/remote-dashboards/east/${ID}`));
  const local = sidebar.getByRole("link", { name: "Local report" });
  expect(local.getAttribute("href")).toBe(`/dashboards/${ID}`);
  expect(local.getAttribute("target")).toBeNull();
  expect(local.getAttribute("aria-current")).toBeNull();
  expect(sidebar.getAllByRole("link", { current: "page" })).toHaveLength(1);
});

it("follows list and pinned links in the same tab, and returns to the remembered list", async () => {
  history.replaceState({}, "", "/dashboards?gateway=_local");
  dispose = render(() => <App />, root);
  const open = await waitFor(() => getByRole(root, "link", { name: "Open" }));
  expect(open.getAttribute("href")).toBe(`/dashboards/${ID}`);
  expect(open.getAttribute("target")).toBeNull();
  const rowTitle = getByRole(getByRole(root, "main"), "link", { name: /^Local report/ });
  expect(rowTitle.getAttribute("href")).toBe(`/dashboards/${ID}`);
  fireEvent.click(open);
  await waitFor(() => expect(location.pathname).toBe(`/dashboards/${ID}`));
  const sidebar = within(getByRole(root, "navigation", { name: "Dashboards" }));
  const current = await waitFor(() => sidebar.getByRole("link", { name: "Local report", current: "page" }));
  expect(current.getAttribute("target")).toBeNull();
  expect(sidebar.getByRole("link", { name: "Linked report" }).getAttribute("aria-current")).toBeNull();
  const back = within(getByRole(root, "main")).getByRole("link", { name: "Your dashboards" });
  expect(back.getAttribute("href")).toBe("/dashboards?gateway=_local");
  fireEvent.click(back);
  await waitFor(() => expect(location.pathname + location.search).toBe("/dashboards?gateway=_local"));
  fireEvent.click(await waitFor(() => sidebar.getByRole("link", { name: "Local report" })));
  await waitFor(() => expect(location.pathname).toBe(`/dashboards/${ID}`));
  history.back();
  await waitFor(() => expect(location.pathname + location.search).toBe("/dashboards?gateway=_local"));
});

it("removes the current pinned shortcut when an unpin finishes after opening its dashboard", async () => {
  const fetchApp = vi.mocked(fetch).getMockImplementation()!;
  let finishUnpin: (response: Response) => void = () => { throw new Error("Unpin request did not start"); };
  vi.mocked(fetch).mockImplementation((input, init) => {
    if (input === `/api/dashboards/${ID}/pin` && init?.method === "DELETE") {
      return new Promise((resolve) => { finishUnpin = resolve; });
    }
    return fetchApp(input, init);
  });
  history.replaceState({}, "", "/dashboards?gateway=_local");
  dispose = render(() => <App />, root);
  const more = await waitFor(() => getByRole(root, "button", { name: "More actions for Local report" }));
  fireEvent.click(more);
  fireEvent.click(getByRole(root, "menuitem", { name: "Unpin" }));
  fireEvent.click(getByRole(root, "link", { name: "Open" }));
  const sidebar = within(getByRole(root, "navigation", { name: "Dashboards" }));
  await waitFor(() => expect(sidebar.getByRole("link", { name: "Local report", current: "page" })).toBeTruthy());
  finishUnpin(Response.json({ ok: true, pinned: false }));
  await waitFor(() => expect(sidebar.queryByRole("link", { name: "Local report" })).toBeNull());
  expect(getByRole(root, "heading", { name: "Local report", level: 1 })).toBeTruthy();
});

it("shows a visible failure with Reload on the public route when the gateway refuses", async () => {
  vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/capabilities") return Response.json({ multiUser: false, extensions: [], agents: [], apps: { available: false }, version: "test" });
    if (path === "/api/relay/dashboard-views") return Response.json({ error: "unknown_gateway" }, { status: 404 });
    if (path === "/api/dashboards") return Response.json({ owned: [], shared: [] });
    return Response.json([]);
  });
  history.replaceState({}, "", `/remote-dashboards/west/${ID}`);
  dispose = render(() => <App />, root);
  await waitFor(() => expect(getByRole(root, "alert").textContent).toContain("No linked gateway has this name."));
  fireEvent.click(getByRole(root, "button", { name: "Reload" }));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([path]) => String(path) === "/api/relay/dashboard-views")).toHaveLength(2));
});

it("shows the Agents heading in the toolbar with the sidebar toggle", async () => {
  history.replaceState({}, "", "/agents");
  dispose = render(() => <App />, root);
  await waitFor(() => {
    const toolbar = within(getByRole(root, "banner"));
    expect(toolbar.getByRole("heading", { name: "Agents", level: 1 })).toBeTruthy();
    expect(toolbar.getByRole("button", { name: "Toggle sidebar" })).toBeTruthy();
  });
  expect(within(root).getAllByRole("heading", { name: "Agents", level: 1 })).toHaveLength(1);
});
