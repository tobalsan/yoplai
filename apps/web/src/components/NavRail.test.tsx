// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, getByRole, queryByRole, within } from "@testing-library/dom";
import { MemoryRouter, Route, createMemoryHistory } from "@solidjs/router";
import { render } from "solid-js/web";

window.matchMedia = () => ({ matches: false }) as MediaQueryList;
// The shell opens realtime sockets; keep them offline so a dev server on jsdom's origin cannot answer.
class OfflineSocket {
  readyState = 0;
  onopen = null; onclose = null; onerror = null; onmessage = null;
  send() {}
  close() {}
}
vi.stubGlobal("WebSocket", OfflineSocket);

const { LeftNavShell } = await import("./LeftNavShell");
const { ChatView } = await import("./ChatView");
const { setCapabilitiesForTests, resetCapabilitiesForTests } = await import("../lib/capabilities");
const { setSidebarCollapsedPersistent, sidebarCollapsed } = await import("../lib/layout");
const { startAgentActivity } = await import("../lib/agent-activity");
const { refreshScheduleAlerts } = await import("../lib/schedule-alerts");

function mountShell(response = (_path: string): unknown => ({ items: [] }), history = createMemoryHistory()) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => Response.json(response(String(input))));
  return render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={() => <LeftNavShell />} />
    </MemoryRouter>
  ), document.body);
}

afterEach(() => {
  vi.restoreAllMocks();
  resetCapabilitiesForTests();
  setSidebarCollapsedPersistent(false);
  localStorage.removeItem("yoplai-theme");
});

