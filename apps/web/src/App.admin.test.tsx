// @vitest-environment jsdom
import { findByRole, getAllByRole, getAllByText, getByRole, queryByRole, waitFor, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import App from "./App";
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

function openAdmin(path: string, role?: string) {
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
    if (path === "/api/capabilities") return capabilities.promise;
    if (path === "/api/admin/users") return Response.json({ users: [] });
    if (path === "/api/admin/users/no-team") {
      return Response.json({ users: [{ id: "vale", name: "Vale", email: "vale@example.test", approved: true, role: "user" }] });
    }
    if (path === "/api/teams") {
      return Response.json({ teams: [{
        id: "field-notes", name: "Field Notes", description: "Test team", color: "blue", icon: "fa-users",
        allUsers: false, private: false, memberCount: 1, canManage: true, createdBy: "mira", createdAt: "2026-01-01",
      }] });
    }
    if (path === "/api/relay/gateways") return Response.json({ gateways: [] });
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
