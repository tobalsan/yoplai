// @vitest-environment jsdom
import { findByRole, getAllByRole, getAllByText, getByRole, queryByRole, waitFor, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import App from "./App";
import { startLink } from "./api/relay-link";
import { resetCapabilitiesForTests } from "./lib/capabilities";

const sessionState = vi.hoisted(() => ({ data: null as { user: { id: string; name: string; approved: boolean; role: string } } | null }));
vi.mock("./auth/client", () => ({
  useSession: () => () => ({ data: sessionState.data, isPending: false }),
  signOut: vi.fn(),
}));

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
  localStorage.clear();
  resetCapabilitiesForTests();
  vi.unstubAllGlobals();
});

function openAdmin(path: string, role?: string, options: {
  gateways?: string[];
  agentCatalog?: { id: string; name: string; avatar?: string }[];
  additionalResponse?: (path: string) => Response | Promise<Response> | undefined;
} = {}) {
  const user = role ? { id: "mira", name: "Mira", approved: true, role } : undefined;
  sessionState.data = user ? { user } : null;
  history.replaceState(null, "", path);
  const capabilities = Promise.withResolvers<Response>();
  const requests: string[] = [];
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.origin).pathname;
    requests.push(path);
    const remote = options.additionalResponse?.(path);
    if (remote) return remote;
    if (path === "/api/capabilities") return capabilities.promise;
    if (path === "/api/admin/users") return Response.json({ users: [] });
    if (path === "/api/teams/field-notes/members") {
      return Response.json({ teamId: "field-notes", allUsers: false, members: [{ id: "mira", name: "Mira" }] });
    }
    if (path === "/api/teams/field-notes/agents") return Response.json({ forks: [] });
    if (path === "/api/admin/users/no-team") {
      return Response.json({ users: [{ id: "vale", name: "Vale", email: "vale@example.test", approved: true, role: "user" }] });
    }
    if (path === "/api/me/teams") return Response.json({ teams: [
      {
        id: "field-notes", name: "Field Notes", description: "Test team", color: "blue", icon: "fa-users",
        allUsers: false, memberCount: 2, canManage: role !== "user",
        members: [{ id: "mira", name: "Mira" }, { id: "vale", name: "Vale", image: "/vale.png" }],
        agentIds: ["scout", "missing"],
      },
      {
        id: "everyone", name: "Everyone", description: null, color: "gray", icon: "fa-building",
        allUsers: true, memberCount: 5, canManage: false, agentIds: [],
      },
    ] });
    if (path === "/api/agents") return Response.json(options.agentCatalog ?? [{ id: "scout", name: "The Scout", avatar: "/scout.png" }]);
    if (path === "/api/teams") {
      return Response.json({ teams: [{
        id: "field-notes", name: "Field Notes", description: "Test team", color: "blue", icon: "fa-users",
        allUsers: false, private: false, memberCount: 1, canManage: true, createdBy: "mira", createdAt: "2026-01-01",
      }] });
    }
    if (path === "/api/relay/gateways") return Response.json({ gateways: (options.gateways ?? []).map((name) => ({ name })) });
    if (path === "/api/admin/extension-catalog") return Response.json({ entries: [] });
    if (path === "/api/admin/top-extensions") {
      return Response.json({ extensions: [], mcp: [], candidates: { extensions: [], mcp: [] } });
    }
    return Response.json([]);
  });
  dispose = render(() => <App />, document.body);
  return {
    loadCapabilities: () => capabilities.resolve(Response.json({
      version: 2, multiUser: !!role, extensions: {}, agents: [], apps: { available: false }, user,
      relayLink: { available: !!options.gateways?.length },
    })),
    requests,
  };
}

