// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, getByRole, queryByRole, within } from "@testing-library/dom";
import { MemoryRouter, Route } from "@solidjs/router";
import { render } from "solid-js/web";

window.matchMedia = () => ({ matches: false }) as MediaQueryList;

const { LeftNavShell } = await import("./LeftNavShell");
const { setCapabilitiesForTests, resetCapabilitiesForTests } = await import("../lib/capabilities");
const { setSidebarCollapsedPersistent } = await import("../lib/layout");
const { startAgentActivity } = await import("../lib/agent-activity");

function mountShell(response = (_path: string): unknown => ({ items: [] })) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => Response.json(response(String(input))));
  return render(() => (
    <MemoryRouter>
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

it("shows enabled destinations in the rail and keeps Admin out of navigation", () => {
  setCapabilitiesForTests({
    extensions: { projects: true, orchestrator: true },
    multiUser: true,
    user: { id: "rail-owner", role: "admin" },
  });
  const dispose = mountShell();
  try {
    const rail = within(getByRole(document.body, "navigation", { name: "Primary" }));
    const links = rail.getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/", "/projects", "/orchestrator", "/agents", "/skills", "/dashboards", "/teams",
    ]);
    expect(rail.getByRole("button", { name: "Search" })).toBeTruthy();
    expect(rail.queryByRole("link", { name: "Admin" })).toBeNull();
  } finally {
    dispose();
  }
});
