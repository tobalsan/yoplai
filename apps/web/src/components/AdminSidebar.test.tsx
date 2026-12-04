// @vitest-environment jsdom
import { getByRole, waitFor, within } from "@testing-library/dom";
import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../lib/capabilities";
import { AdminSidebar } from "./AdminSidebar";
import type { SectionSidebarProps } from "./SectionSidebars";

const session = vi.hoisted(() => ({ role: undefined as string | undefined }));
vi.mock("../auth/client", () => ({
  useSession: () => () => ({ isPending: false, data: session.role ? { user: { id: "mira", role: session.role } } : null }),
}));

function mountAdminSidebar(path: string, props?: Pick<SectionSidebarProps, "onSelect" | "pendingLocation">) {
  const history = createMemoryHistory();
  history.set({ value: path });
  return render(() => <MemoryRouter history={history}>
    <Route path="*path" component={() => <AdminSidebar collapsed={() => false} isCurrentSection {...props} />} />
  </MemoryRouter>, document.body);
}

afterEach(() => {
  session.role = undefined;
  vi.unstubAllGlobals();
  resetCapabilitiesForTests();
});

it.each([
  {
    mode: "single-user",
    multiUser: false,
    role: undefined,
    headings: [],
    linkGroups: [[
      ["Extensions", "/admin/extensions"],
      ["MCP servers", "/admin/mcp-servers"],
      ["Skills", "/admin/skills"],
      ["Quota", "/admin/quota"],
    ]],
  },
  {
    mode: "multi-user superadmin",
    multiUser: true,
    role: "superadmin",
    headings: ["People", "Platform"],
    linkGroups: [[
      ["Users", "/admin/users"],
      ["Teams", "/admin/teams"],
      ["Agent management", "/admin/agent-management"],
    ], [
      ["Extensions", "/admin/extensions"],
      ["MCP servers", "/admin/mcp-servers"],
      ["Skills", "/admin/skills"],
      ["Quota", "/admin/quota"],
    ]],
  },
])("shows the local Admin destinations in $mode mode", ({ multiUser, role, headings, linkGroups }) => {
  session.role = role;
  setCapabilitiesForTests({ multiUser, user: role ? { id: "mira", name: "Mira", role } : undefined });
  const dispose = mountAdminSidebar("/admin/quota");
  try {
    const admin = within(getByRole(document.body, "navigation", { name: "Admin" }));
    expect(admin.queryAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(headings);
    expect(admin.queryByRole("combobox", { name: "Gateway" })).toBeNull();
    expect(admin.getAllByRole("list").map((list) =>
      within(list).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])
    )).toEqual(linkGroups);
    expect(admin.getByRole("link", { name: "Quota", current: "page" })).toBeTruthy();
  } finally {
    dispose();
  }
});

it("keeps a single-user link in each of its three Admin destinations", async () => {
  setCapabilitiesForTests({ multiUser: false });
  vi.stubGlobal("fetch", async (path: string) => path === "/api/relay/gateways"
    ? Response.json({ gateways: [{ name: "team east" }] })
    : Response.json({ multiUser: false, extensions: {} }));
  const dispose = mountAdminSidebar("/admin/mcp-servers?gateway=team%20east");
  try {
    const admin = within(getByRole(document.body, "navigation", { name: "Admin" }));
    await waitFor(() => expect(admin.getByRole("link", { name: "MCP servers", current: "page" })).toBeTruthy());
    expect(admin.queryAllByRole("heading", { level: 3 })).toEqual([]);
    expect(admin.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Extensions", "/admin/extensions?gateway=team%20east"],
      ["MCP servers", "/admin/mcp-servers?gateway=team%20east"],
      ["Skills", "/admin/skills?gateway=team%20east"],
    ]);
    expect(admin.getByRole("link", { name: "MCP servers", current: "page" })).toBeTruthy();
  } finally {
    dispose();
  }
});

it("uses the pending destination for selection and notifies the shell when a link is chosen", () => {
  setCapabilitiesForTests({ multiUser: false });
  const onSelect = vi.fn();
  const dispose = mountAdminSidebar("/admin/extensions", {
    pendingLocation: () => ({ pathname: "/admin/skills-extra", search: "" }),
    onSelect,
  });
  try {
    const admin = within(getByRole(document.body, "navigation", { name: "Admin" }));
    expect(admin.queryByRole("link", { current: "page" })).toBeNull();
    admin.getByRole("link", { name: "Extensions" }).click();
    expect(onSelect).toHaveBeenCalledOnce();
  } finally {
    dispose();
  }
});
