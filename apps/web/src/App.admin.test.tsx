// @vitest-environment jsdom
import { findByRole, findByText, getAllByRole, getAllByText, getByRole, queryByRole, waitFor, within } from "@testing-library/dom";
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
    if (path === "/api/admin/skills") return Response.json({ skills: [], agent: [], system: [] });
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
  const { loadCapabilities, requests } = openAdmin("/settings/admin/users?gateway=Harbor", undefined, {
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

  history.pushState(null, "", "/settings/admin/users?gateway=Lookout");
  dispatchEvent(new PopStateEvent("popstate"));
  await main.findByText("Lookout member");
  expect(main.queryByText("Harbor member")).toBeNull();
  expect(main.queryByRole("combobox", { name: "Role" })).toBeNull();
  expect(main.getByRole("button", { name: "Approve" })).toBeTruthy();
  expect(requests).not.toContain("/api/admin/users");
});

it("shows linked team agents by name and removes their assignment on that gateway", async () => {
  const relay = "/api/relay/gateways/Harbor";
  const { loadCapabilities, requests } = openAdmin("/settings/admin/teams?gateway=Harbor", undefined, {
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

it("switches Administration between administrable gateways without moving Account or Configuration", async () => {
  const roleByName = new Map([["Harbor", "superadmin"], ["Lookout", "admin"], ["Quay", undefined], ["Beach", "user"]]);
  const { loadCapabilities } = openAdmin("/settings/admin/quota", undefined, {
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
  const sidebar = () => within(getByRole(document.body, "navigation", { name: "Settings" }));
  const hrefs = (prefix: string) => sidebar().getAllByRole("link")
    .filter((link) => link.getAttribute("href")?.startsWith(prefix)).map((link) => link.textContent?.trim());
  const outside = () => sidebar().getAllByRole("link").filter((link) => !link.getAttribute("href")?.startsWith("/settings/admin/")).map((link) => link.getAttribute("href"));
  const trigger = () => sidebar().getByRole("button", { name: /^Gateway to administer/ });
  // No gateway in the URL: the first gateway you administer, with a quota page it has none of, lands on its first page.
  await waitFor(() => expect(location.pathname + location.search).toBe("/settings/admin/users?gateway=Harbor"));
  const accountAndConfiguration = await waitFor(() => {
    const links = outside();
    expect(links).toContain("/settings/linked-gateways");
    return links;
  });
  expect(accountAndConfiguration).toEqual([
    "/settings/general", "/settings/teams", "/settings/pairings", "/settings/linked-gateways",
    "/settings/local-clis", "/settings/extensions", "/settings/mcp-servers", "/settings/skills", "/settings/subagents", "/settings/quota",
  ]);
  trigger().click();
  expect(sidebar().getAllByRole("option").map((option) => option.textContent)).toEqual(["HarborSuperadmin", "LookoutAdmin", "QuaySingle-user"]);
  expect(sidebar().getByText("You're a member on Beach, so it isn't listed.")).toBeTruthy();
  expect(sidebar().getByRole("option", { name: /Harbor/ }).getAttribute("aria-selected")).toBe("true");
  sidebar().getByRole("option", { name: /Harbor/ }).click();
  expect(hrefs("/settings/admin/")).toEqual(["Users", "Teams", "Agent management", "Extensions", "MCP servers", "Skills"]);
  expect(sidebar().getByRole("link", { name: "Users", current: "page" })).toBeTruthy();

  const link = (href: string) => sidebar().getAllByRole("link").find((item) => item.getAttribute("href") === href)!;
  link("/settings/admin/extensions?gateway=Harbor").click();
  await waitFor(() => expect(location.pathname + location.search).toBe("/settings/admin/extensions?gateway=Harbor"));
  const choose = (name: RegExp) => { trigger().click(); sidebar().getByRole("option", { name }).click(); };
  choose(/Quay/);
  await waitFor(() => expect(location.pathname + location.search).toBe("/settings/admin/extensions?gateway=Quay"));
  expect(hrefs("/settings/admin/")).toEqual(["Extensions", "MCP servers", "Skills"]);
  expect(outside()).toEqual(accountAndConfiguration);

  choose(/Lookout/);
  await waitFor(() => expect(location.pathname + location.search).toBe("/settings/admin/users?gateway=Lookout"));
  expect(hrefs("/settings/admin/")).toEqual(["Users", "Teams"]);
  expect(outside()).toEqual(accountAndConfiguration);
  expect(trigger().textContent).toBe("LookoutAdmin");

  // On a Configuration page the picker only remembers its choice: that page never moves.
  getByRole(document.body, "link", { name: "Agents" }).click();
  await waitFor(() => expect(location.pathname).toBe("/agents"));
  getByRole(document.body, "button", { name: "Settings" }).click();
  const settings = getByRole(document.body, "menuitem", { name: "Settings" });
  expect(settings.getAttribute("href")).toBe("/settings");
  settings.click();
  await waitFor(() => expect(location.pathname).toBe("/settings/general"));
  await waitFor(() => expect(trigger().textContent).toBe("LookoutAdmin"));
  link("/settings/skills").click();
  await waitFor(() => expect(location.pathname).toBe("/settings/skills"));
  choose(/Harbor/);
  expect(location.pathname + location.search).toBe("/settings/skills");
  expect(trigger().textContent).toBe("HarborSuperadmin");
});

it("shows the gateway name beside the Administration heading, with no picker, for a single administrable gateway", async () => {
  const { loadCapabilities } = openAdmin("/settings/general", undefined, {
    gateways: ["Harbor", "Beach"],
    additionalResponse: (path) => {
      if (path === "/api/relay/gateways/Harbor/api/capabilities") return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "superadmin" } });
      if (path === "/api/relay/gateways/Beach/api/capabilities") return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "user" } });
    },
  });
  loadCapabilities();
  const sidebar = within(await findByRole(document.body, "navigation", { name: "Settings" }));
  const heading = await sidebar.findByRole("heading", { name: /Administration/ });
  expect(heading.textContent).toBe("Administration" + "Harbor");
  expect(sidebar.queryByRole("button", { name: /^Gateway to administer/ })).toBeNull();
  expect(sidebar.getAllByRole("heading", { level: 3 }).map((item) => item.textContent)).toEqual(["Account", "Configuration", "AdministrationHarbor"]);
});

