// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { getByRole, queryByRole, within } from "@testing-library/dom";
import { A, MemoryRouter, Route, createMemoryHistory, useIsRouting, useLocation } from "@solidjs/router";
import { Suspense, createComputed, createMemo, createResource, createSignal, on, type Accessor, type JSX } from "solid-js";
import { render } from "solid-js/web";

const session = vi.hoisted(() => ({ role: undefined as string | undefined }));
vi.mock("../auth/client", () => ({
  useSession: () => () => ({ isPending: false, data: session.role ? { user: { id: "mira", name: "Mira", role: session.role } } : null }),
  signOut: vi.fn(),
}));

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
const { setCapabilitiesForTests, resetCapabilitiesForTests } = await import("../lib/capabilities");
const { PageToolbar } = await import("./PageToolbar");
const { setSidebarCollapsedPersistent, toggleSidebarCollapsed, sidebarCollapsed } = await import("../lib/layout");
const { sectionSidebars } = await import("./SectionSidebars");

function mountShell(path: string, history = createMemoryHistory()) {
  history.set({ value: path });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ items: [] }));
  const dispose = render(() => (
    <MemoryRouter history={history} root={(props) => <LeftNavShell>{props.children}</LeftNavShell>}>
      <Route path="/agents" component={() => <PageToolbar><h1>Agents</h1></PageToolbar>} />
      <Route path="*" component={() => null} />
    </MemoryRouter>
  ), document.body);
  return { dispose, history };
}

const agentSidebar = () => queryByRole(document.body, "complementary", { name: "Agent sidebar", hidden: true });
const toggle = () => getByRole(document.body, "button", { name: "Toggle sidebar" }) as HTMLButtonElement;

afterEach(() => {
  session.role = undefined;
  vi.restoreAllMocks();
  resetCapabilitiesForTests();
  localStorage.removeItem("mage:sidebar-collapsed");
  setSidebarCollapsedPersistent(false);
});

describe("sidebar host", () => {
  it.each(["/", "/chat/x", "/rooms/r1", "/archive"])("shows the agent list on %s", (path) => {
    setCapabilitiesForTests({});
    const { dispose } = mountShell(path);
    try {
      expect(agentSidebar()).toBeTruthy();
      expect(toggle().disabled).toBe(false);
    } finally {
      dispose();
    }
  });

  it.each(["/dashboards", "/remote-dashboards/east/board"])("shows the Dashboards sidebar on %s", (path) => {
    const { dispose } = mountShell(path);
    try {
      expect(getByRole(document.body, "navigation", { name: "Dashboards" })).toBeTruthy();
      expect(agentSidebar()).toBeNull();
      expect(toggle().disabled).toBe(false);
    } finally {
      dispose();
    }
  });

  it("shows an admin's Administration links in the one Settings sidebar and enables the toggle on the Users page", () => {
    session.role = "admin";
    setCapabilitiesForTests({ multiUser: true, user: { id: "mira", name: "Mira", role: "admin" } });
    const { dispose } = mountShell("/settings/admin/users");
    try {
      const admin = within(getByRole(document.body, "navigation", { name: "Settings" }));
      expect(admin.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["Account", "Administration"]);
      expect(admin.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
        ["General", "/settings/general"],
        ["Your teams", "/settings/teams"],
        ["Pairings", "/settings/pairings"],
        ["Linked devices", "/settings/linked-devices"],
        ["Users", "/settings/admin/users"],
        ["Teams", "/settings/admin/teams"],
      ]);
      expect(admin.getByRole("link", { name: "Users", current: "page" })).toBeTruthy();
      expect(toggle().disabled).toBe(false);
    } finally {
      dispose();
    }
  });

  it.each(["/agents", "/agents/new", "/orchestrator"])(
    "shows no sidebar on %s and disables the toggle", (path) => {
      setCapabilitiesForTests({});
      const { dispose } = mountShell(path);
      try {
        expect(agentSidebar()).toBeNull();
        expect(getByRole(document.body, "navigation", { name: "Primary" })).toBeTruthy();
        expect(toggle().disabled).toBe(true);
      } finally {
        dispose();
      }
    });
});

const stored = () => localStorage.getItem("mage:sidebar-collapsed");

