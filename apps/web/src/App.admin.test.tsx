// @vitest-environment jsdom
import { fireEvent, findByRole, getAllByRole, getAllByText, getByRole, queryByRole, waitFor, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import App from "./App";
import { startLink } from "./api/relay-link";
import { resetCapabilitiesForTests } from "./lib/capabilities";
import { setSidebarCollapsedPersistent } from "./lib/layout";

const sessionState = vi.hoisted(() => ({ data: null as { user: { id: string; name: string; approved: boolean; role: string } } | null }));
vi.mock("./auth/client", () => ({
  useSession: () => () => ({ data: sessionState.data, isPending: false }),
  signOut: vi.fn(),
}));

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
  setSidebarCollapsedPersistent(false);
  localStorage.clear();
  resetCapabilitiesForTests();
  vi.unstubAllGlobals();
});

function openAdmin(path: string, role?: string, options: {
  gateways?: string[];
  mobile?: boolean;
  agentCatalog?: { id: string; name: string; avatar?: string }[];
  additionalResponse?: (path: string) => Response | Promise<Response> | undefined;
} = {}) {
  const user = role ? { id: "mira", name: "Mira", approved: true, role } : undefined;
  sessionState.data = user ? { user } : null;
  history.replaceState(null, "", path);
  const capabilities = Promise.withResolvers<Response>();
  const requests: string[] = [];
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: options.mobile && query === "(max-width: 768px)", addEventListener() {}, removeEventListener() {} }));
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

it("opens linked Users from the URL and reloads the directory and permissions on gateway changes", async () => {
  const { loadCapabilities, requests } = openAdmin("/admin/users?gateway=Harbor", undefined, {
    gateways: ["Harbor", "Lookout"],
    additionalResponse: (path) => {
      const match = /^\/api\/relay\/gateways\/(Harbor|Lookout)\/api\/(capabilities|admin\/users)$/.exec(path);
      if (!match) return;
      const [, name, resource] = match;
      if (resource === "capabilities") {
        return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: name === "Harbor" ? "superadmin" : "admin" } });
      }
      return Response.json({ users: [{ id: "member", name: `${name} member`, role: "user", approved: false }], total: 1 });
    },
  });
  loadCapabilities();
  const main = within(document.body);
  await main.findByText("Harbor member");
  expect(main.getByRole("heading", { name: "Users", level: 1 })).toBeTruthy();
  expect(main.getByRole("combobox", { name: "Role" })).toBeTruthy();
  expect(main.queryByRole("button", { name: "View as" })).toBeNull();

  history.pushState(null, "", "/admin/users?gateway=Lookout");
  dispatchEvent(new PopStateEvent("popstate"));
  await main.findByText("Lookout member");
  expect(main.queryByText("Harbor member")).toBeNull();
  expect(main.queryByRole("combobox", { name: "Role" })).toBeNull();
  expect(main.getByRole("button", { name: "Approve" })).toBeTruthy();
  expect(requests).not.toContain("/api/admin/users");
});

it("shows linked team agents by name and removes their assignment on that gateway", async () => {
  const relay = "/api/relay/gateways/Harbor";
  const { loadCapabilities, requests } = openAdmin("/admin/teams?gateway=Harbor", undefined, {
    gateways: ["Harbor"],
    additionalResponse: (path) => {
      if (!path.startsWith(relay)) return;
      switch (path.slice(relay.length)) {
        case "/api/capabilities": return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "admin" } });
        case "/api/teams": return Response.json({ teams: [{ id: "field-notes", name: "Harbor Notes", canManage: true }] });
        case "/api/admin/users": case "/api/admin/users/no-team": return Response.json({ users: [] });
        case "/api/teams/field-notes/members": return Response.json({ members: [], allUsers: false });
        case "/api/teams/field-notes/agents": return Response.json({
          forks: ["scout", "scout@Harbor"].map((forkAgentId) => ({ forkAgentId, public: true, assignment: { mode: "list", teamIds: ["field-notes"] } })),
        });
        case "/api/agents": return Response.json([
          { id: "scout@Harbor", name: "Harbor Scout" },
          { id: "scout@Harbor@Harbor", name: "Harbor Archivist" },
        ]);
        case "/api/admin/teams/field-notes/agents/scout%40Harbor": return Response.json({ fork: {} });
      }
    },
  });
  loadCapabilities();
  await findByRole(document.body, "heading", { name: "Harbor Notes" });
  expect(queryByRole(document.body, "button", { name: "New team" })).toBeNull();
  (await findByRole(document.body, "button", { name: "Members" })).click();
  await findByRole(document.body, "button", { name: "Remove Harbor Scout from team" });
  (await findByRole(document.body, "button", { name: "Remove Harbor Archivist from team" })).click();
  within(await findByRole(document.body, "alertdialog", { name: "Remove Harbor Archivist from Harbor Notes?" }))
    .getByRole("button", { name: "Remove" }).click();
  await waitFor(() => expect(requests).toContain(relay + "/api/admin/teams/field-notes/agents/scout%40Harbor"));
  expect(requests).not.toContain(relay + "/api/admin/teams/field-notes/agents/scout");
});