it("shows no Administration group to a member of every linked gateway", async () => {
  const { loadCapabilities } = openAdmin("/settings/general", undefined, {
    gateways: ["Beach"],
    additionalResponse: (path) => {
      if (path === "/api/relay/gateways/Beach/api/capabilities") return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "user" } });
    },
  });
  loadCapabilities();
  const sidebar = within(await findByRole(document.body, "navigation", { name: "Settings" }));
  await sidebar.findByRole("link", { name: "Pairings" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(sidebar.getAllByRole("heading", { level: 3 }).map((item) => item.textContent)).toEqual(["Account", "Configuration"]);
});

it("names whose setting a desktop page edits: this computer, or the gateway and the role there", async () => {
  const { loadCapabilities } = openAdmin("/settings/extensions", undefined, {
    gateways: ["Harbor"],
    additionalResponse: (path) => {
      if (path === "/api/relay/gateways/Harbor/api/capabilities") return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "superadmin" } });
      if (path === "/api/relay/gateways/Harbor/api/admin/users") return Response.json({ users: [] });
    },
  });
  loadCapabilities();
  expect(await findByText(document.body, "This computer", { selector: ".settings-scope" })).toBeTruthy();
  history.pushState(null, "", "/settings/admin/users?gateway=Harbor");
  window.dispatchEvent(new PopStateEvent("popstate"));
  expect(await findByText(document.body, "Harbor · Superadmin", { selector: ".settings-scope" })).toBeTruthy();
  history.pushState(null, "", "/settings/general");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await findByRole(document.body, "heading", { name: "General", level: 1 });
  expect(document.querySelector(".settings-scope")).toBeNull();
});

