// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, findByRole, getByRole, queryByRole, within } from "@testing-library/dom";
import { MemoryRouter, Route, createMemoryHistory } from "@solidjs/router";
import { createSignal, Show, type Accessor } from "solid-js";
import { render } from "solid-js/web";

window.matchMedia = () => Object.assign(new EventTarget(), { matches: false }) as MediaQueryList;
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
const { resetLocalProfileForTests } = await import("../api/local-profile");
const { setSidebarCollapsedPersistent, sidebarCollapsed, toggleSidebarCollapsed } = await import("../lib/layout");
const { startAgentActivity } = await import("../lib/agent-activity");
const { refreshScheduleAlerts } = await import("../lib/schedule-alerts");
const { sectionSidebars } = await import("./SectionSidebars");
const { SidebarChild, SidebarGroup, SidebarItem, SidebarNav } = await import("./SidebarLayout");
const { Skills } = await import("../pages/Skills");

function mountShell(
  response = (_path: string): unknown => ({ items: [] }),
  history = createMemoryHistory(),
  pendingLocation?: Accessor<{ pathname: string; search: string } | undefined>,
) {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => Response.json(response(String(input))));
  return render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={() => <LeftNavShell pendingLocation={pendingLocation} />} />
    </MemoryRouter>
  ), document.body);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetCapabilitiesForTests();
  resetLocalProfileForTests();
  setSidebarCollapsedPersistent(false);
  localStorage.removeItem("mage-theme");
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
    const settings = menu.getByRole("menuitem", { name: "Settings" });
    expect(document.activeElement).toBe(settings);
    expect(settings.getAttribute("href")).toBe("/settings");
    expect(menu.getByRole("menuitem", { name: "Local user Add your name and email" }).getAttribute("href")).toBe("/settings/general");

    const theme = within(menu.getByRole("radiogroup", { name: "Theme" }));
    const light = theme.getByRole("radio", { name: "Light" });
    light.click();
    expect(localStorage.getItem("mage-theme")).toBe("light");
    fireEvent.keyDown(light, { key: "ArrowRight" });
    const dark = theme.getByRole("radio", { name: "Dark", checked: true });
    expect(document.activeElement).toBe(dark);
    expect(dark.tabIndex).toBe(0);
    expect(light.tabIndex).toBe(-1);
    expect(localStorage.getItem("mage-theme")).toBe("dark");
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
  vi.spyOn(window, "matchMedia").mockImplementation(() => Object.assign(new EventTarget(), { matches: false }) as MediaQueryList);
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

it("omits Board even with a legacy capability and keeps the remaining rail order", () => {
  setCapabilitiesForTests({ extensions: { projects: true, orchestrator: true } });
  const dispose = mountShell();
  try {
    expect(railButtons()).toEqual(["Chats", "Search", "Orchestrator", "Agents", "Skills", "Dashboards", "Artifacts", "Settings"]);
    const rail = within(getByRole(document.body, "navigation", { name: "Primary" }));
    expect(rail.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/", "/orchestrator", "/agents", "/skills", "/dashboards", "/artifacts",
    ]);
    expect(rail.queryByRole("link", { name: "Admin" })).toBeNull();
    expect(rail.queryByRole("link", { name: "Teams" })).toBeNull();
  } finally {
    dispose();
  }
});

it("leaves out Orchestrator when its extension is off", () => {
  setCapabilitiesForTests({ extensions: {} });
  const dispose = mountShell();
  try {
    expect(railButtons()).toEqual(["Chats", "Search", "Agents", "Skills", "Dashboards", "Artifacts", "Settings"]);
  } finally {
    dispose();
  }
});