it("switches Admin between eligible gateways and remembers the selection from the gear menu", async () => {
  const roleByName = new Map([["Harbor", "superadmin"], ["Lookout", "admin"], ["Quay", undefined], ["Beach", "user"]]);
  const { loadCapabilities } = openAdmin("/admin/quota", undefined, {
    gateways: [...roleByName.keys(), "Offline"],
    additionalResponse: (path) => {
      const match = /^\/api\/relay\/gateways\/([^/]+)\/api\/(.+)$/.exec(path);
      if (!match) return;
      const [, name, resource] = match;
      const role = roleByName.get(name);
      if (resource === "capabilities") {
        if (name === "Offline") return Response.json({}, { status: 504 });
        return Response.json({ multiUser: !!role, extensions: {}, user: role ? { id: "operator", role } : undefined });
      }
      if (resource === "admin/users") return Response.json({ users: [] });
      if (resource === "admin/top-extensions") {
        return Response.json({ extensions: [], mcp: [], candidates: { extensions: [], mcp: [] } });
      }
    },
  });
  loadCapabilities();
  const sidebar = () => within(getByRole(document.body, "navigation", { name: "Admin" }));
  const picker = () => sidebar().getByRole("combobox", { name: "Gateway" }) as HTMLSelectElement;
  await waitFor(() => expect(Array.from(picker().options, (option) => option.text)).toEqual([
    "This computer — Single-user", "Harbor — Superadmin", "Lookout — Admin", "Quay — Single-user",
  ]));
  const links = () => sidebar().getAllByRole("link").map((link) => link.textContent?.trim());
  const switchTo = (name: string) => fireEvent.change(picker(), { target: { value: name } });
  switchTo("Harbor");
  await waitFor(() => expect(location.pathname + location.search).toBe("/admin/users?gateway=Harbor"));
  expect(links()).toEqual(["Users", "Teams", "Agent management", "Extensions", "MCP servers", "Skills"]);
  expect(sidebar().getByText("You are superadmin on Harbor")).toBeTruthy();
  expect(sidebar().getByRole("link", { name: "Users", current: "page" })).toBeTruthy();

  sidebar().getByRole("link", { name: "Extensions" }).click();
  await waitFor(() => expect(location.pathname + location.search).toBe("/admin/extensions?gateway=Harbor"));
  expect(getAllByRole(document.body, "combobox", { name: "Gateway" })).toHaveLength(1);
  switchTo("Quay");
  await waitFor(() => expect(location.pathname + location.search).toBe("/admin/extensions?gateway=Quay"));
  expect(links()).toEqual(["Extensions", "MCP servers", "Skills"]);
  expect(sidebar().queryByRole("heading", { name: "Platform" })).toBeNull();
  expect(sidebar().queryByText(/You are/)).toBeNull();

  switchTo("Lookout");
  await waitFor(() => expect(location.pathname + location.search).toBe("/admin/users?gateway=Lookout"));
  expect(links()).toEqual(["Users", "Teams"]);
  expect(sidebar().getByText("You are admin on Lookout")).toBeTruthy();

  getByRole(document.body, "link", { name: "Agents" }).click();
  await waitFor(() => expect(location.pathname).toBe("/agents"));
  getByRole(document.body, "button", { name: "Settings" }).click();
  const admin = getByRole(document.body, "menuitem", { name: "Admin" });
  expect(admin.getAttribute("href")).toBe("/admin");
  admin.click();
  await waitFor(() => expect(location.pathname + location.search).toBe("/admin/users?gateway=Lookout"));
});