it("remembers a direct linked Administration visit with the mobile drawer closed", async () => {
  const { loadCapabilities } = openAdmin("/settings/admin/users?gateway=Lookout", undefined, {
    mobile: true,
    gateways: ["Harbor", "Lookout"],
    additionalResponse: (path) => {
      const match = /^\/api\/relay\/gateways\/(Harbor|Lookout)\/api\/(capabilities|admin\/users)$/.exec(path);
      if (!match) return;
      if (match[2] === "capabilities") return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "admin" } });
      return Response.json({ users: [] });
    },
  });
  loadCapabilities();
  await findByRole(document.body, "heading", { name: "Users", level: 1 });
  expect(queryByRole(document.body, "navigation", { name: "Settings" })).toBeNull();

  const visit = (path: string) => {
    history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  visit("/agents");
  await findByRole(document.body, "heading", { name: "Agents", level: 1 });
  // No gateway in the address: the remembered one, not the first.
  visit("/settings/admin/users");
  await waitFor(() => expect(location.pathname + location.search).toBe("/settings/admin/users?gateway=Lookout"));
});

it("keeps the Administration links on an administrable gateway when a bookmark names a member-only gateway", async () => {
  const { loadCapabilities } = openAdmin("/settings/admin/agent-management?gateway=Beach", undefined, {
    gateways: ["Harbor", "Beach"],
    additionalResponse: (path) => {
      const name = /^\/api\/relay\/gateways\/(Harbor|Beach)\/api\/capabilities$/.exec(path)?.[1];
      if (name) return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: name === "Harbor" ? "superadmin" : "user" } });
    },
  });
  loadCapabilities();
  await findByRole(document.body, "alert");
  const sidebar = within(getByRole(document.body, "navigation", { name: "Settings" }));
  expect(await sidebar.findByRole("heading", { name: /Administration\s*Harbor/ })).toBeTruthy();
  const item = sidebar.getByRole("link", { name: "Agent management" });
  expect(item.getAttribute("href")).toBe("/settings/admin/agent-management?gateway=Harbor");
  expect(item.hasAttribute("aria-current")).toBe(false);
  expect(location.pathname + location.search).toBe("/settings/admin/agent-management?gateway=Beach");
});