it.each([
  ["/admin", undefined, "/admin/extensions", "Extensions"],
  ["/admin", "admin", "/admin/users", "User access"],
  ["/admin", "superadmin", "/admin/users", "User access"],
  ["/admin?gateway=team%20east", "admin", "/admin/extensions?gateway=team%20east", "Extensions"],
  ["/admin", "user", "/agents", "Agents"],
] as const)("opens %s for %s at the expected Admin destination", async (path, role, destination, title) => {
  const { loadCapabilities } = openAdmin(path, role);
  expect(location.pathname + location.search).toBe(path);
  loadCapabilities();
  await waitFor(() => {
    expect(location.pathname + location.search).toBe(destination);
    expect(getByRole(document.body, "heading", { name: title, level: 1 })).toBeTruthy();
  });
});

it.each([
  ["/admin/teams?gateway=team%20east", "superadmin", "/admin/extensions?gateway=team%20east", "Extensions"],
  ["/admin/teams", undefined, "/agents", "Agents"],
  ["/admin/teams", "user", "/agents", "Agents"],
] as const)("redirects a direct visit to %s for %s before reading local teams", async (path, role, destination, title) => {
  const { loadCapabilities, requests } = openAdmin(path, role);
  loadCapabilities();
  await waitFor(() => {
    expect(location.pathname + location.search).toBe(destination);
    expect(getByRole(document.body, "heading", { name: title, level: 1 })).toBeTruthy();
  });
  expect(requests.filter((path) => path === "/api/teams" || path === "/api/admin/users/no-team")).toEqual([]);
});

it.each([
  ["/admin/users", "/api/admin/users"],
  ["/admin/quota", "/api/admin/model-quota"],
] as const)("keeps %s local when a gateway is named", async (path, localApi) => {
  const { loadCapabilities, requests } = openAdmin(`${path}?gateway=team%20east`, "superadmin");
  loadCapabilities();
  await waitFor(() => {
    expect(location.pathname + location.search).toBe("/admin/extensions?gateway=team%20east");
    expect(getByRole(document.body, "heading", { name: "Extensions", level: 1 })).toBeTruthy();
  });
  expect(requests).not.toContain(localApi);
  expect(queryByRole(document.body, "button", { name: "View as" })).toBeNull();
});

it.each(["admin", "superadmin"])("embeds local Teams management for a %s with one page title", async (role) => {
  const { loadCapabilities } = openAdmin("/admin/teams", role);
  loadCapabilities();
  await findByRole(document.body, "heading", { name: "Field Notes" });
  expect(getAllByRole(document.body, "heading", { name: "Teams", level: 1 })).toHaveLength(1);
  expect(getAllByText(document.body, "Organize agents and users into teams.")).toHaveLength(1);
  expect(getByRole(document.body, "button", { name: "Members" })).toBeTruthy();
  expect(getByRole(document.body, "button", { name: "Edit" })).toBeTruthy();
  expect(!!queryByRole(document.body, "button", { name: "New team" })).toBe(role === "superadmin");
  expect(!!queryByRole(document.body, "button", { name: "Delete" })).toBe(role === "superadmin");
  expect(await findByRole(document.body, "region", { name: "No team (1)" })).toBeTruthy();
  const admin = within(getByRole(document.body, "navigation", { name: "Admin" }));
  expect(admin.getByRole("link", { name: "Teams", current: "page" })).toBeTruthy();
});

it("shows a member's teams, colleagues, and available agents in Account settings", async () => {
  const { loadCapabilities, requests } = openAdmin("/account/teams", "user");
  loadCapabilities();
  const view = within(await findByRole(document.body, "main"));
  expect(view.getByRole("heading", { name: "This computer" })).toBeTruthy();
  expect(await view.findByText("Mira (you)")).toBeTruthy();
  expect(view.getByText("Vale")).toBeTruthy();
  expect(view.getByText("All 5 users")).toBeTruthy();
  expect(await view.findByText("The Scout")).toBeTruthy();
  expect(view.queryByText("missing")).toBeNull();
  expect(view.queryByRole("button", { name: "Edit members" })).toBeNull();
  expect(view.queryByRole("link", { name: "Manage in Admin" })).toBeNull();
  const sidebar = within(getByRole(document.body, "navigation", { name: "Account settings" }));
  const item = within(sidebar.getByRole("link", { name: /^Your teams/, current: "page" }));
  expect(item.getByRole("img", { name: "2 items" })).toBeTruthy();
  expect(requests.filter((path) => path === "/api/me/teams")).toHaveLength(1);
});