it("opens local settings from the rail and changes theme without closing the menu", () => {
  setCapabilitiesForTests({});
  const dispose = mountShell();
  try {
    const rail = within(getByRole(document.body, "navigation", { name: "Primary" }));
    const trigger = rail.getByRole("button", { name: "Settings" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const popup = getByRole(document.body, "menu");
    const menu = within(popup);
    const admin = menu.getByRole("menuitem", { name: "Admin" });
    expect(document.activeElement).toBe(admin);
    expect(admin.getAttribute("href")).toBe("/admin/extensions");
    expect(popup.lastElementChild?.textContent).toBe("LocalSingle-user mode");

    const theme = within(menu.getByRole("radiogroup", { name: "Theme" }));
    const light = theme.getByRole("radio", { name: "Light" });
    light.click();
    expect(localStorage.getItem("yoplai-theme")).toBe("light");
    fireEvent.keyDown(light, { key: "ArrowRight" });
    const dark = theme.getByRole("radio", { name: "Dark", checked: true });
    expect(document.activeElement).toBe(dark);
    expect(dark.tabIndex).toBe(0);
    expect(light.tabIndex).toBe(-1);
    expect(localStorage.getItem("yoplai-theme")).toBe("dark");
    expect(rail.getByRole("button", { name: "Settings", expanded: true })).toBe(trigger);

    fireEvent.keyDown(dark, { key: "Escape" });
    expect(queryByRole(document.body, "menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally {
    dispose();
  }
});

it.each([false, true])("toggles the sidebar and presents unread news on the desktop rail (mobile=%s)", async (mobile) => {
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: mobile } as MediaQueryList);
  setCapabilitiesForTests({ multiUser: true, user: { id: `rail-unread-${mobile}` } });
  const dispose = mountShell((path) => {
    if (path.endsWith("/me/durable-mode")) return { enabled: true };
    if (path.endsWith("/me/sidebar-order")) return { agentIds: ["sage"] };
    if (path.endsWith("/agents")) return [{ id: "sage", name: "Sage" }];
    if (path.endsWith("/me/agent-activity")) return {
      agents: { sage: { running: false, unread: true, lastResponseAt: 1, excerpt: "Ready." } },
    };
    return { items: [] };
  });
  const activity = startAgentActivity(() => {});
  try {
    const toolbar = getByRole(document.body, "button", { name: "Toggle sidebar" });
    if (mobile) toolbar.click();
    const rail = () => queryByRole(document.body, "navigation", { name: "Primary" });
    await vi.waitFor(() => expect(getByRole(document.body, "region", { name: "Your agents" })).toBeTruthy());
    expect(rail()).toBeTruthy();
    expect(within(rail()!).queryByRole("img", { name: "New messages" })).toBeNull();
    toolbar.click();
    expect(queryByRole(document.body, "region", { name: "Your agents" })).toBeNull();
    if (mobile) {
      expect(rail()).toBeNull();
      toolbar.click();
      expect(within(rail()!).queryByRole("img", { name: "New messages" })).toBeNull();
    } else {
      expect(within(rail()!).getByRole("img", { name: "New messages" })).toBeTruthy();
    }
  } finally {
    activity.stop();
    dispose();
  }
});

const toggleSidebarForTest = () => getByRole(document.body, "button", { name: "Toggle sidebar" }).click();

it.each([
  ["bare Main", "", ""],
  ["explicit Main", "?session=durable-main", "&session=durable-main"],
])("keeps a run unread, then sends one read mark on return to %s", async (name, mainQuery, runSession) => {
  setCapabilitiesForTests({ multiUser: true, user: { id: `rail-run-reader-${name}` } });
  const history = createMemoryHistory();
  history.set({ value: `/chat/sage?run=job%3Anightly%3A1${runSession}` });
  const calls: string[] = [];
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (init?.method === "PUT" && path.endsWith("/me/agent-read")) { calls.push(String(init.body)); return Response.json({}); }
    if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [] });
    if (path.endsWith("/me/durable-mode")) return Response.json({ enabled: true });
    if (path.endsWith("/me/sidebar-order")) return Response.json({ agentIds: ["sage"] });
    if (path.endsWith("/threads") || path.endsWith("/links")) return Response.json([]);
    if (path.endsWith("/agents/sage")) return Response.json({ id: "sage", name: "Sage", durable: true });
    if (path.endsWith("/agents")) return Response.json([{ id: "sage", name: "Sage" }]);
    if (path.endsWith("/me/agent-activity")) return Response.json({
      agents: { sage: { running: false, unread: true, lastResponseAt: 5, lastResponseThread: null, excerpt: "Ready." } },
    });
    if (path.split("?")[0].endsWith("/feed")) return Response.json({
      items: [{ id: "reply", role: "assistant", text: "Ready.", timestamp: 5, toolCallCount: 0 }],
      hasBefore: false, hasAfter: false, live: null,
    });
    return Response.json({ items: [] });
  });
  const dispose = render(() => (
    <MemoryRouter history={history} root={(props) => <LeftNavShell>{props.children}</LeftNavShell>}>
      <Route path="/chat/:agentId" component={ChatView} />
    </MemoryRouter>
  ), document.body);
  const activity = startAgentActivity(() => {});
  try {
    const primary = () => within(getByRole(document.body, "navigation", { name: "Primary" }));
    await vi.waitFor(() => expect(getByRole(document.body, "region", { name: "Your agents" })).toBeTruthy());
    toggleSidebarForTest();
    await vi.waitFor(() => expect(primary().getByRole("img", { name: "New messages" })).toBeTruthy());
    expect(calls).toEqual([]);
    toggleSidebarForTest();
    history.set({ value: `/chat/sage${mainQuery}` });
    const mark = JSON.stringify({ agentId: "sage", seenAt: 5 });
    await vi.waitFor(() => expect(calls).toEqual([mark]));
    await activity.refresh();
    expect(calls).toEqual([mark]);
  } finally {
    activity.stop();
    dispose();
  }
});

const railButtons = () => Array.from(document.querySelectorAll<HTMLElement>(".nav-rail .nav-rail-button"))
  .map((button) => button.getAttribute("aria-label"));

it("orders the rail Chats, Search, Board, Orchestrator, Agents, Skills, Dashboards, with the gear last", () => {
  setCapabilitiesForTests({ extensions: { projects: true, orchestrator: true } });
  const dispose = mountShell();
  try {
    expect(railButtons()).toEqual(["Chats", "Search", "Board", "Orchestrator", "Agents", "Skills", "Dashboards", "Settings"]);
    const rail = within(getByRole(document.body, "navigation", { name: "Primary" }));
    expect(rail.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/projects", "/orchestrator", "/agents", "/skills", "/dashboards",
    ]);
    expect(rail.queryByRole("link", { name: "Admin" })).toBeNull();
    expect(rail.queryByRole("link", { name: "Teams" })).toBeNull();
  } finally {
    dispose();
  }
});