it("keeps an unanswered link selected, blocks its data request, and recovers with Retry", async () => {
  const relay = "/api/relay/gateways/Harbor";
  let reachable = false;
  const { loadCapabilities, requests } = openAdmin("/settings/admin/users?gateway=Harbor", undefined, {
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
  const sidebar = within(getByRole(document.body, "navigation", { name: "Settings" }));
  expect(sidebar.queryByRole("heading", { name: /Administration/ })).toBeNull();
  expect(sidebar.queryByRole("link", { name: "Users" })).toBeNull();
  expect(requests).not.toContain(relay + "/api/admin/users");

  reachable = true;
  getByRole(document.body, "button", { name: "Retry" }).click();
  await sidebar.findByRole("link", { name: "Users", current: "page" });
  await waitFor(() => expect(requests).toContain(relay + "/api/admin/users"));
  expect(queryByRole(document.body, "alert")).toBeNull();
});

it.each([
  ["/admin", undefined, "/settings/general", "General"],
  ["/admin/extensions", undefined, "/settings/extensions", "Extensions"],
  ["/admin/mcp-servers", undefined, "/settings/mcp-servers", "MCP servers"],
  ["/admin/skills", undefined, "/settings/skills", "Skills"],
  ["/admin/quota", undefined, "/settings/quota", "Quota"],
  ["/admin/users", "admin", "/settings/admin/users", "User access"],
  ["/admin/users", "superadmin", "/settings/admin/users", "User access"],
  ["/admin/teams", "admin", "/settings/admin/teams", "Teams"],
  ["/admin/agent-management", "superadmin", "/settings/admin/agent-management", "Agent management"],
  ["/admin/extensions", "superadmin", "/settings/admin/extensions", "Extensions"],
  ["/admin/mcp-servers", "superadmin", "/settings/admin/mcp-servers", "MCP servers"],
  ["/admin/skills", "superadmin", "/settings/admin/skills", "Skills"],
  ["/admin/quota", "superadmin", "/settings/admin/quota", "Quota"],
] as const)("opens %s for %s at %s", async (path, role, destination, title) => {
  const { loadCapabilities } = openAdmin(path, role);
  expect(location.pathname + location.search).toBe(path);
  loadCapabilities();
  await waitFor(() => {
    expect(location.pathname + location.search).toBe(destination);
    expect(getByRole(document.body, "heading", { name: title, level: 1 })).toBeTruthy();
  });
});

it.each([
  ["/settings/extensions/visibility", "superadmin", "/settings/admin/extensions/visibility", "Visibility"],
  ["/settings/mcp-servers/visibility", "superadmin", "/settings/admin/mcp-servers/visibility", "Visibility"],
  ["/settings/admin/mcp-servers/unknown", "superadmin", "/settings/admin/mcp-servers", "Servers"],
  ["/settings/extensions/visibility", undefined, "/settings/extensions", undefined],
  ["/settings/mcp-servers/visibility", undefined, "/settings/mcp-servers", undefined],
] as const)("resolves the settings tab URL %s after reading permissions", async (path, role, destination, selected) => {
  const { loadCapabilities, requests } = openAdmin(path, role);
  expect(location.pathname).toBe(path);
  loadCapabilities();
  await waitFor(() => expect(location.pathname).toBe(destination));
  if (selected) {
    await findByRole(document.body, "tab", { name: selected, selected: true });
  } else {
    expect(queryByRole(document.body, "tablist")).toBeNull();
    expect(requests).not.toContain("/api/admin/top-extensions");
  }
});

it("keeps the gateway query when following tabs on a linked superadmin's page", async () => {
  const relay = "/api/relay/gateways/Harbor/api";
  const { loadCapabilities, requests } = openAdmin("/settings/extensions/visibility?gateway=Harbor", undefined, {
    gateways: ["Harbor"],
    additionalResponse: (path) => {
      if (path === relay + "/capabilities") return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "superadmin" } });
      if (path === relay + "/admin/top-extensions") return Response.json({ extensions: [], mcp: [], system: { extensions: [], mcp: [] }, candidates: { extensions: [], mcp: [] } });
      if (path === relay + "/admin/extension-catalog") return Response.json({ entries: [] });
    },
  });
  loadCapabilities();
  await findByRole(document.body, "tab", { name: "Visibility", selected: true });
  expect(location.pathname).toBe("/settings/admin/extensions/visibility");
  expect(requests).toContain(relay + "/admin/top-extensions");
  expect(requests).not.toContain("/api/admin/top-extensions");
  const catalog = getByRole(document.body, "tab", { name: "Catalog" });
  expect(catalog.getAttribute("href")).toBe("/settings/admin/extensions?gateway=Harbor");
  catalog.click();
  await findByRole(document.body, "tab", { name: "Catalog", selected: true });
  expect(getByRole(document.body, "tab", { name: "Visibility" }).getAttribute("href")).toBe("/settings/admin/extensions/visibility?gateway=Harbor");
});