it.each(["capabilities", "me/teams"])("keeps a linked gateway's %s failure apart and retries it", async (failure) => {
  let offline = true;
  const { loadCapabilities, requests } = openAdmin("/account/teams", undefined, {
    gateways: ["north", "south", "single"],
    additionalResponse: (path) => {
      const match = path.match(/^\/api\/relay\/gateways\/([^/]+)\/api\/(.+)$/);
      if (!match) return;
      const [, name, route] = match;
      if (name === "south" && route === failure && offline) return new Response(null, { status: 504 });
      if (route === "capabilities") return Response.json({
        multiUser: name !== "single", user: { id: "remote-mira", role: "superadmin" }, extensions: {},
      });
      if (route === "me/teams") return Response.json({ teams: [{
        id: "operations", name: `${name} Operations`, color: "blue", icon: "fa-users",
        allUsers: false, memberCount: 1, canManage: true,
        members: [{ id: "remote-mira", name: "Remote Mira" }], agentIds: ["scout"],
      }] });
    },
    agentCatalog: [
      { id: "scout", name: "Local Scout" },
      { id: "scout@north", name: "North Scout", avatar: "/north.png" },
    ],
  });
  loadCapabilities();
  const view = within(await findByRole(document.body, "main"));
  const north = within(await view.findByRole("region", { name: "north" }));
  expect(await north.findByText("North Scout")).toBeTruthy();
  expect(north.getByText("Remote Mira (you)")).toBeTruthy();
  expect(view.queryByText("Local Scout")).toBeNull();
  expect(view.queryByRole("heading", { name: "single" })).toBeNull();
  const south = within(view.getByRole("region", { name: "south" }));
  expect(await south.findByRole("alert")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Edit members" })).toBeNull();
  expect(view.queryByRole("link", { name: "Manage in Admin" })).toBeNull();

  const sidebar = within(getByRole(document.body, "navigation", { name: "Account settings" }));
  const count = within(sidebar.getByRole("link", { name: /^Your teams/ }));
  expect(count.getByRole("img", { name: "1 item" })).toBeTruthy();
  expect(requests).not.toContain("/api/relay/gateways/single/api/me/teams");
  offline = false;
  south.getByRole("button", { name: "Retry" }).click();
  expect(await south.findByRole("heading", { name: "south Operations" })).toBeTruthy();
  expect(count.getByRole("img", { name: "2 items" })).toBeTruthy();
  expect(requests.filter((path) => path === "/api/relay/gateways/north/api/me/teams")).toHaveLength(1);
});

it.each(["admin", "superadmin"])("offers the local team action for %s", async (role) => {
  const { loadCapabilities, requests } = openAdmin("/account/teams", role);
  loadCapabilities();
  const view = within(await findByRole(document.body, "main"));
  await view.findByRole("heading", { name: "Field Notes" });
  if (role === "superadmin") {
    expect(view.getByRole("link", { name: "Manage in Admin" }).getAttribute("href")).toBe("/admin/teams");
    expect(view.queryByRole("button", { name: "Edit members" })).toBeNull();
    return;
  }
  expect(view.queryByRole("link", { name: "Manage in Admin" })).toBeNull();
  await view.findByText("The Scout");
  const managed = view.getAllByRole("article").find((card) => within(card).queryByRole("heading", { name: "Field Notes" }))!;
  const edit = view.getAllByRole("button", { name: "Edit members" });
  expect(edit).toEqual([within(managed).getByRole("button", { name: "Edit members" })]);
  edit[0].click();
  const dialog = within(await findByRole(document.body, "dialog", { name: "Field Notes" }));
  expect(await dialog.findByText("Mira")).toBeTruthy();
  expect(dialog.queryByRole("heading", { name: /^Agents/ })).toBeNull();
  expect(requests).toContain("/api/teams/field-notes/members");
  expect(requests).not.toContain("/api/teams/field-notes/agents");
});

it.each([
  ["admin", [], "/admin/teams", "Teams"],
  ["superadmin", [], "/admin/teams", "Teams"],
  ["user", [], "/account/teams", "Your teams"],
  [undefined, [], "/agents", "Agents"],
  [undefined, ["north"], "/agents", "Agents"],
] as const)("opens the legacy Teams destination for %s with links %j", async (role, gateways, destination, title) => {
  const { loadCapabilities } = openAdmin("/teams", role, { gateways: [...gateways] });
  expect(location.pathname).toBe("/teams");
  loadCapabilities();
  await waitFor(() => {
    expect(location.pathname).toBe(destination);
    expect(getByRole(document.body, "heading", { name: title, level: 1 })).toBeTruthy();
  });
});

it("keeps the local Your teams link available when its roster read fails", async () => {
  let unavailable = true;
  const { loadCapabilities } = openAdmin("/account/teams", "user", {
    additionalResponse: (path) => path === "/api/me/teams" && unavailable ? new Response(null, { status: 503 }) : undefined,
  });
  loadCapabilities();
  const view = within(await findByRole(document.body, "main"));
  await view.findByRole("alert");
  const sidebar = within(getByRole(document.body, "navigation", { name: "Account settings" }));
  const item = within(sidebar.getByRole("link", { name: "Your teams", current: "page" }));
  expect(item.queryByRole("img")).toBeNull();
  unavailable = false;
  view.getByRole("button", { name: "Retry" }).click();
  expect(await view.findByText("Mira (you)")).toBeTruthy();
  expect(item.getByRole("img", { name: "2 items" })).toBeTruthy();
});

it("drops a linked team's old roster while a replacement link is classified", async () => {
  const replacement = Promise.withResolvers<Response>();
  let relinked = false;
  const { loadCapabilities } = openAdmin("/account/teams", undefined, {
    gateways: ["north"],
    additionalResponse: (path) => {
      if (path === "/api/relay/link/start") {
        relinked = true;
        return Response.json({ status: "linked", name: "north" });
      }
      if (path === "/api/relay/gateways/north/api/capabilities") {
        return relinked ? replacement.promise : Response.json({ multiUser: true, user: { id: "original" } });
      }
      if (path === "/api/relay/gateways/north/api/me/teams") {
        return Response.json({ teams: [{
          id: "team", name: relinked ? "Replacement team" : "Original team", color: "blue", icon: "fa-users",
          allUsers: false, memberCount: 1, canManage: false, agentIds: [],
          members: [{ id: relinked ? "replacement" : "original", name: relinked ? "New Caller" : "Original Caller" }],
        }] });
      }
    },
  });
  loadCapabilities();
  const view = within(await findByRole(document.body, "main"));
  await view.findByText("Original Caller (you)");
  const sidebar = within(getByRole(document.body, "navigation", { name: "Account settings" }));
  expect(within(sidebar.getByRole("link", { name: /^Your teams/ })).getByRole("img", { name: "1 item" })).toBeTruthy();
  await startLink("https://north.example", "north");
  expect(view.queryByText("Original Caller (you)")).toBeNull();
  expect(sidebar.queryByRole("link", { name: /^Your teams/ })).toBeNull();

  replacement.resolve(Response.json({ multiUser: true, user: { id: "replacement" } }));
  expect(await view.findByText("New Caller (you)")).toBeTruthy();
  expect(within(sidebar.getByRole("link", { name: /^Your teams/ })).getByRole("img", { name: "1 item" })).toBeTruthy();
});