it("remembers a direct linked Admin visit with the mobile drawer closed", async () => {
  const { loadCapabilities } = openAdmin("/admin/users?gateway=Harbor", undefined, {
    mobile: true,
    gateways: ["Harbor"],
    additionalResponse: (path) => {
      if (path === "/api/relay/gateways/Harbor/api/capabilities") {
        return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "admin" } });
      }
      if (path === "/api/relay/gateways/Harbor/api/admin/users") return Response.json({ users: [] });
    },
  });
  loadCapabilities();
  await findByRole(document.body, "heading", { name: "Users", level: 1 });
  expect(queryByRole(document.body, "navigation", { name: "Admin" })).toBeNull();

  const visit = (path: string) => {
    history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  visit("/agents");
  await findByRole(document.body, "heading", { name: "Agents", level: 1 });
  visit("/admin");
  await waitFor(() => expect(location.pathname + location.search).toBe("/admin/users?gateway=Harbor"));
});

it("keeps an unanswered link selected, blocks its data request, and recovers with Retry", async () => {
  const relay = "/api/relay/gateways/Harbor";
  let reachable = false;
  const { loadCapabilities, requests } = openAdmin("/admin/users?gateway=Harbor", undefined, {
    gateways: ["Harbor"],
    additionalResponse: (path) => {
      if (path === "/api/relay/gateways") {
        return reachable ? Response.json({ gateways: [{ name: "Harbor" }] }) : Response.json({}, { status: 503 });
      }
      if (path === relay + "/api/capabilities") {
        return reachable
          ? Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "admin" } })
          : Response.json({ error: "remote_timeout" }, { status: 504 });
      }
      if (path === relay + "/api/admin/users") return Response.json({ users: [] });
    },
  });
  loadCapabilities();
  expect((await findByRole(document.body, "alert")).textContent).toContain("Could not read your permissions on Harbor");
  const sidebar = within(getByRole(document.body, "navigation", { name: "Admin" }));
  expect((sidebar.getByRole("combobox", { name: "Gateway" }) as HTMLSelectElement).value).toBe("Harbor");
  expect(sidebar.queryByRole("link", { name: "Users" })).toBeNull();
  expect(requests).not.toContain(relay + "/api/admin/users");

  reachable = true;
  getByRole(document.body, "button", { name: "Retry" }).click();
  await sidebar.findByRole("link", { name: "Users", current: "page" });
  await waitFor(() => expect(requests).toContain(relay + "/api/admin/users"));
  expect(queryByRole(document.body, "alert")).toBeNull();
});

it.each([
  ["/admin", undefined, "/admin/extensions", "Extensions"],
  ["/admin", "admin", "/admin/users", "User access"],
  ["/admin", "superadmin", "/admin/users", "User access"],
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

it("redirects linked Quota to the gateway’s first item without showing the local Quota page", async () => {
  const { loadCapabilities, requests } = openAdmin("/admin/quota?gateway=Harbor", undefined, {
    gateways: ["Harbor"],
    additionalResponse: (path) => {
      if (path === "/api/relay/gateways/Harbor/api/capabilities") {
        return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "superadmin" } });
      }
      if (path === "/api/relay/gateways/Harbor/api/admin/users") return Response.json({ users: [] });
    },
  });
  loadCapabilities();
  await findByRole(document.body, "heading", { name: "Users", level: 1 });
  await waitFor(() => expect(location.pathname + location.search).toBe("/admin/users?gateway=Harbor"));
  // The rail's quota rings read the local quota themselves; the redirected page must not render Quota.
  expect(queryByRole(document.body, "heading", { name: "Quota", level: 1 })).toBeNull();
  expect(requests).not.toContain("/api/relay/gateways/Harbor/api/admin/model-quota");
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