it("keeps a catalog install pending when switching to Visibility and back", async () => {
  const operation = Promise.withResolvers<Response>();
  const row = { id: "sample", name: "Sample", category: "data", usedByAgents: 0, state: "available", version: "1.0.0" };
  const { loadCapabilities, requests } = openAdmin("/settings/admin/extensions", "superadmin", {
    additionalResponse: (path) => {
      if (path === "/api/admin/extension-catalog") return Response.json({ entries: [row] });
      if (path === "/api/admin/extension-catalog/sample/install") return operation.promise;
    },
  });
  loadCapabilities();
  const install = await findByRole<HTMLButtonElement>(document.body, "button", { name: "Install" });
  install.click();
  await waitFor(() => expect(install.disabled).toBe(true));
  getByRole(document.body, "tab", { name: "Visibility" }).click();
  await findByRole(document.body, "tab", { name: "Visibility", selected: true });
  getByRole(document.body, "tab", { name: "Catalog" }).click();
  const visible = await findByRole<HTMLButtonElement>(document.body, "button", { name: "Install" });
  expect(visible.disabled).toBe(true);
  expect(requests.filter((path) => path === "/api/admin/extension-catalog/sample/install")).toHaveLength(1);
  operation.resolve(Response.json({ ...row, state: "installed", installedVersion: "1.0.0" }));
});

it("keeps ?gateway when an old Admin link names a linked gateway, and sends a Configuration page to Administration", async () => {
  const { loadCapabilities } = openAdmin("/admin/extensions?gateway=Harbor", undefined, {
    gateways: ["Harbor"],
    additionalResponse: (path) => {
      if (path === "/api/relay/gateways/Harbor/api/capabilities") return Response.json({ multiUser: true, extensions: {}, user: { id: "operator", role: "superadmin" } });
      if (path.startsWith("/api/relay/gateways/Harbor/api/")) return Response.json({ entries: [], extensions: [], mcp: [], candidates: { extensions: [], mcp: [] } });
    },
  });
  loadCapabilities();
  await waitFor(() => expect(location.pathname + location.search).toBe("/settings/admin/extensions?gateway=Harbor"));
  history.pushState(null, "", "/settings/skills?gateway=Harbor");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await waitFor(() => expect(location.pathname + location.search).toBe("/settings/admin/skills?gateway=Harbor"));
});

it.each([
  ["/settings/admin/teams", undefined, "/settings/general", "General"],
  ["/admin/teams", undefined, "/settings/general", "General"],
  ["/settings/admin/teams", "user", "/agents", "Agents"],
] as const)("sends a direct visit to %s for %s to %s before reading local teams", async (path, role, destination, title) => {
  const { loadCapabilities, requests } = openAdmin(path, role);
  loadCapabilities();
  await waitFor(() => {
    expect(location.pathname + location.search).toBe(destination);
    expect(getByRole(document.body, "heading", { name: title, level: 1 })).toBeTruthy();
  });
  expect(requests.filter((path) => path === "/api/teams" || path === "/api/admin/users/no-team")).toEqual([]);
});