describe("collapsed state", () => {
  it("is one state shared by every section and survives navigation between them", async () => {
    setCapabilitiesForTests({});
    const hidden = () => agentSidebar()?.closest(".agent-sidebar-slot")?.getAttribute("aria-hidden") ?? null;
    for (const collapsed of [true, false]) {
      setSidebarCollapsedPersistent(collapsed);
      const { dispose, history } = mountShell("/chat/x");
      try {
        for (const [path, hasSidebar] of [["/agents", false], ["/skills", false], ["/account/settings", false], ["/", true], ["/chat/y", true]] as const) {
          history.set({ value: path });
          await vi.waitFor(() => expect(agentSidebar() !== null).toBe(hasSidebar));
          expect(stored()).toBe(String(collapsed));
          if (hasSidebar) expect(hidden()).toBe(collapsed ? "true" : null);
        }
      } finally {
        dispose();
      }
    }
  });

  it("makes a collapsed sidebar inert and hidden from screen readers, and a docked one reachable", () => {
    setCapabilitiesForTests({});
    setSidebarCollapsedPersistent(true);
    const { dispose } = mountShell("/chat/x");
    try {
      const slot = agentSidebar()!.closest<HTMLElement>(".agent-sidebar-slot")!;
      expect((slot as HTMLElement & { inert?: boolean }).inert).toBe(true);
      expect(slot.getAttribute("aria-hidden")).toBe("true");
      toggle().click();
      expect((slot as HTMLElement & { inert?: boolean }).inert).toBeFalsy();
      expect(slot.getAttribute("aria-hidden")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("toggles on a screen with a sidebar and persists it", () => {
    setCapabilitiesForTests({});
    const { dispose } = mountShell("/chat/x");
    try {
      toggle().click();
      expect(stored()).toBe("true");
      toggleSidebarCollapsed();
      expect(stored()).toBe("false");
    } finally {
      dispose();
    }
  });

  it.each([false, true])("does nothing on a screen without a sidebar, from the button or the shortcut (collapsed=%s)", (collapsed) => {
    setCapabilitiesForTests({});
    setSidebarCollapsedPersistent(collapsed);
    const { dispose } = mountShell("/agents");
    try {
      toggle().click();
      toggleSidebarCollapsed();
      expect(stored()).toBe(String(collapsed));
      expect(sidebarCollapsed()).toBe(collapsed);
    } finally {
      dispose();
    }
  });

  it("toggles again once the user is back on a screen with a sidebar", async () => {
    setCapabilitiesForTests({});
    const { dispose, history } = mountShell("/agents");
    try {
      history.set({ value: "/chat/x" });
      await vi.waitFor(() => expect(toggle().disabled).toBe(false));
      toggleSidebarCollapsed();
      expect(stored()).toBe("true");
    } finally {
      dispose();
    }
  });
});

describe("the Skills sidebar", () => {
  const skillsSidebar = () => queryByRole(document.body, "navigation", { name: "Skills", hidden: true });
  const slotOf = () => skillsSidebar()!.closest<HTMLElement>(".agent-sidebar-slot")!;
  // The slot only has width when it carries no "hidden" class (the stylesheet sets it to 0 for that class).
  const takesSpace = () => !slotOf().classList.contains("agent-sidebar-hidden");

  it("gives its space back when collapsed and takes it again when docked, like Chats", () => {
    setCapabilitiesForTests({});
    setSidebarCollapsedPersistent(false);
    const { dispose } = mountShell("/skills");
    try {
      expect(toggle().disabled).toBe(false);
      expect(takesSpace()).toBe(true);
      toggle().click();
      expect(takesSpace()).toBe(false);
      expect(slotOf().getAttribute("aria-hidden")).toBe("true");
      toggle().click();
      expect(takesSpace()).toBe(true);
      expect(slotOf().getAttribute("aria-hidden")).toBeNull();
    } finally {
      dispose();
    }
  });
});

describe("mobile drawer", () => {
  const mobile = () => vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);

  it("opens a rail-only drawer on Agents with the toggle enabled", () => {
    mobile();
    setCapabilitiesForTests({});
    const { dispose } = mountShell("/agents");
    try {
      expect(toggle().disabled).toBe(false);
      toggle().click();
      expect(getByRole(document.body, "navigation", { name: "Primary" })).toBeTruthy();
      expect(agentSidebar()).toBeNull();
    } finally {
      dispose();
    }
  });

  it("shows Settings in the mobile drawer and closes it after selecting an item", async () => {
    mobile();
    setCapabilitiesForTests({ multiUser: true, user: { id: "reader", role: "user" } });
    const { dispose, history } = mountShell("/settings/general");
    try {
      toggle().click();
      const drawer = within(getByRole(document.body, "navigation", { name: "Settings" }));
      expect(drawer.getByRole("link", { name: "General", current: "page" })).toBeTruthy();
      drawer.getByRole("link", { name: "Linked devices" }).click();
      await vi.waitFor(() => expect(history.get()).toBe("/settings/linked-devices"));
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
    } finally {
      dispose();
    }
  });

  it("shows Skills in the drawer and closes it after selecting a category", async () => {
    mobile();
    setCapabilitiesForTests({ multiUser: true });
    const { dispose, history } = mountShell("/skills");
    try {
      toggle().click();
      const skills = within(getByRole(document.body, "navigation", { name: "Skills" }));
      skills.getByRole("link", { name: "Shared with me" }).click();
      await vi.waitFor(() => expect(history.get()).toBe("/skills?view=shared"));
      expect(queryByRole(document.body, "navigation", { name: "Skills" })).toBeNull();
    } finally { dispose(); }
  });

  it("closes the Settings drawer when selecting the current item or another page", async () => {
    mobile();
    setCapabilitiesForTests({ multiUser: false });
    const { dispose, history } = mountShell("/settings/extensions");
    const drawer = () => queryByRole(document.body, "navigation", { name: "Settings" });
    try {
      toggle().click();
      expect(getByRole(document.body, "navigation", { name: "Primary" })).toBeTruthy();
      getByRole(drawer()!, "link", { name: "Extensions", current: "page" }).click();
      expect(drawer()).toBeNull();

      toggle().click();
      getByRole(drawer()!, "link", { name: "Quota" }).click();
      await vi.waitFor(() => expect(history.get()).toBe("/settings/quota"));
      expect(drawer()).toBeNull();
    } finally { dispose(); }
  });

  it("holds the rail and the agent list on Chats", async () => {
    mobile();
    setCapabilitiesForTests({});
    const { dispose } = mountShell("/chat/x");
    try {
      toggle().click();
      expect(getByRole(document.body, "navigation", { name: "Primary" })).toBeTruthy();
      expect(agentSidebar()).toBeTruthy();
    } finally {
      dispose();
    }
  });

  it.each([
    ["/skills", "Skills"],
    ["/dashboards", "Dashboards"],
    ["/settings/admin/users", "Settings"],
    ["/settings/general", "Settings"],
    ["/settings/local-clis", "Settings"],
  ])(
    "names the section in the top bar on %s", (path, title) => {
      mobile();
      setCapabilitiesForTests({});
      const { dispose } = mountShell(path);
      try {
        const bar = within(document.querySelector<HTMLElement>(".shell-toolbar")!);
        expect(bar.getByRole("heading", { name: title })).toBeTruthy();
      } finally {
        dispose();
      }
    });

  it("keeps the page's own toolbar, and shows no section name on Chats", () => {
    mobile();
    setCapabilitiesForTests({});
    const agents = mountShell("/agents");
    expect(within(document.querySelector<HTMLElement>(".shell-toolbar")!).getAllByRole("heading")).toHaveLength(1);
    agents.dispose();
    const chats = mountShell("/chat/x");
    try {
      expect(within(document.querySelector<HTMLElement>(".shell-toolbar")!).queryByRole("heading")).toBeNull();
    } finally {
      chats.dispose();
    }
  });

  it("shows no section name in the top bar on desktop", () => {
    setCapabilitiesForTests({});
    const { dispose } = mountShell("/skills");
    try {
      expect(within(document.querySelector<HTMLElement>(".shell-toolbar")!).queryByRole("heading")).toBeNull();
    } finally {
      dispose();
    }
  });
});

describe("navigating into a section", () => {
  it("mounts its sidebar outside the router's transition, so its state is readable before the page loads", async () => {
    setCapabilitiesForTests({});
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ items: [] }));
    const page = Promise.withResolvers<string>();
    let probe: Accessor<string | undefined> | undefined;
    const chats = sectionSidebars.chats;
    // A memo created inside the transition keeps its value there until the page commits.
    // The agent list then read undefined when its own data arrived first, and could not render.
    sectionSidebars.chats = () => {
      probe = createMemo(() => "ready");
      return <aside aria-label="Probe sidebar" />;
    };
    const history = createMemoryHistory();
    history.set({ value: "/agents" });
    // Publish the destination outside the transition, as AppFrame does.
    const Root = (props: { children?: JSX.Element }) => {
      const location = useLocation();
      const isRouting = useIsRouting();
      const [pending, setPending] = createSignal<{ pathname: string; search: string }>();
      createComputed(on(() => location.pathname, (pathname) => {
        queueMicrotask(() => { if (isRouting()) setPending({ pathname, search: "" }); });
      }, { defer: true }));
      createComputed(() => { if (!isRouting()) setPending(undefined); });
      return <LeftNavShell pendingLocation={pending}><Suspense>{props.children}</Suspense></LeftNavShell>;
    };
    const Chat = () => {
      const [text] = createResource(() => page.promise);
      return <h1>{text()}</h1>;
    };
    const dispose = render(() => (
      <MemoryRouter history={history} root={Root}>
        <Route path="/agents" component={() => <A href="/chat/x">Open chat</A>} />
        <Route path="/chat/:id" component={Chat} />
      </MemoryRouter>
    ), document.body);
    try {
      getByRole(document.body, "link", { name: "Open chat" }).click();
      await vi.waitFor(() => expect(probe).toBeDefined());
      await new Promise((resolve) => setTimeout(resolve));
      expect(getByRole(document.body, "link", { name: "Open chat" })).toBeTruthy();
      expect(probe!()).toBe("ready");
      page.resolve("Chat with x");
      await vi.waitFor(() => expect(getByRole(document.body, "heading", { name: "Chat with x" })).toBeTruthy());
      expect(probe!()).toBe("ready");
    } finally {
      dispose();
      sectionSidebars.chats = chats;
    }
  });
});
