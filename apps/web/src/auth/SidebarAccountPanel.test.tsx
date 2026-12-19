// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { getByRole, queryByRole, within } from "@testing-library/dom";

// matchMedia must exist before theme.ts module-level code runs
window.matchMedia = vi.fn().mockReturnValue({ matches: false });

const sessionDataSignal = createSignal<{
  data?: { user?: { name?: string; email?: string; image?: string } | null };
}>({ data: { user: { name: "Test User", email: "test@example.com" } } });

const [pathname, setPathname] = createSignal("/");

vi.mock("./client", () => ({
  useSession: () => sessionDataSignal[0],
  signOut: vi.fn(async () => {}),
}));

vi.mock("@solidjs/router", () => ({
  A: (props: Record<string, unknown>) => <a {...props} />,
  useLocation: () => ({
    get pathname() {
      return pathname();
    },
    search: "",
  }),
}));

const { default: SidebarAccountPanel } = await import("./SidebarAccountPanel");
const { setCapabilitiesForTests, resetCapabilitiesForTests } = await import(
  "../lib/capabilities"
);

describe("SidebarAccountPanel", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    resetCapabilitiesForTests();
    setPathname("/");
    sessionDataSignal[1]({ data: { user: { name: "Test User", email: "test@example.com" } } });
  });

  const openMenu = () => {
    const toggle = getByRole(document.body, "button", { name: "Settings" }) as HTMLButtonElement;
    toggle.click();
    return { toggle, menu: getByRole(document.body, "menu") };
  };

  it("shows the current photo, falls back on failure, and retries a changed photo", () => {
    sessionDataSignal[1]({ data: { user: { name: "Test User", image: "https://lh3.googleusercontent.com/old-photo" } } });
    const dispose = render(() => <SidebarAccountPanel />, document.body);
    openMenu();
    const avatar = document.querySelector(".account-menu-identity .sidebar-account-avatar")!;
    expect(avatar.querySelector("img")?.getAttribute("src")).toBe("https://lh3.googleusercontent.com/old-photo");
    avatar.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(avatar.querySelector("img")).toBeNull();
    expect(avatar.textContent).toBe("TU");
    sessionDataSignal[1]({ data: { user: { name: "Test User", image: "https://lh3.googleusercontent.com/new-photo" } } });
    expect(avatar.querySelector("img")?.getAttribute("src")).toBe("https://lh3.googleusercontent.com/new-photo");
    dispose();
  });

  it("is a gear in multi-user mode, with identity and Sign out only inside the menu", () => {
    setCapabilitiesForTests({ multiUser: true });
    const dispose = render(() => <SidebarAccountPanel />, document.body);
    const toggle = getByRole(document.body, "button", { name: "Settings" });
    expect(toggle.querySelector(".lucide-settings")).not.toBeNull();
    expect(toggle.getAttribute("aria-haspopup")).toBe("menu");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.body.textContent).not.toContain("TU");
    expect(document.body.textContent).not.toContain("Sign out");
    expect(queryByRole(document.body, "menu")).toBeNull();
    dispose();
  });

  it("lists Settings and Archive as links, then Theme, who you are, and Sign out last", () => {
    setCapabilitiesForTests({ multiUser: true });
    const dispose = render(() => <SidebarAccountPanel />, document.body);
    const { toggle, menu } = openMenu();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent?.trim())).toEqual(["Settings", "Archive", "Sign out"]);
    expect(items[0].getAttribute("href")).toBe("/settings");
    expect(items[1].getAttribute("href")).toBe("/archive");
    expect(menu.querySelector(".lucide-archive")).not.toBeNull();
    expect(menu.querySelector(".lucide-log-out")).not.toBeNull();
    const rows = Array.from(menu.children).map((row) => row.textContent?.trim());
    expect(rows.slice(-2)).toEqual(["TUTest Usertest@example.com", "Sign out"]);
    expect(within(menu).getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
    expect(menu.querySelector(".account-menu-separator")).not.toBeNull();
    dispose();
  });

  it("no longer offers Pairings or Linked devices", () => {
    setCapabilitiesForTests({ multiUser: true });
    const dispose = render(() => <SidebarAccountPanel />, document.body);
    const { menu } = openMenu();
    for (const gone of ["Pairings", "Linked devices", "Link gateway"]) {
      expect(within(menu).queryByRole("menuitem", { name: gone })).toBeNull();
    }
    dispose();
  });

  it("leaves Archive out when asked", () => {
    setCapabilitiesForTests({ multiUser: true });
    const dispose = render(() => <SidebarAccountPanel hideArchive />, document.body);
    const { menu } = openMenu();
    expect(within(menu).queryByRole("menuitem", { name: "Archive" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Settings" })).toBeTruthy();
    dispose();
  });

  it.each(["user", "admin"])("offers one Settings item, and no Admin item, to a %s", (role) => {
    setCapabilitiesForTests({ multiUser: true, user: { id: "u1", role } });
    const dispose = render(() => <SidebarAccountPanel />, document.body);
    const { menu } = openMenu();
    const items = within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim());
    expect(items.slice(0, 2)).toEqual(["Settings", "Archive"]);
    expect(items).not.toContain("Admin");
    dispose();
  });

  it.each([["/settings/admin/users", true], ["/settings/general", true], ["/admin/users", true], ["/chat/agent", false]])("marks the gear current on %s: %s", async (path, current) => {
    setCapabilitiesForTests({ multiUser: true });
    setPathname(path);
    const dispose = render(() => <SidebarAccountPanel />, document.body);
    expect(getByRole(document.body, "button", { name: "Settings" }).getAttribute("aria-current")).toBe(current ? "page" : null);
    dispose();
  });

  it("closes menu on Escape key", async () => {
    setCapabilitiesForTests({ multiUser: true });
    const dispose = render(() => <SidebarAccountPanel />, document.body);
    
    // Open menu
    const toggle = document.querySelector(".sidebar-account-toggle") as HTMLButtonElement;
    toggle.click();
    
    expect(document.querySelector(".account-menu")).not.toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    
    // Press Escape
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    
    // Wait for effect to run
    await new Promise((resolve) => setTimeout(resolve, 0));
    
    // Menu should close
    expect(document.querySelector(".account-menu")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    
    dispose();
  });

  it("closes menu on route change", async () => {
    setCapabilitiesForTests({ multiUser: true });
    const dispose = render(() => <SidebarAccountPanel />, document.body);
    
    // Open menu
    const toggle = document.querySelector(".sidebar-account-toggle") as HTMLButtonElement;
    toggle.click();
    
    expect(document.querySelector(".account-menu")).not.toBeNull();
    
    // Change route
    setPathname("/chat/agent");
    
    // Wait for effect to run
    await new Promise((resolve) => setTimeout(resolve, 0));
    
    // Menu should close
    expect(document.querySelector(".account-menu")).toBeNull();
    
    dispose();
  });
});