it("redirects linked Quota to the gateway’s first item without showing the local Quota page", async () => {
  const { loadCapabilities, requests } = openAdmin("/settings/admin/quota?gateway=Harbor", undefined, {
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
  await waitFor(() => expect(location.pathname + location.search).toBe("/settings/admin/users?gateway=Harbor"));
  // The rail's quota rings read the local quota themselves; the redirected page must not render Quota.
  expect(queryByRole(document.body, "heading", { name: "Quota", level: 1 })).toBeNull();
  expect(requests).not.toContain("/api/relay/gateways/Harbor/api/admin/model-quota");
});

it.each(["admin", "superadmin"])("embeds local Teams management for a %s with one page title", async (role) => {
  const { loadCapabilities } = openAdmin("/settings/admin/teams", role);
  loadCapabilities();
  await findByRole(document.body, "heading", { name: "Field Notes" });
  expect(getAllByRole(document.body, "heading", { name: "Teams", level: 1 })).toHaveLength(1);
  expect(getAllByText(document.body, "Organize agents and users into teams.")).toHaveLength(1);
  expect(getByRole(document.body, "button", { name: "Members" })).toBeTruthy();
  expect(getByRole(document.body, "button", { name: "Edit" })).toBeTruthy();
  expect(!!queryByRole(document.body, "button", { name: "New team" })).toBe(role === "superadmin");
  expect(!!queryByRole(document.body, "button", { name: "Delete" })).toBe(role === "superadmin");
  expect(await findByRole(document.body, "region", { name: "No team (1)" })).toBeTruthy();
  const admin = within(getByRole(document.body, "navigation", { name: "Settings" }));
  expect(admin.getByRole("link", { name: "Teams", current: "page" })).toBeTruthy();
});

it("shows a member's teams, colleagues, and available agents in Account settings", async () => {
  const { loadCapabilities, requests } = openAdmin("/settings/teams", "user");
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
  const sidebar = within(getByRole(document.body, "navigation", { name: "Settings" }));
  const item = within(sidebar.getByRole("link", { name: /^Your teams/, current: "page" }));
  expect(item.getByRole("img", { name: "2 items" })).toBeTruthy();
  expect(requests.filter((path) => path === "/api/me/teams")).toHaveLength(1);
});

it.each(["capabilities", "me/teams"])("keeps a linked gateway's %s failure apart and retries it", async (failure) => {
  let offline = true;
  const { loadCapabilities, requests } = openAdmin("/settings/teams", undefined, {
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

  const sidebar = within(getByRole(document.body, "navigation", { name: "Settings" }));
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
  const { loadCapabilities, requests } = openAdmin("/settings/teams", role);
  loadCapabilities();
  const view = within(await findByRole(document.body, "main"));
  await view.findByRole("heading", { name: "Field Notes" });
  if (role === "superadmin") {
    expect(view.getByRole("link", { name: "Manage in Admin" }).getAttribute("href")).toBe("/settings/admin/teams");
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
  ["admin", [], "/settings/admin/teams", "Teams"],
  ["superadmin", [], "/settings/admin/teams", "Teams"],
  ["user", [], "/settings/teams", "Your teams"],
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
  const { loadCapabilities } = openAdmin("/settings/teams", "user", {
    additionalResponse: (path) => path === "/api/me/teams" && unavailable ? new Response(null, { status: 503 }) : undefined,
  });
  loadCapabilities();
  const view = within(await findByRole(document.body, "main"));
  await view.findByRole("alert");
  const sidebar = within(getByRole(document.body, "navigation", { name: "Settings" }));
  const item = within(sidebar.getByRole("link", { name: "Your teams", current: "page" }));
  expect(item.queryByRole("img")).toBeNull();
  unavailable = false;
  view.getByRole("button", { name: "Retry" }).click();
  expect(await view.findByText("Mira (you)")).toBeTruthy();
  expect(item.getByRole("img", { name: "2 items" })).toBeTruthy();
});

it("drops a replaced link's old roster and Administration access while it is classified", async () => {
  const replacement = Promise.withResolvers<Response>();
  let relinked = false;
  const { loadCapabilities } = openAdmin("/settings/teams", undefined, {
    gateways: ["north"],
    additionalResponse: (path) => {
      if (path === "/api/relay/link/start") {
        relinked = true;
        return Response.json({ status: "linked", name: "north" });
      }
      if (path === "/api/relay/gateways/north/api/capabilities") {
        return relinked ? replacement.promise : Response.json({ multiUser: true, user: { id: "original", role: "admin" } });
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
  const sidebar = within(getByRole(document.body, "navigation", { name: "Settings" }));
  expect(within(sidebar.getByRole("link", { name: /^Your teams/ })).getByRole("img", { name: "1 item" })).toBeTruthy();
  expect(await sidebar.findByRole("heading", { name: /Administration\s*north/ })).toBeTruthy();
  await startLink("https://north.example", "north");
  expect(view.queryByText("Original Caller (you)")).toBeNull();
  expect(sidebar.queryByRole("link", { name: /^Your teams/ })).toBeNull();
  expect(sidebar.queryByRole("heading", { name: /Administration/ })).toBeNull();

  replacement.resolve(Response.json({ multiUser: true, user: { id: "replacement", role: "user" } }));
  expect(await view.findByText("New Caller (you)")).toBeTruthy();
  expect(within(sidebar.getByRole("link", { name: /^Your teams/ })).getByRole("img", { name: "1 item" })).toBeTruthy();
  expect(sidebar.queryByRole("heading", { name: /Administration/ })).toBeNull();
});

async function settingsGroups(role: string | undefined) {
  const { loadCapabilities } = openAdmin("/settings/general", role);
  loadCapabilities();
  const nav = await findByRole(document.body, "navigation", { name: "Settings" });
  await within(nav).findByRole("link", { name: "General" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const groups: Record<string, string[]> = {};
  let group = "";
  for (const node of nav.querySelectorAll("h3, li a")) {
    if (node.tagName === "H3") groups[group = node.textContent ?? ""] = [];
    else groups[group].push(node.textContent?.trim() ?? "");
  }
  return groups;
}

it("shows a single-user computer with no link only Account and Configuration", async () => {
  expect(await settingsGroups(undefined)).toEqual({
    Account: ["General"],
    Configuration: ["Local CLIs", "Extensions", "MCP servers", "Skills", "Subagents", "Quota"],
  });
});

it.each([
  ["user", {
    Account: ["General", "Your teams", "Pairings", "Linked devices"],
  }],
  ["admin", {
    Account: ["General", "Your teams", "Pairings", "Linked devices"],
    Administration: ["Users", "Teams"],
  }],
  ["superadmin", {
    Account: ["General", "Your teams", "Pairings", "Linked devices"],
    Administration: ["Users", "Teams", "Agent management", "Extensions", "MCP servers", "Skills", "Quota"],
  }],
])("shows a direct multi-user %s these groups, and no Configuration", async (role, expected) => {
  expect(await settingsGroups(role)).toEqual(expected);
});

it("shows the whole settings list as the page on a phone, and a back link on each page", async () => {
  const { loadCapabilities } = openAdmin("/settings", "admin", { mobile: true });
  loadCapabilities();
  const list = within(await findByRole(document.body, "navigation", { name: "Settings" }));
  expect(list.getByRole("heading", { name: "Settings", level: 2 })).toBeTruthy();
  expect(list.getAllByRole("heading", { level: 3 }).map((item) => item.textContent)).toEqual(["Account", "Administration"]);
  expect(location.pathname).toBe("/settings");
  list.getByRole("link", { name: "Users" }).click();
  await findByRole(document.body, "heading", { name: "User access", level: 1 });
  const back = getByRole(document.body, "link", { name: "Settings" });
  expect(back.getAttribute("href")).toBe("/settings");
});

it.each([undefined, "superadmin", "admin", "user"])("opens Subagents settings for the correct gateway role (%s)", async (role) => {
  const { loadCapabilities, requests } = openAdmin("/settings/subagents", role, {
    additionalResponse: (path) => path === "/api/admin/subagents" ? Response.json({ available: false }) : undefined,
  });
  loadCapabilities();
  await waitFor(() => expect(location.pathname).toBe(role ? "/settings/admin/agent-management" : "/settings/subagents"));
  const sidebar = within(await findByRole(document.body, "navigation", { name: "Settings" }));
  if (!role) {
    const links = sidebar.getAllByRole("link").map((link) => link.textContent?.trim());
    const index = links.indexOf("Subagents");
    expect(links.slice(index - 1, index + 2)).toEqual(["Skills", "Subagents", "Quota"]);
    expect(sidebar.getByRole("link", { name: "Subagents", current: "page" })).toBeTruthy();
    await findByText(document.body, /Subagents are off on this computer/);
  } else {
    expect(sidebar.queryByRole("link", { name: "Subagents" })).toBeNull();
    if (role === "superadmin") {
      await findByText(document.body, /Subagents are off on the gateway's server/);
      expect(getByRole(document.body, "heading", { name: "Subagents", level: 2 })).toBeTruthy();
    } else {
      await findByText(document.body, "You do not have access to this page.");
      expect(requests).not.toContain("/api/admin/subagents");
    }
  }
});