it("returns to the last Skills gateway from the rail and lets the URL reset it", async () => {
  const history = createMemoryHistory();
  history.set({ value: "/skills?view=agents&gateway=east" });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/api/relay/gateways") return Response.json({ gateways: [{ name: "east" }] });
    if (path.endsWith("/api/skills")) return Response.json({ mine: [], sharedWithMe: [], agent: [] });
    return Response.json({});
  });
  const dispose = render(() => (
    <MemoryRouter history={history} root={(props) => <LeftNavShell>{props.children}</LeftNavShell>}>
      <Route path="/skills" component={Skills} />
      <Route path="/agents" component={() => <h1>Agents</h1>} />
    </MemoryRouter>
  ), document.body);
  try {
    const rail = within(getByRole(document.body, "navigation", { name: "Primary" }));
    rail.getByRole("link", { name: "Agents" }).click();
    await vi.waitFor(() => expect(history.get()).toBe("/agents"));
    expect(rail.getByRole("link", { name: "Skills" }).getAttribute("href")).toBe("/skills?gateway=east");
    rail.getByRole("link", { name: "Skills" }).click();
    await vi.waitFor(() => expect(history.get()).toBe("/skills?gateway=east"));
    history.set({ value: "/skills" });
    await vi.waitFor(() => expect(rail.getByRole("link", { name: "Skills" }).getAttribute("href")).toBe("/skills"));
  } finally { dispose(); }
});

it.each([false, true])("shows the configured logo above Chats and links it home (desktop=%s)", async (desktop) => {
  if (desktop) document.documentElement.setAttribute("data-mage-desktop", "");
  setCapabilitiesForTests({ branding: { name: "Acme", logo: "/api/branding/logo" } });
  const history = createMemoryHistory();
  history.set({ value: "/skills" });
  const dispose = mountShell(undefined, history);
  try {
    expect(railButtons().slice(0, 2)).toEqual(["Acme home", "Chats"]);
    const brand = within(getByRole(document.body, "navigation", { name: "Primary" })).getByRole("link", { name: "Acme home" });
    expect(brand.querySelector("img")?.getAttribute("src")).toBe("/api/branding/logo");
    expect(brand.getAttribute("aria-current")).toBeNull();
    brand.click();
    await vi.waitFor(() => expect(history.get()).toBe("/"));
  } finally {
    dispose();
    document.documentElement.removeAttribute("data-mage-desktop");
  }
});