it("leaves out Board and Orchestrator when their extensions are off", () => {
  setCapabilitiesForTests({ extensions: {} });
  const dispose = mountShell();
  try {
    expect(railButtons()).toEqual(["Chats", "Search", "Agents", "Skills", "Dashboards", "Settings"]);
  } finally {
    dispose();
  }
});

it.each([false, true])("has no brand button, in the browser or the desktop window (desktop=%s)", (desktop) => {
  if (desktop) document.documentElement.setAttribute("data-yoplai-desktop", "");
  setCapabilitiesForTests({ branding: { name: "Acme", logo: "/logo.png" } });
  const dispose = mountShell();
  try {
    expect(railButtons()).not.toContain("Acme");
    expect(railButtons()).not.toContain("Yoplai");
    expect(document.querySelector(".nav-rail img")).toBeNull();
  } finally {
    dispose();
    document.documentElement.removeAttribute("data-yoplai-desktop");
  }
});

describe("gear", () => {
  const gear = () => within(getByRole(document.body, "navigation", { name: "Primary" })).getByRole("button", { name: "Settings" });

  it.each([
    ["/admin/users", true], ["/admin/extensions", true], ["/account/settings", true], ["/account/connections", true],
    ["/account/gateway-links", true], ["/remote-gateways", true],
    ["/", false], ["/chat/x", false], ["/agents", false], ["/skills", false], ["/archive", false],
  ])("on %s is current: %s", (path, current) => {
    setCapabilitiesForTests({});
    const history = createMemoryHistory();
    history.set({ value: path });
    const dispose = mountShell(undefined, history);
    try {
      expect(gear().getAttribute("aria-current")).toBe(current ? "page" : null);
    } finally {
      dispose();
    }
  });

  it("lists Admin, Account settings, Archive, Theme and who you are, and nothing about pairings or linked gateways", async () => {
    setCapabilitiesForTests({ relayLink: { available: true } });
    const dispose = mountShell((path) => path.endsWith("/gateways") ? { gateways: [{ name: "east" }] } : { items: [] });
    try {
      gear().click();
      const menu = getByRole(document.body, "menu");
      expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual(["Admin", "Account settings", "Archive"]);
      expect(within(menu).getByRole("menuitem", { name: "Account settings" }).getAttribute("href")).toBe("/account/settings");
      expect(within(menu).getByRole("menuitem", { name: "Archive" }).getAttribute("href")).toBe("/archive");
      expect(within(menu).getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
      expect(menu.lastElementChild?.textContent).toBe("LocalSingle-user mode");
      for (const gone of ["Pairings", "Link gateway", "Linked devices"]) expect(within(menu).queryByRole("menuitem", { name: gone })).toBeNull();
    } finally {
      dispose();
    }
  });
});

const rail = () => within(getByRole(document.body, "navigation", { name: "Primary" }));
const slot = () => document.querySelector<HTMLElement>(".agent-sidebar-slot");
const pointerOver = (target: Element) => fireEvent(target, new MouseEvent("pointerover", { bubbles: true }));

it("labels Chats and Agents and marks the current page", async () => {
  setCapabilitiesForTests({});
  const history = createMemoryHistory();
  history.set({ value: "/chat/x" });
  const dispose = mountShell(undefined, history);
  try {
    const agents = rail().getByRole("link", { name: "Agents" });
    expect(agents.getAttribute("href")).toBe("/agents");
    expect(rail().getByRole("button", { name: "Chats" }).getAttribute("aria-current")).toBe("page");
    expect(agents.getAttribute("aria-current")).toBeNull();
    history.set({ value: "/agents/sage/edit" });
    await vi.waitFor(() => expect(agents.getAttribute("aria-current")).toBe("page"));
    expect(rail().getByRole("link", { name: "Chats" }).getAttribute("aria-current")).toBeNull();
  } finally {
    dispose();
  }
});

it("shows the schedule alert dot on Agents, not Chats", async () => {
  setCapabilitiesForTests({});
  const dispose = mountShell((path) => path.endsWith("/schedule-alerts") ? [{ agentId: "sage" }] : { items: [] });
  try {
    await refreshScheduleAlerts();
    await vi.waitFor(() => expect(rail().getByRole("img", { name: "Jobs paused for credentials" })).toBeTruthy());
    expect(within(rail().getByRole("link", { name: "Agents" })).getByRole("img", { name: "Jobs paused for credentials" })).toBeTruthy();
    expect(within(rail().getByRole("button", { name: "Chats" })).queryByRole("img")).toBeNull();
  } finally {
    dispose();
  }
});

describe("Chats peek", () => {
  const open = async () => {
    setCapabilitiesForTests({});
    setSidebarCollapsedPersistent(true);
    const dispose = mountShell();
    const chats = rail().getByRole("button", { name: "Chats" });
    chats.click();
    await vi.waitFor(() => expect(chats.getAttribute("aria-expanded")).toBe("true"));
    return { dispose, chats };
  };
  afterEach(() => {
    vi.useRealTimers();
    document.querySelectorAll(".session-menu").forEach((el) => el.remove());
  });

  it("is a button that peeks without changing the persisted state", async () => {
    setCapabilitiesForTests({});
    setSidebarCollapsedPersistent(true);
    const dispose = mountShell();
    try {
      const chats = rail().getByRole("button", { name: "Chats" });
      expect(chats.getAttribute("aria-expanded")).toBe("false");
      expect(slot()!.getAttribute("aria-hidden")).toBe("true");
      chats.click();
      await vi.waitFor(() => expect(chats.getAttribute("aria-expanded")).toBe("true"));
      expect(chats.getAttribute("aria-controls")).toBe(slot()!.id);
      expect(slot()!.classList.contains("agent-sidebar-peek")).toBe(true);
      expect(slot()!.getAttribute("aria-hidden")).toBeNull();
      expect(sidebarCollapsed()).toBe(true);
      expect(localStorage.getItem("yoplai:sidebar-collapsed")).toBe("true");
      chats.click();
      expect(chats.getAttribute("aria-expanded")).toBe("false");
    } finally {
      dispose();
    }
  });

  it("switches a docked sidebar to auto-collapse and turns it into the overlay in place", async () => {
    setCapabilitiesForTests({});
    setSidebarCollapsedPersistent(false);
    const history = createMemoryHistory();
    history.set({ value: "/chat/x" });
    const dispose = mountShell(undefined, history);
    try {
      const chats = rail().getByRole("button", { name: "Chats" });
      expect(chats.getAttribute("aria-expanded")).toBe("false");
      chats.click();
      await vi.waitFor(() => expect(chats.getAttribute("aria-expanded")).toBe("true"));
      expect(sidebarCollapsed()).toBe(true);
      expect(localStorage.getItem("yoplai:sidebar-collapsed")).toBe("true");
      expect(slot()!.classList.contains("agent-sidebar-peek")).toBe(true);
      expect(slot()!.classList.contains("agent-sidebar-peek-static")).toBe(true);
      expect(history.get()).toBe("/chat/x");
      vi.useFakeTimers();
      pointerOver(slot()!);
      pointerOver(document.body);
      vi.advanceTimersByTime(251);
      expect(chats.getAttribute("aria-expanded")).toBe("false");
    } finally {
      dispose();
    }
  });

  it("dismisses the peek when selecting the current Durable agent without leaving it", async () => {
    setCapabilitiesForTests({ multiUser: true, user: { id: "rail-current-agent" } });
    setSidebarCollapsedPersistent(true);
    const history = createMemoryHistory();
    history.set({ value: "/chat/sage" });
    const dispose = mountShell((path) => {
      if (path.endsWith("/top-extensions")) return { extensions: [], mcp: [] };
      if (path.endsWith("/me/durable-mode")) return { enabled: true };
      if (path.endsWith("/me/sidebar-order")) return { agentIds: ["sage"] };
      if (path.endsWith("/agents")) return [{ id: "sage", name: "Sage" }];
      return { items: [] };
    }, history);
    try {
      const chats = rail().getByRole("button", { name: "Chats" });
      chats.click();
      await vi.waitFor(() => expect(chats.getAttribute("aria-expanded")).toBe("true"));
      const agent = await within(slot()!).findByRole("link", { name: "Sage" });
      pointerOver(agent);
      fireEvent.click(agent, { ctrlKey: true });
      expect(chats.getAttribute("aria-expanded")).toBe("true");
      agent.click();
      expect(chats.getAttribute("aria-expanded")).toBe("false");
      expect(history.get()).toBe("/chat/sage");
      expect(localStorage.getItem("yoplai:sidebar-collapsed")).toBe("true");
    } finally {
      dispose();
    }
  });

  it("closes 250 ms after the pointer leaves, unless it comes back", async () => {
    const { dispose, chats } = await open();
    vi.useFakeTimers();
    try {
      pointerOver(slot()!);
      pointerOver(document.body);
      vi.advanceTimersByTime(200);
      pointerOver(chats);
      vi.advanceTimersByTime(500);
      expect(chats.getAttribute("aria-expanded")).toBe("true");
      pointerOver(document.body);
      vi.advanceTimersByTime(249);
      expect(chats.getAttribute("aria-expanded")).toBe("true");
      vi.advanceTimersByTime(2);
      expect(chats.getAttribute("aria-expanded")).toBe("false");
    } finally {
      dispose();
    }
  });

  it("stays open while a menu is open and closes once it is gone", async () => {
    const { dispose, chats } = await open();
    vi.useFakeTimers();
    try {
      const menu = document.body.appendChild(document.createElement("div"));
      menu.className = "session-menu";
      pointerOver(slot()!);
      pointerOver(document.body);
      vi.advanceTimersByTime(1000);
      expect(chats.getAttribute("aria-expanded")).toBe("true");
      menu.remove();
      vi.advanceTimersByTime(250);
      expect(chats.getAttribute("aria-expanded")).toBe("false");
    } finally {
      dispose();
    }
  });

  it("closes on Escape and returns focus to Chats", async () => {
    const { dispose, chats } = await open();
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(chats.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(chats);
    } finally {
      dispose();
    }
  });

  it("closes on navigation", async () => {
    setCapabilitiesForTests({});
    setSidebarCollapsedPersistent(true);
    const history = createMemoryHistory();
    const dispose = mountShell(undefined, history);
    try {
      const chats = rail().getByRole("button", { name: "Chats" });
      chats.click();
      await vi.waitFor(() => expect(chats.getAttribute("aria-expanded")).toBe("true"));
      history.set({ value: "/chat/other" });
      await vi.waitFor(() => expect(chats.getAttribute("aria-expanded")).toBe("false"));
    } finally {
      dispose();
    }
  });

  it.each(["/agents", "/skills", "/dashboards", "/account/settings"])("is a plain link on %s that leaves the collapsed state alone", async (path) => {
    setCapabilitiesForTests({});
    setSidebarCollapsedPersistent(true);
    const history = createMemoryHistory();
    history.set({ value: path });
    const dispose = mountShell(undefined, history);
    try {
      expect(rail().queryByRole("button", { name: "Chats" })).toBeNull();
      const chats = rail().getByRole("link", { name: "Chats" });
      expect(chats.getAttribute("href")).toBe("/");
      expect(chats.getAttribute("aria-current")).toBeNull();
      chats.click();
      expect(localStorage.getItem("yoplai:sidebar-collapsed")).toBe("true");
      expect(slot()).toBeNull();
    } finally {
      dispose();
    }
  });

  it("docks when the sidebar is toggled while peeking", async () => {
    const { dispose } = await open();
    try {
      getByRole(document.body, "button", { name: "Toggle sidebar" }).click();
      await vi.waitFor(() => expect(sidebarCollapsed()).toBe(false));
      expect(rail().getByRole("button", { name: "Chats" }).getAttribute("aria-expanded")).toBe("false");
      expect(slot()!.classList.contains("agent-sidebar-hidden")).toBe(false);
      expect(slot()!.getAttribute("aria-hidden")).toBeNull();
    } finally {
      dispose();
    }
  });
});