it.each([
  ["no branding", undefined],
  ["a name but no logo", { name: "Acme" }],
])("has no brand button with %s", (_label, branding) => {
  setCapabilitiesForTests(branding ? { branding } : {});
  const dispose = mountShell();
  try {
    expect(railButtons()[0]).toBe("Chats");
    expect(document.querySelector(".nav-rail img")).toBeNull();
  } finally {
    dispose();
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

  it("lists Settings, Archive, Theme and who you are, and nothing about pairings or linked gateways", async () => {
    setCapabilitiesForTests({ relayLink: { available: true } });
    const dispose = mountShell((path) => path.endsWith("/gateways") ? { gateways: [{ name: "east" }] } : { items: [] });
    try {
      gear().click();
      const menu = getByRole(document.body, "menu");
      expect(within(menu).getAllByRole("menuitem")).toHaveLength(3);
      expect(within(menu).getByRole("menuitem", { name: "Settings" }).getAttribute("href")).toBe("/settings");
      expect(within(menu).getByRole("menuitem", { name: "Archive" }).getAttribute("href")).toBe("/archive");
      expect(within(menu).getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
      expect(within(menu).getByRole("menuitem", { name: "Local user Add your name and email" })).toBeTruthy();
      for (const gone of ["Pairings", "Link gateway", "Linked devices"]) expect(within(menu).queryByRole("menuitem", { name: gone })).toBeNull();
    } finally {
      dispose();
    }
  });
});

const rail = () => within(getByRole(document.body, "navigation", { name: "Primary" }));
function pointer(target: Element, type: "pointerover" | "pointerout" | "pointerdown", relatedTarget: EventTarget | null = null, pointerType = "mouse") {
  const event = new MouseEvent(type, { bubbles: true, relatedTarget });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  fireEvent(target, event);
}
const pointerOver = (target: Element) => pointer(target, "pointerover");

it("labels Chats and Agents and marks the current page", async () => {
  setCapabilitiesForTests({});
  const history = createMemoryHistory();
  history.set({ value: "/chat/x" });
  const dispose = mountShell(undefined, history);
  try {
    const agents = rail().getByRole("link", { name: "Agents" });
    expect(agents.getAttribute("href")).toBe("/agents");
    expect(rail().getByRole("link", { name: "Chats" }).getAttribute("aria-current")).toBe("page");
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
    expect(within(rail().getByRole("link", { name: "Chats" })).queryByRole("img")).toBeNull();
  } finally {
    dispose();
  }
});

describe("collapsed rail hover peek", () => {
  const agentSidebar = () => queryByRole(document.body, "complementary", { name: "Agent sidebar" });

  function mountCollapsed(path = "/", response?: (path: string) => unknown) {
    setSidebarCollapsedPersistent(true);
    const history = createMemoryHistory();
    history.set({ value: path });
    return { dispose: mountShell(response, history), history };
  }

  function hoverChats() {
    const chats = rail().getByRole("link", { name: "Chats" });
    pointerOver(chats);
    vi.advanceTimersByTime(75);
    return chats;
  }

  afterEach(() => {
    delete sectionSidebars.skills;
    delete sectionSidebars.dashboards;
    delete sectionSidebars.settings;
  });


  it("holds the overlay with a focused gateway picker, including a native select", () => {
    vi.useFakeTimers();
    sectionSidebars.skills = () => (
      <nav aria-label="Skills sidebar">
        <select aria-label="Gateway"><option>Local</option></select>
        <button type="button" aria-haspopup="listbox" aria-expanded="true">Pick gateway</button>
        <button type="button" aria-expanded="true">Projects</button>
      </nav>
    );
    setSidebarCollapsedPersistent(true);
    const dispose = mountShell();
    try {
      pointerOver(rail().getByRole("link", { name: "Skills" }));
      vi.advanceTimersByTime(75);
      const skills = getByRole(document.body, "navigation", { name: "Skills sidebar" });
      within(skills).getByRole("combobox", { name: "Gateway" }).focus();
      pointer(skills, "pointerout", document.body);
      vi.advanceTimersByTime(600);
      expect(skills.closest("[aria-hidden='true']")).toBeNull();
      within(skills).getByRole("button", { name: "Pick gateway" }).focus();
      vi.advanceTimersByTime(300);
      expect(skills.closest("[aria-hidden='true']")).toBeNull();
      within(skills).getByRole("button", { name: "Projects" }).focus();
      vi.advanceTimersByTime(300);
      expect(queryByRole(document.body, "navigation", { name: "Skills sidebar" })).toBeNull();
    } finally {
      dispose();
    }
  });

  it("docks Chats at its home via the shortcut even when the current toolbar toggle is disabled", async () => {
    vi.useFakeTimers();
    setSidebarCollapsedPersistent(true);
    const history = createMemoryHistory();
    history.set({ value: "/agents" });
    const dispose = mountShell(undefined, history);
    try {
      pointerOver(rail().getByRole("link", { name: "Chats" }));
      vi.advanceTimersByTime(75);
      expect(getByRole(document.body, "complementary", { name: "Agent sidebar" })).toBeTruthy();
      expect((getByRole(document.body, "button", { name: "Toggle sidebar" }) as HTMLButtonElement).disabled).toBe(true);
      toggleSidebarCollapsed();
      await vi.advanceTimersByTimeAsync(0);
      expect(history.get()).toBe("/");
      expect(sidebarCollapsed()).toBe(false);
      expect(localStorage.getItem("mage:sidebar-collapsed")).toBe("false");
      expect(getByRole(document.body, "complementary", { name: "Agent sidebar" })).toBeTruthy();
    } finally {
      dispose();
    }
  });

  it("only marks shared sidebar rows current when their sidebar belongs to the current section", () => {
    vi.useFakeTimers();
    const stub = (label: string) => () => (
      <SidebarNav label={label}>
        <SidebarGroup>
          <SidebarItem href="/skills" current>All items</SidebarItem>
          <SidebarChild href="/skills" current>My items</SidebarChild>
        </SidebarGroup>
      </SidebarNav>
    );
    sectionSidebars.skills = stub("Skills sidebar");
    sectionSidebars.dashboards = stub("Dashboards sidebar");
    setSidebarCollapsedPersistent(true);
    const history = createMemoryHistory();
    history.set({ value: "/skills" });
    const dispose = mountShell(undefined, history);
    try {
      pointerOver(rail().getByRole("link", { name: "Dashboards" }));
      vi.advanceTimersByTime(75);
      const dashboards = within(getByRole(document.body, "navigation", { name: "Dashboards sidebar" }));
      expect(dashboards.getAllByRole("link").map((link) => link.getAttribute("aria-current"))).toEqual([null, null]);
      pointerOver(rail().getByRole("link", { name: "Skills" }));
      const skills = within(getByRole(document.body, "navigation", { name: "Skills sidebar" }));
      expect(skills.getAllByRole("link").map((link) => link.getAttribute("aria-current"))).toEqual(["page", "page"]);
    } finally {
      dispose();
    }
  });

  it("switches instantly from Chats to a registered sidebar without remounting the current section", () => {
    vi.useFakeTimers();
    sectionSidebars.skills = () => <nav aria-label="Skills sidebar">Skills</nav>;
    setSidebarCollapsedPersistent(true);
    const history = createMemoryHistory();
    history.set({ value: "/skills" });
    const dispose = mountShell(undefined, history);
    try {
      const skillsPanel = getByRole(document.body, "navigation", { name: "Skills sidebar", hidden: true });
      const chats = rail().getByRole("link", { name: "Chats" });
      const skills = rail().getByRole("link", { name: "Skills" });
      pointerOver(chats);
      vi.advanceTimersByTime(75);
      expect(getByRole(document.body, "complementary", { name: "Agent sidebar" })).toBeTruthy();
      expect(skillsPanel.closest<HTMLElement>("[aria-hidden='true']")?.inert).toBe(true);
      expect(skills.getAttribute("aria-current")).toBe("page");
      pointer(chats, "pointerout", skills);
      pointer(skills, "pointerover", chats);
      expect(getByRole(document.body, "navigation", { name: "Skills sidebar" })).toBe(skillsPanel);
      expect(queryByRole(document.body, "complementary", { name: "Agent sidebar" })).toBeNull();
      expect(history.get()).toBe("/skills");
    } finally {
      dispose();
    }
  });

  it("waits 75 ms before revealing the collapsed Chats sidebar", () => {
    vi.useFakeTimers();
    setSidebarCollapsedPersistent(true);
    const dispose = mountShell();
    try {
      const chats = rail().getByLabelText("Chats");
      pointerOver(chats);
      vi.advanceTimersByTime(74);
      expect(queryByRole(document.body, "complementary", { name: "Agent sidebar" })).toBeNull();
      vi.advanceTimersByTime(1);
      expect(getByRole(document.body, "complementary", { name: "Agent sidebar" })).toBeTruthy();
      expect(localStorage.getItem("mage:sidebar-collapsed")).toBe("true");
    } finally {
      dispose();
    }
  });

  it("cancels the opening delay on exit and ignores keyboard focus and touch", () => {
    vi.useFakeTimers();
    const { dispose } = mountCollapsed();
    try {
      const chats = rail().getByRole("link", { name: "Chats" });
      pointerOver(chats);
      vi.advanceTimersByTime(74);
      pointer(chats, "pointerout", document.body);
      vi.advanceTimersByTime(500);
      expect(agentSidebar()).toBeNull();

      chats.focus();
      vi.advanceTimersByTime(500);
      expect(agentSidebar()).toBeNull();

      pointer(chats, "pointerover", null, "touch");
      chats.click();
      vi.advanceTimersByTime(500);
      expect(agentSidebar()).toBeNull();
      expect(sidebarCollapsed()).toBe(true);
    } finally {
      dispose();
    }
  });

  it("waits 300 ms outside the rail and overlay and cancels that delay on re-entry", () => {
    vi.useFakeTimers();
    const { dispose } = mountCollapsed();
    try {
      const chats = hoverChats();
      const sidebar = agentSidebar()!;
      pointer(chats, "pointerout", document.body);
      vi.advanceTimersByTime(299);
      expect(agentSidebar()).toBe(sidebar);
      pointer(sidebar, "pointerover", document.body);
      vi.advanceTimersByTime(300);
      expect(agentSidebar()).toBe(sidebar);
      pointer(sidebar, "pointerout", null);
      vi.advanceTimersByTime(299);
      expect(agentSidebar()).toBe(sidebar);
      vi.advanceTimersByTime(1);
      expect(agentSidebar()).toBeNull();
    } finally {
      dispose();
    }
  });

  it.each(["Search", "Agents", "Orchestrator", "Settings"])("dismisses after 120 ms on %s", (label) => {
    vi.useFakeTimers();
    setCapabilitiesForTests({ extensions: { projects: true, orchestrator: true } });
    const { dispose } = mountCollapsed();
    try {
      const chats = hoverChats();
      const target = rail().getByLabelText(label);
      pointer(chats, "pointerout", target);
      pointer(target, "pointerover", chats);
      vi.advanceTimersByTime(119);
      expect(agentSidebar()).toBeTruthy();
      vi.advanceTimersByTime(1);
      expect(agentSidebar()).toBeNull();
    } finally {
      dispose();
    }
  });

  it("highlights the peeked rail icon and hides only its tooltip", () => {
    vi.useFakeTimers();
    const { dispose } = mountCollapsed("/agents");
    try {
      const chats = hoverChats();
      const agents = rail().getByRole("link", { name: "Agents", current: "page" });
      expect(chats.hasAttribute("data-peeked")).toBe(true);
      expect(chats.getAttribute("aria-current")).toBeNull();
      expect(queryByRole(document.body, "tooltip")).toBeNull();
      pointer(chats, "pointerout", agents);
      pointer(agents, "pointerover", chats);
      expect(getByRole(document.body, "tooltip").textContent).toBe("Agents");
      vi.advanceTimersByTime(120);
      expect(chats.hasAttribute("data-peeked")).toBe(false);
    } finally {
      dispose();
    }
  });

  it.each([
    ["portalled session menu", "session-menu", null, true],
    ["drag card", "durable-agent-drag-card", null, true],
    ["dialog", "", "dialog", false],
    ["delete confirmation", "durable-agent-confirm", null, false],
  ] as const)("keeps the overlay open while a %s is active, then resumes dismissal", (_label, className, role, portalled) => {
    vi.useFakeTimers();
    const { dispose } = mountCollapsed();
    const task = document.createElement("div");
    task.className = className;
    if (role) task.setAttribute("role", role);
    try {
      const chats = hoverChats();
      const sidebar = agentSidebar()!;
      (portalled ? document.body : sidebar).appendChild(task);
      pointer(chats, "pointerout", document.body);
      vi.advanceTimersByTime(600);
      expect(agentSidebar()).toBe(sidebar);
      task.remove();
      vi.advanceTimersByTime(300);
      expect(agentSidebar()).toBeNull();
    } finally {
      task.remove();
      dispose();
    }
  });

  it("preserves an inline rename when crossing the rail and switches after editing ends", () => {
    vi.useFakeTimers();
    sectionSidebars.skills = () => {
      const [editing, setEditing] = createSignal(false);
      return <nav aria-label="Skills sidebar">
        <Show when={editing()} fallback={<button onClick={() => setEditing(true)}>Rename</button>}>
          <input aria-label="Skill name" value="Old name" />
          <button onClick={() => setEditing(false)}>Done</button>
        </Show>
      </nav>;
    };
    const { dispose } = mountCollapsed();
    try {
      const chats = rail().getByRole("link", { name: "Chats" });
      const skills = rail().getByRole("link", { name: "Skills" });
      pointerOver(skills);
      vi.advanceTimersByTime(75);
      const skillsSidebar = within(getByRole(document.body, "navigation", { name: "Skills sidebar" }));
      skillsSidebar.getByRole("button", { name: "Rename" }).click();
      const input = skillsSidebar.getByRole("textbox", { name: "Skill name" }) as HTMLInputElement;
      input.focus();
      fireEvent.input(input, { target: { value: "New name" } });
      pointer(skills, "pointerout", chats);
      pointer(chats, "pointerover", skills);
      expect(agentSidebar()).toBeNull();
      expect(skillsSidebar.getByRole("textbox", { name: "Skill name" })).toBe(input);
      expect(input.value).toBe("New name");
      skillsSidebar.getByRole("button", { name: "Done" }).click();
      pointer(chats, "pointerout", skills);
      pointer(skills, "pointerover", chats);
      pointer(skills, "pointerout", chats);
      pointer(chats, "pointerover", skills);
      expect(agentSidebar()).toBeTruthy();
    } finally {
      dispose();
    }
  });

  it("returns overlay focus to the peeked icon on Escape and otherwise leaves focus alone", () => {
    vi.useFakeTimers();
    const { dispose } = mountCollapsed();
    try {
      const chats = hoverChats();
      within(agentSidebar()!).getByRole("button", { name: "New project" }).focus();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(agentSidebar()).toBeNull();
      expect(document.activeElement).toBe(chats);

      hoverChats();
      const search = rail().getByRole("button", { name: "Search" });
      search.focus();
      fireEvent.keyDown(search, { key: "Escape" });
      expect(agentSidebar()).toBeNull();
      expect(document.activeElement).toBe(search);
    } finally {
      dispose();
    }
  });

  it("lets focus move from the overlay to the toolbar and then dismisses", () => {
    vi.useFakeTimers();
    const { dispose } = mountCollapsed();
    try {
      hoverChats();
      within(agentSidebar()!).getByRole("button", { name: "New project" }).focus();
      const toolbar = getByRole(document.body, "button", { name: "Toggle sidebar" });
      toolbar.focus();
      expect(document.activeElement).toBe(toolbar);
      expect(agentSidebar()).toBeNull();
    } finally {
      dispose();
    }
  });

  it("dismisses immediately with reduced motion", () => {
    vi.useFakeTimers();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" }) as MediaQueryList,
    );
    const { dispose } = mountCollapsed("/agents");
    try {
      hoverChats();
      const sidebar = agentSidebar()!;
      expect(sidebar.isConnected).toBe(true);
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(sidebar.isConnected).toBe(false);
    } finally {
      dispose();
    }
  });

  it("dismisses on navigation even when the new page is also in Chats", async () => {
    vi.useFakeTimers();
    const { dispose, history } = mountCollapsed("/chat/cypress");
    try {
      hoverChats();
      expect(agentSidebar()).toBeTruthy();
      history.set({ value: "/chat/cedar" });
      await vi.advanceTimersByTimeAsync(0);
      expect(agentSidebar()).toBeNull();
    } finally {
      dispose();
    }
  });

  it("dismisses when the shell accepts a pending navigation and links to the full pending chat URL", () => {
    vi.useFakeTimers();
    setSidebarCollapsedPersistent(true);
    const history = createMemoryHistory();
    history.set({ value: "/agents?tab=overview" });
    const [pendingLocation, setPendingLocation] = createSignal<{ pathname: string; search: string }>();
    const dispose = mountShell(undefined, history, pendingLocation);
    try {
      hoverChats();
      expect(agentSidebar()).toBeTruthy();
      setPendingLocation({ pathname: "/chat/cedar", search: "?session=hello" });
      expect(agentSidebar()).toBeNull();
      expect(rail().getByRole("link", { name: "Chats" }).getAttribute("href")).toBe("/chat/cedar?session=hello");
    } finally {
      dispose();
    }
  });

  it.each([
    ["/", "/"], ["/chat/cypress?session=abc", "/chat/cypress?session=abc"], ["/agents", "/"],
    ["/skills", "/"], ["/dashboards", "/"], ["/account/settings", "/"],
  ])("keeps Chats a plain link on %s and leaves the collapsed state alone", async (path, href) => {
    const { dispose, history } = mountCollapsed(path);
    try {
      const chats = rail().getByRole("link", { name: "Chats" });
      expect(chats.getAttribute("href")).toBe(href);
      expect(chats.getAttribute("aria-expanded")).toBeNull();
      expect(chats.getAttribute("aria-controls")).toBeNull();
      chats.click();
      await vi.waitFor(() => expect(history.get()).toBe(href));
      expect(agentSidebar()).toBeNull();
      expect(localStorage.getItem("mage:sidebar-collapsed")).toBe("true");
    } finally {
      dispose();
    }
  });

  it("dismisses an open peek when clicking a rail link to the current page", () => {
    vi.useFakeTimers();
    const { dispose } = mountCollapsed();
    try {
      const chats = hoverChats();
      expect(agentSidebar()).toBeTruthy();
      chats.click();
      expect(agentSidebar()).toBeNull();
      expect(sidebarCollapsed()).toBe(true);
    } finally {
      dispose();
    }
  });

  it("docks the registered foreign sidebar at its default page via the shortcut", async () => {
    vi.useFakeTimers();
    sectionSidebars.skills = () => <nav aria-label="Skills sidebar" />;
    const { dispose, history } = mountCollapsed("/chat/cypress");
    try {
      pointerOver(rail().getByRole("link", { name: "Skills" }));
      vi.advanceTimersByTime(75);
      expect(getByRole(document.body, "navigation", { name: "Skills sidebar" })).toBeTruthy();
      toggleSidebarCollapsed();
      await vi.advanceTimersByTimeAsync(0);
      expect(history.get()).toBe("/skills");
      expect(sidebarCollapsed()).toBe(false);
      expect(getByRole(document.body, "navigation", { name: "Skills sidebar" })).toBeTruthy();
    } finally {
      dispose();
    }
  });

  it("docks the current sidebar when the toolbar pointerdown first dismisses a foreign peek", async () => {
    vi.useFakeTimers();
    sectionSidebars.skills = () => <nav aria-label="Skills sidebar" />;
    const { dispose, history } = mountCollapsed("/chat/cypress");
    try {
      pointerOver(rail().getByRole("link", { name: "Skills" }));
      vi.advanceTimersByTime(75);
      expect(getByRole(document.body, "navigation", { name: "Skills sidebar" })).toBeTruthy();
      const toolbar = getByRole(document.body, "button", { name: "Toggle sidebar" });
      pointer(toolbar, "pointerdown");
      toolbar.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(history.get()).toBe("/chat/cypress");
      expect(sidebarCollapsed()).toBe(false);
      expect(agentSidebar()).toBeTruthy();
    } finally {
      dispose();
    }
  });

  it("cannot peek Settings even if it registers a sidebar", () => {
    vi.useFakeTimers();
    sectionSidebars.settings = () => <nav aria-label="Settings sidebar" />;
    const { dispose } = mountCollapsed();
    try {
      const settings = rail().getByRole("button", { name: "Settings" });
      pointerOver(settings);
      vi.advanceTimersByTime(500);
      expect(queryByRole(document.body, "navigation", { name: "Settings sidebar" })).toBeNull();
      settings.click();
      pointerOver(getByRole(document.body, "menuitem", { name: "Settings" }));
      vi.advanceTimersByTime(500);
      expect(queryByRole(document.body, "navigation", { name: "Settings sidebar" })).toBeNull();
    } finally {
      dispose();
    }
  });

  it.each(["/agents", "/chat/cedar"])("shows local and linked agents while peeking from %s and dismisses on selection", async (path) => {
    setCapabilitiesForTests({ multiUser: true, user: { id: `rail-peek-${path}` } });
    const { dispose, history } = mountCollapsed(path, (request) => {
      if (request.endsWith("/top-extensions")) return { extensions: [], mcp: [] };
      if (request.endsWith("/me/durable-mode")) return { enabled: true };
      if (request.endsWith("/me/sidebar-order")) return { agentIds: ["cedar", "birch@remote"] };
      if (request.endsWith("/agents")) return [
        { id: "cedar", name: "Cedar", durable: true },
        { id: "birch@remote", name: "Birch", gateway: "remote", durable: true },
      ];
      return { items: [] };
    });
    try {
      vi.useFakeTimers();
      const chats = hoverChats();
      vi.useRealTimers();
      const list = within(agentSidebar()!);
      const cedar = await list.findByRole("link", { name: "Cedar" });
      expect(cedar.getAttribute("aria-current")).toBe(path === "/chat/cedar" ? "page" : null);
      const birch = list.getByRole("link", { name: "Birch, on remote" });
      expect(birch.getAttribute("href")).toBe("/chat/birch%40remote");
      expect(birch.getAttribute("aria-current")).toBeNull();

      const selected = path === "/chat/cedar" ? cedar : birch;
      fireEvent.click(selected, { ctrlKey: true });
      expect(chats.hasAttribute("data-peeked")).toBe(true);
      selected.click();
      await vi.waitFor(() => expect(history.get()).toBe(path === "/chat/cedar" ? "/chat/cedar" : "/chat/birch%40remote"));
      expect(agentSidebar()).toBeNull();
      expect(sidebarCollapsed()).toBe(true);
      expect(localStorage.getItem("mage:sidebar-collapsed")).toBe("true");
    } finally {
      dispose();
    }
  });
});

it.each([
  { name: "Alex Moreau", email: "alex@example.com", label: "Alex Moreau alex@example.com" },
  { name: null, email: "alex@example.com", label: "Local user alex@example.com" },
  { name: "Alex Moreau", email: null, label: "Alex Moreau" },
])("links the local identity row to General ($label)", async ({ name, email, label }) => {
  setCapabilitiesForTests({ multiUser: false });
  const history = createMemoryHistory();
  history.set({ value: "/agents", replace: true });
  const dispose = mountShell((path) => path === "/api/me/profile"
    ? { name, email, photoUrl: null, gravatarUrl: null }
    : { items: [] }, history);
  try {
    const rail = within(getByRole(document.body, "navigation", { name: "Primary" }));
    fireEvent.click(rail.getByRole("button", { name: "Settings" }));
    const item = await findByRole(document.body, "menuitem", { name: label });
    expect(item.getAttribute("href")).toBe("/settings/general");
    fireEvent.click(item);
    await vi.waitFor(() => expect(history.get()).toBe("/settings/general"));
    expect(queryByRole(document.body, "menu")).toBeNull();
  } finally {
    dispose();
  }
});

it("places the peekable Artifacts section after Dashboards and marks it current on its route", async () => {
  setSidebarCollapsedPersistent(true);
  const history = createMemoryHistory();
  const dispose = mountShell((path) => {
    if (path === "/api/relay/gateways") return { gateways: [] };
    if (path === "/api/agents") return [{ id: "sage", name: "Sage" }];
    if (path === "/api/artifacts?limit=200") return {
      items: [{ kind: "app", id: "report", agentId: "sage", title: "Report", createdAt: 10,
        sessionId: "main", toolCallId: "call", server: "reports", tool: "view" }],
      nextCursor: null,
    };
    return { items: [] };
  }, history);
  try {
    const rail = within(getByRole(document.body, "navigation", { name: "Primary" }));
    const artifacts = rail.getByRole("link", { name: "Artifacts" });
    const dashboards = rail.getByRole("link", { name: "Dashboards" });
    const links = rail.getAllByRole("link");
    expect(links[links.indexOf(dashboards) + 1]).toBe(artifacts);
    expect(artifacts.getAttribute("aria-current")).toBeNull();
    pointerOver(artifacts);
    const peek = await findByRole(document.body, "navigation", { name: "Artifacts" });
    const agent = await findByRole(peek, "link", { name: /sage/i });
    expect(within(agent).getByRole("img", { name: "1 item" }).textContent).toBe("1");
    expect(history.get()).toBe("/");
    artifacts.click();
    await vi.waitFor(() => expect(artifacts.getAttribute("aria-current")).toBe("page"));
    expect(history.get()).toBe("/artifacts");
    setSidebarCollapsedPersistent(false);
    expect(getByRole(document.body, "navigation", { name: "Artifacts" })).toBeTruthy();
  } finally {
    dispose();
  }
});
