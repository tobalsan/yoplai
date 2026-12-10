// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getByRole, queryByText } from "@testing-library/dom";
import { render } from "solid-js/web";
import { Suspense } from "solid-js";
import type { Agent } from "../api/types";
import type { AgentDashboard } from "../api/agents";
import type { AgentFork, Team } from "../api/teams";

const byText = <T extends HTMLElement>(selector: string, text: string) =>
  Array.from(document.body.querySelectorAll<T>(selector)).find((element) => element.textContent?.trim() === text)!;

// ── Mocks ─────────────────────────────────────────────────────────────────────

const {
  fetchAgentsMock,
  fetchAgentDashboardsMock,
  fetchSchedulesMock,
  fetchTeamsMock,
  fetchForksMock,
  setForkTeamsMock,
  setForkVisibilityMock,
  fetchAgentExtensionsMock,
  fetchMcpServersMock,
  addMcpServerMock,
  removeMcpServerMock,
  disconnectMcpServerMock,
  patchAgentExtensionMock,
  useSessionMock,
  useParamsMock,
  navigateMock,
  useLocationMock,
  fetchTopExtensionsMock,
  fetchMcpOAuthStatusMock,
} = vi.hoisted(() => ({
  fetchAgentsMock: vi.fn(),
  fetchAgentDashboardsMock: vi.fn(),
  fetchSchedulesMock: vi.fn(),
  fetchTeamsMock: vi.fn(),
  fetchForksMock: vi.fn(),
  setForkTeamsMock: vi.fn(),
  setForkVisibilityMock: vi.fn(),
  fetchAgentExtensionsMock: vi.fn(),
  fetchMcpServersMock: vi.fn(),
  addMcpServerMock: vi.fn(),
  removeMcpServerMock: vi.fn(),
  disconnectMcpServerMock: vi.fn(),
  patchAgentExtensionMock: vi.fn(),
  useSessionMock: vi.fn(),
  useParamsMock: vi.fn(),
  useLocationMock: vi.fn((): { state?: { backTo?: string }; search?: string } => ({ state: undefined })),
  navigateMock: vi.fn(),
  fetchTopExtensionsMock: vi.fn(),
  fetchMcpOAuthStatusMock: vi.fn(),
}));

vi.mock("../api/mcp-oauth-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/mcp-oauth-client")>()),
  fetchMcpOAuthStatus: fetchMcpOAuthStatusMock,
}));

vi.mock("../api/top-extensions", () => ({
  EMPTY_TOP_EXTENSIONS: { extensions: [], mcp: [], system: { extensions: [], mcp: [] } },
  fetchTopExtensions: fetchTopExtensionsMock,
}));

vi.mock("../api", () => ({
  fetchAgents: fetchAgentsMock,
  fetchAgentDashboards: fetchAgentDashboardsMock,
}));

vi.mock("../api/extensions", () => ({
  fetchAgentExtensions: fetchAgentExtensionsMock,
  patchAgentExtension: patchAgentExtensionMock,
  detailsPath: (agentId: string, extensionId: string) =>
    `/agents/${agentId}/extensions/${extensionId}`,
}));

vi.mock("../api/mcp-servers", () => ({
  refreshMcpServerIcon: vi.fn(),
  refreshMcpCatalogIcon: vi.fn(),
  cachedMcpServers: () => undefined,
  mcpDisplayName: (name: string, title?: string) => title || name.charAt(0).toUpperCase() + name.slice(1),
  fetchMcpServersFast: fetchMcpServersMock,
  fetchMcpServer: async () => ({ servers: [] }),
  addMcpServer: addMcpServerMock,
  removeMcpServer: removeMcpServerMock,
  disconnectMcpServer: disconnectMcpServerMock,
}));

vi.mock("../api/schedules", () => ({
  fetchSchedules: fetchSchedulesMock,
  updateSchedule: vi.fn(),
}));

vi.mock("../api/teams", () => ({
  fetchTeams: fetchTeamsMock,
  fetchForks: fetchForksMock,
  setForkTeams: setForkTeamsMock,
  setForkVisibility: setForkVisibilityMock,
}));

vi.mock("../auth/client", () => ({ useSession: useSessionMock }));

function appendChildren(el: HTMLElement, children: unknown): void {
  if (children == null) return;
  if (Array.isArray(children)) {
    children.forEach((child) => appendChildren(el, child));
    return;
  }
  if (children instanceof Node) {
    el.appendChild(children);
    return;
  }
  el.appendChild(document.createTextNode(String(children)));
}

vi.mock("@solidjs/router", () => ({
  A: (props: { href: string; class?: string; children: unknown; "aria-label"?: string }) => {
    const a = document.createElement("a");
    a.setAttribute("href", props.href);
    if (props["aria-label"]) a.setAttribute("aria-label", props["aria-label"]);
    if (props.class) a.className = props.class;
    appendChildren(a, props.children);
    return a;
  },
  useParams: () => useParamsMock(),
  useLocation: () => useLocationMock(),
  useNavigate: () => navigateMock,
}));

function fork(partial: Partial<AgentFork> & { sourcePoolId: string }): AgentFork {
  return {
    forkAgentId: partial.sourcePoolId,
    teamId: null,
    createdBy: "admin-1",
    createdAt: "now",
    assignedBy: null,
    assignedAt: null,
    public: false,
    ...partial,
    assignment: partial.assignment ?? { mode: "list", teamIds: partial.teamId ? [partial.teamId] : [] },
  };
}

import { EditAgent } from "./EditAgent";
import { OAuthClientRequiredError } from "../api/mcp-oauth-client";
import { defaultAvatarUrl } from "../lib/default-avatar";
import { defaultAvatarSources } from "../lib/default-avatar.fixture";
import {
  resetCapabilitiesForTests,
  setCapabilitiesForTests,
} from "../lib/capabilities";

// ── Helpers ───────────────────────────────────────────────────────────────────

function agent(partial: Partial<Agent> & { id: string }): Agent {
  return { name: partial.id, ...partial } as Agent;
}

function setSession(role: string | null) {
  useSessionMock.mockReturnValue(() => ({
    isPending: false,
    data: role ? { user: { id: "alice", role } } : null,
  }));
}

let container: HTMLElement;
let dispose: () => void;
let assign: ReturnType<typeof vi.fn>;

function queryAllByText(text: string): Node[] {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const matches: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent === text) matches.push(node);
  }
  return matches;
}

async function mountEdit(agentId: string) {
  useParamsMock.mockReturnValue({ agentId });
  vi.stubGlobal("location", { href: `http://localhost/agents/${agentId}/edit`, pathname: `/agents/${agentId}/edit`, search: "", hash: "", assign });
  dispose = render(() => <EditAgent />, container);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function openTab(label: string) {
  Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    .find((button) => button.textContent?.trim() === label)!
    .click();
}

beforeEach(() => {
  localStorage.clear();
  assign = vi.fn();
  setCapabilitiesForTests({ multiUser: true, extensions: { mcp: true } });
  fetchAgentsMock.mockReset().mockResolvedValue([]);
  fetchAgentDashboardsMock.mockReset().mockResolvedValue([]);
  fetchSchedulesMock.mockReset().mockResolvedValue([]);
  fetchTeamsMock.mockReset().mockResolvedValue([] as Team[]);
  fetchForksMock.mockReset().mockResolvedValue([] as AgentFork[]);
  fetchAgentExtensionsMock.mockReset().mockResolvedValue([]);
  fetchMcpServersMock.mockReset().mockResolvedValue({ servers: [], canConfigureTeam: true });
  addMcpServerMock.mockReset();
  fetchMcpOAuthStatusMock.mockReset();
  removeMcpServerMock.mockReset();
  disconnectMcpServerMock.mockReset();
  patchAgentExtensionMock.mockReset();
  setForkTeamsMock.mockReset();
  setForkVisibilityMock.mockReset();
  useSessionMock.mockReset();
  useParamsMock.mockReset();
  navigateMock.mockReset();
  useLocationMock.mockReset().mockReturnValue({ state: undefined });
  fetchTopExtensionsMock.mockReset().mockResolvedValue({ extensions: [], mcp: [], system: { extensions: [], mcp: [] } });
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  dispose?.();
  container.remove();
  resetCapabilitiesForTests();
  vi.unstubAllGlobals();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("EditAgent", () => {
  const mcpCardSelector = '.edit-agent-ext-item:has(a.edit-agent-ext-open[href^="/agents/scribe/mcp-servers/"])';

  it("loads the settings page of a remote agent from its relay id", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "pom@ams", name: "Pom (remote)", gateway: "ams" })]);
    await mountEdit("pom@ams");
    expect(container.textContent).toContain("Pom (remote)");
    expect(container.textContent).not.toContain("Agent not found.");
  });

  it("shows the default avatar of an agent that has no avatar", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "pom@ams", name: "Pom (remote)", gateway: "ams" })]);
    await mountEdit("pom@ams");
    expect(defaultAvatarSources(container)).toEqual([defaultAvatarUrl("pom@ams")]);
  });

  it("labels Connections and omits the private items toggle on a single-user gateway", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { scheduler: true } });
    setSession(null);
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    await mountEdit("scribe");
    expect(Array.from(container.querySelectorAll('[role="tab"]'), (tab) => tab.textContent)).toContain("Connections");
    openTab("Scheduled jobs");
    expect(container.querySelector('[aria-label="Show other users’ private items"]')).toBeNull();
    openTab("Dashboards");
    expect(container.querySelector('[aria-label="Show other users’ private items"]')).toBeNull();
  });

  it("opens Scheduled jobs from the credential banner's Schedules link", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true, scheduler: true } });
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchSchedulesMock.mockResolvedValue([{ id: "digest", agentId: "scribe", name: "Morning digest", schedule: {}, payload: {} }]);
    useParamsMock.mockReturnValue({ agentId: "scribe" });
    useLocationMock.mockReturnValue({ state: undefined, search: "?tab=schedules" });
    dispose = render(() => <EditAgent />, container);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Scheduled jobs");
    expect(container.querySelector(".schedule-title")?.textContent).toContain("Morning digest");
  });

  it("keeps privacy filtering responsive through pending, failed and recovered job polls", async () => {
    vi.useFakeTimers();
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true, scheduler: true }, enableCronMonitoring: true });
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    const jobs = [
      { id: "private", agentId: "scribe", name: "Bob private job", credentialMode: "owner", ownerUserId: "bob", schedule: {}, payload: {} },
      { id: "team", agentId: "scribe", name: "Team job", credentialMode: "team", schedule: {}, payload: {} },
    ];
    fetchSchedulesMock.mockResolvedValue(jobs);
    useParamsMock.mockReturnValue({ agentId: "scribe" });
    dispose = render(() => <EditAgent />, container);
    await vi.advanceTimersByTimeAsync(0);
    openTab("Scheduled jobs");
    await vi.advanceTimersByTimeAsync(0);
    const titles = () => Array.from(container.querySelectorAll(".schedule-title"), (row) => row.textContent);
    expect(titles()).toEqual(["Team job"]);
    let rejectPoll!: (error: Error) => void;
    fetchSchedulesMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPoll = reject; }));
    await vi.advanceTimersByTimeAsync(2_000);
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Show other users’ private items"]')!;
    toggle.click();
    expect(titles()).toEqual(["Bob private job", "Team job"]);
    toggle.click();
    expect(titles()).toEqual(["Team job"]);
    rejectPoll(new Error("Poll failed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(titles()).toEqual(["Team job"]);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Poll failed");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(titles()).toEqual(["Team job"]);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
  it.each([false, true])("keeps the toggle usable across tabs when storage writes fail (reads blocked: %s)", async (blockReads) => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true, scheduler: true } });
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchSchedulesMock.mockResolvedValue([{
      id: "private", agentId: "scribe", name: "Bob private job", credentialMode: "owner", ownerUserId: "bob", schedule: {}, payload: {},
    }]);
    await mountEdit("scribe");
    if (blockReads) vi.spyOn(localStorage, "getItem").mockImplementation(() => { throw new Error("Storage blocked"); });
    vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("Storage blocked"); });
    openTab("Dashboards");
    container.querySelector<HTMLButtonElement>('[aria-label="Show other users’ private items"]')!.click();
    openTab("Scheduled jobs");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector(".schedule-title")?.textContent).toBe("Bob private job");
    container.querySelector<HTMLButtonElement>('[aria-label="Show other users’ private items"]')!.click();
    expect(container.querySelector(".schedules-note")?.textContent).toBe("No scheduled jobs yet.");
    vi.restoreAllMocks();
    container.querySelector<HTMLButtonElement>('[aria-label="Show other users’ private items"]')!.click();
    expect(container.querySelector(".schedule-title")?.textContent).toBe("Bob private job");
    container.querySelector<HTMLButtonElement>('[aria-label="Show other users’ private items"]')!.click();
  });
  it.each(["superadmin", "admin", "user", null])("keeps default empty states and limits the toggle to superadmins: %s", async (role) => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true, scheduler: true } });
    setSession(role);
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentDashboardsMock.mockResolvedValue([{
      id: "private", agentId: "scribe", agentName: "Scribe", title: "Bob private dashboard", slug: "private.html", link: "/d/private",
      isOwner: false, legacy: false, shared: false, params: [], linksTo: [], updatedAt: null, publishedAt: null, ownerName: "Bob", mode: "read",
    }]);
    fetchSchedulesMock.mockResolvedValue([{
      id: "private", agentId: "scribe", name: "Bob private job", credentialMode: "owner", ownerUserId: "bob", schedule: {}, payload: {},
    }]);
    await mountEdit("scribe");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector('[aria-label="Show other users’ private items"]') !== null).toBe(role === "superadmin");
    if (role === "superadmin") {
      expect(container.querySelector(".edit-agent-dashboards")?.textContent).toBe("No dashboards yet.");
    } else {
      expect(container.querySelector(".edit-agent-dashboards")?.textContent).toContain("Bob private dashboard");
    }
    openTab("Scheduled jobs");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector('[aria-label="Show other users’ private items"]') !== null).toBe(role === "superadmin");
    if (role === "superadmin") {
      expect(container.querySelector(".schedules-note")?.textContent).toBe("No scheduled jobs yet.");
      expect(container.querySelector(".schedule-list")).toBeNull();
    } else {
      expect(container.querySelector(".schedule-title")?.textContent).toBe("Bob private job");
    }
  });
  it("shares the private-items toggle across tabs and remembers it on remount", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true, scheduler: true } });
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentDashboardsMock.mockResolvedValue([{
      id: "private", agentId: "scribe", agentName: "Scribe", title: "Bob private dashboard", slug: "private.html", link: "/d/private",
      isOwner: false, legacy: false, shared: false, params: [], linksTo: [], updatedAt: null, publishedAt: null, ownerName: "Bob", mode: "read",
    }]);
    fetchSchedulesMock.mockResolvedValue([{
      id: "private", agentId: "scribe", name: "Bob private job", credentialMode: "owner", ownerUserId: "bob", schedule: {}, payload: {},
    }]);
    localStorage.setItem("yoplai:show-private-items", "true");
    await mountEdit("scribe");
    expect(container.querySelector('[aria-label="Show other users’ private items"]')).toBeNull();
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector(".edit-agent-dashboards")?.textContent).toContain("Bob private dashboard");
    const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Show other users’ private items"]')!;
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(toggle().textContent).toBe("");
    expect(toggle().title).toBe("Hide other users’ private items");
    toggle().click();
    expect(container.querySelector(".edit-agent-dashboards")?.textContent).toContain("No dashboards yet.");
    expect(container.querySelector(".edit-agent-dashboards")?.textContent).not.toMatch(/Bob private|hidden/i);
    openTab("Scheduled jobs");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector(".schedules-note")?.textContent).toBe("No scheduled jobs yet.");
    expect(container.querySelector(".schedule-list")).toBeNull();
    toggle().click();
    expect(container.querySelector(".schedule-title")?.textContent).toBe("Bob private job");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector(".edit-agent-dashboards")?.textContent).toContain("Bob private dashboard");
    dispose();
    await mountEdit("scribe");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".edit-agent-dashboards")?.textContent).toContain("Bob private dashboard");
    toggle().click();
    dispose();
    await mountEdit("scribe");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".edit-agent-dashboards")?.textContent).toContain("No dashboards yet.");
  });
  it("hides foreign private dashboards before grouping, without naming a hidden parent", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    const row = { agentId: "scribe", agentName: "Scribe", publishedAt: null, updatedAt: null, mode: "read" as const, ownerName: "Bob", isOwner: false, legacy: false, shared: false, params: [], linksTo: [] };
    fetchAgentDashboardsMock.mockResolvedValue([
      { ...row, id: "private", title: "Bob private", slug: "private.html", link: "/d/private", linksTo: ["child.html"] },
      { ...row, id: "own", title: "My dashboard", slug: "own.html", link: "/d/own", isOwner: true },
      { ...row, id: "legacy", title: "Legacy dashboard", slug: "legacy.html", link: "/d/legacy", legacy: true },
      { ...row, id: "shared", title: "Shared dashboard", slug: "shared.html", link: "/d/shared", shared: true },
      { ...row, id: "child", title: "Shared child", slug: "child.html", link: "/d/child", params: ["id"], shared: true },
    ]);
    await mountEdit("scribe");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.textContent).not.toContain("Bob private");
    for (const title of ["My dashboard", "Legacy dashboard", "Shared dashboard", "Shared child"]) expect(container.textContent).toContain(title);
    expect(container.querySelector(".edit-agent-subpages")?.textContent).toContain("not linked from any top page");
  });
  it("links back to the agents list by default", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe", name: "Scribe" })]);
    await mountEdit("scribe");
    const back = Array.from(container.querySelectorAll("a")).find((link) => link.textContent?.includes("Back to agents"));
    expect(back?.getAttribute("href")).toBe("/agents");
  });

  it("links back to the chat that opened the settings", async () => {
    setSession("admin");
    useLocationMock.mockReturnValue({ state: { backTo: "/chat/scribe?session=abc" } });
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe", name: "Scribe" })]);
    await mountEdit("scribe");
    const back = Array.from(container.querySelectorAll("a")).find((link) => link.textContent?.includes("Back to chat"));
    expect(back?.getAttribute("href")).toBe("/chat/scribe?session=abc");
  });

  it("renders the target agent name, role and avatar for an admin", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([
      agent({ id: "scribe", name: "Scribe", role: "Writer", avatar: "📝" }),
    ]);
    await mountEdit("scribe");

    expect(getByRole(container, "heading", { name: "Scribe", level: 1 })).toBeTruthy();
    expect(queryByText(container, "Writer")).not.toBeNull();
    expect(queryByText(container, "📝")).not.toBeNull();
  });

  it("shows a not-found message when the agent id is unknown", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    await mountEdit("ghost");

    expect(container.textContent).toContain("Agent not found");
  });

  it("allows a non-admin to open a team agent edit page", async () => {
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([]);
    await mountEdit("scribe");

    expect(navigateMock).not.toHaveBeenCalledWith("/", { replace: true });
    expect(container.querySelector(".edit-agent")).not.toBeNull();
    expect(fetchAgentExtensionsMock).toHaveBeenCalledWith("scribe", undefined);
  });

  it("shows dashboards for the accessible agent with working open and copy links", async () => {
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentDashboardsMock.mockResolvedValue([{
      title: "Writing Report", slug: "report.html",
      updatedAt: "2026-09-25T10:00:00.000Z", link: "https://yoplai.test/d/stable-link",
      params: [], linksTo: [],
    }]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await mountEdit("scribe");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchAgentDashboardsMock).toHaveBeenCalledWith("scribe", undefined);
    expect(container.textContent).toContain("Writing Report");
    expect(container.textContent).not.toContain("report.html");
        expect(byText<HTMLAnchorElement>("a", "Open").getAttribute("href")).toBe("https://yoplai.test/d/stable-link");
    byText<HTMLButtonElement>("button", "Copy link").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledWith("https://yoplai.test/d/stable-link");
  });

  it("lists top dashboards once and parameter pages once with their top-page parents", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    const dashboard = (slug: string, params: string[], linksTo: string[]) => ({
      title: slug, slug: `${slug}.html`, params, linksTo: linksTo.map((link) => `${link}.html`),
      updatedAt: "2026-09-25T10:00:00.000Z", link: `/d/${slug}`,
    });
    fetchAgentDashboardsMock.mockResolvedValue([
      dashboard("clients", [], ["client", "qbr", "csm", "missing"]),
      dashboard("csm", [], ["client"]),
      dashboard("client", ["id"], ["qbr", "clients", "client"]),
      dashboard("qbr", ["id"], ["client"]),
      dashboard("orphan", ["name"], ["orphan-child"]),
    ]);
    await mountEdit("scribe");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const panel = container.querySelector(".edit-agent-dashboards")!;
    const top = panel.querySelectorAll(":scope > ul > li");
    expect(Array.from(top, (li) => li.querySelector("strong")?.textContent)).toEqual(["clients", "csm"]);
    expect(Array.from(panel.querySelectorAll("a")).filter((a) => a.textContent === "Open")).toHaveLength(2);
    const sub = Array.from(panel.querySelectorAll(".edit-agent-subpages li"));
    expect(sub.map((li) => li.querySelector("strong")?.textContent)).toEqual(["client", "qbr", "orphan"]);
    const parents = (li: Element) => Array.from(li.querySelectorAll("a"), (a) => [a.textContent, a.getAttribute("href")]);
    expect(parents(sub[0]!)).toEqual([["clients", "/d/clients"], ["csm", "/d/csm"]]);
    expect(parents(sub[1]!)).toEqual([["clients", "/d/clients"], ["csm", "/d/csm"]]);
    expect(sub[2]!.textContent).toContain("not linked from any top page");
    expect(panel.querySelector(".edit-agent-subpages p")?.textContent).toContain("need dynamic arguments in the URL");
  });

  it("shows parameter pages when no dashboard can be opened without arguments", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentDashboardsMock.mockResolvedValue([{
      title: "Client", slug: "client.html", params: ["id"], linksTo: [],
      updatedAt: "2026-09-25T10:00:00.000Z", link: "/d/client",
    }]);
    await mountEdit("scribe");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const panel = container.querySelector(".edit-agent-dashboards")!;
    expect(panel.textContent).toContain("Detail pages");
    expect(panel.textContent).toContain("Client");
    expect(Array.from(panel.querySelectorAll("a")).filter((a) => a.textContent === "Open")).toHaveLength(0);
    expect(panel.textContent).not.toContain("No dashboards yet.");
  });

  it("loads scheduled jobs for the accessible agent", async () => {
    setCapabilitiesForTests({ multiUser: true, extensions: { mcp: true, scheduler: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    await mountEdit("scribe");
    const schedulesTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((button) => button.textContent?.trim() === "Scheduled jobs");
    schedulesTab!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchSchedulesMock.mock.calls[0]?.[0]).toBe("scribe");
  });

  it("shows an empty dashboard state for an accessible agent", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    await mountEdit("scribe");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchAgentDashboardsMock).toHaveBeenCalledWith("scribe", undefined);
    expect(container.textContent).toContain("No dashboards yet.");
  });

  it("keeps tabs usable during a pending dashboard request and renders dashboards when it resolves", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    let resolveDashboards!: (dashboards: AgentDashboard[]) => void;
    fetchAgentDashboardsMock.mockReturnValue(new Promise<AgentDashboard[]>((resolve) => {
      resolveDashboards = resolve;
    }));
    await mountEdit("scribe");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.textContent).toContain("Loading dashboards…");

    openTab("Extensions");
    expect(container.querySelector(".edit-agent-extensions")).not.toBeNull();
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Extensions");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.textContent).toContain("Loading dashboards…");

    resolveDashboards([
      { id: "clients", agentId: "scribe", agentName: "Scribe", publishedAt: null, legacy: false, isOwner: false, shared: true, ownerName: "Alice", mode: "read", title: "Clients", slug: "clients.html", params: [], linksTo: ["client.html"], updatedAt: "2026-09-25T10:00:00.000Z", link: "/d/clients", chatHref: null },
      { id: "client", agentId: "scribe", agentName: "Scribe", publishedAt: null, legacy: false, isOwner: false, shared: true, ownerName: "Alice", mode: "read", title: "Client", slug: "client.html", params: ["id"], linksTo: [], updatedAt: "2026-09-25T10:00:00.000Z", link: "/d/client", chatHref: null },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.textContent).not.toContain("Loading dashboards…");
    const child = container.querySelector(".edit-agent-subpages li")!;
    expect(child.textContent).toContain("Client");
    expect(child.querySelector("a")?.getAttribute("href")).toBe("/d/clients");
    expect(byText<HTMLAnchorElement>("a", "Open").getAttribute("href")).toBe("/d/clients");
  });

  it("shows a dashboard load error", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentDashboardsMock.mockRejectedValue(new Error("network"));
    await mountEdit("scribe");
    openTab("Dashboards");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.textContent).toContain("Failed to load dashboards.");
  });

  it("lets a superadmin make a plain agent Private before assigning teams", async () => {
    setCapabilitiesForTests({ multiUser: true });
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchForksMock.mockResolvedValueOnce([]).mockResolvedValue([fork({ sourcePoolId: "scribe" })]);
    setForkVisibilityMock.mockResolvedValue(fork({ sourcePoolId: "scribe" }));
    await mountEdit("scribe");
    const visibility = () => container.querySelector<HTMLButtonElement>('button[aria-label="Agent visibility"]');
    expect(visibility()?.textContent).toBe("Public");
    visibility()!.click();
    await vi.waitFor(() => expect(visibility()?.textContent).toBe("Private"));
    expect(setForkVisibilityMock).toHaveBeenCalledWith("scribe", false, undefined);
  });

  it("lets the owning admin change visibility and refetches the fork", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchTeamsMock.mockResolvedValue([{ id: "own", name: "Writers", canManage: true } as Team]);
    const owned = fork({ sourcePoolId: "scribe", teamId: "own" });
    fetchForksMock.mockResolvedValueOnce([owned]).mockResolvedValue([{ ...owned, public: true }]);
    setForkVisibilityMock.mockResolvedValue({ ...owned, public: true });
    await mountEdit("scribe");
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Agent visibility"]')!;
    expect(toggle).not.toBeNull();
    expect(toggle.disabled).toBe(false);
    expect(toggle.textContent).toBe("Private");
    expect(toggle.closest("[title]")?.getAttribute("title")).toContain("Click to make it public");
    toggle.click();
    await vi.waitFor(() => expect(setForkVisibilityMock).toHaveBeenCalledWith("scribe", true, undefined));
    await vi.waitFor(() => expect(toggle.textContent).toBe("Public"));
    expect(fetchForksMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { role: "user", owned: false, state: "hidden" },
    { role: "admin", owned: false, state: "disabled" },
    { role: "admin", owned: true, state: "enabled" },
    { role: "superadmin", owned: false, state: "enabled" },
  ])("keeps Public visibility $state for $role (owned: $owned)", async ({ role, owned, state }) => {
    setSession(role);
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchTeamsMock.mockResolvedValue([{ id: "own", name: "Writers", canManage: true } as Team]);
    fetchForksMock.mockResolvedValue([fork({ sourcePoolId: "scribe", teamId: owned ? "own" : "foreign", public: true })]);
    await mountEdit("scribe");
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Agent visibility"]');
    if (state === "hidden") {
      expect(toggle).toBeNull();
      expect(fetchForksMock).not.toHaveBeenCalled();
    } else {
      expect(toggle).not.toBeNull();
      expect(toggle!.disabled).toBe(state === "disabled");
      expect(toggle!.textContent).toBe("Public");
    }
    if (state === "disabled") {
      toggle!.click();
      expect(setForkVisibilityMock).not.toHaveBeenCalled();
      // A Public agent can still join the admin's own team.
      const own = [...container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find((button) => button.textContent === "Writers");
      expect(own?.getAttribute("aria-pressed")).toBe("false");
    }
  });

  it("hides team buttons from an admin outside a Private agent's teams", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchTeamsMock.mockResolvedValue([{ id: "own", name: "Writers", canManage: true } as Team]);
    fetchForksMock.mockResolvedValue([fork({ sourcePoolId: "scribe", teamId: "foreign", public: false })]);
    await mountEdit("scribe");
    expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Writers")).toBe(false);
  });


  it("lets an admin assign an agent with no access record", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchForksMock.mockResolvedValue([]);
    fetchTeamsMock.mockResolvedValue([{ id: "t1", name: "Red", canManage: true } as Team]);
    setForkTeamsMock.mockResolvedValue(fork({ sourcePoolId: "scribe", teamId: "t1" }));
    await mountEdit("scribe");

    const section = container.querySelector(".edit-agent-team");
    expect(section).not.toBeNull();
    expect(section?.querySelector('[aria-label="Agent visibility"]')).toBeNull();

    const pill = container.querySelectorAll<HTMLButtonElement>(".edit-agent-team-pill")[0]!;
    pill.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const button = container.querySelector<HTMLButtonElement>(
      ".edit-agent-team-button"
    )!;
    expect(button.textContent).toBe("Save");
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(setForkTeamsMock).toHaveBeenCalledWith("scribe", { mode: "list", teamIds: ["t1"] }, undefined);
  });

  it("refetches extensions after assigning an agent to a team", async () => {
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchForksMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([fork({ sourcePoolId: "scribe", teamId: "t1" })]);
    fetchTeamsMock.mockResolvedValue([{ id: "t1", name: "Red", canManage: true } as Team]);
    setForkTeamsMock.mockResolvedValue(
      fork({ sourcePoolId: "scribe", teamId: "t1" })
    );
    await mountEdit("scribe");

    container.querySelectorAll<HTMLButtonElement>(".edit-agent-team-pill")[0]!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    container.querySelector<HTMLButtonElement>(".edit-agent-team-button")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchAgentExtensionsMock).toHaveBeenCalledTimes(2);
  });

  it("replaces an agent's explicit team list", async () => {
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchForksMock.mockResolvedValue([
      fork({ sourcePoolId: "scribe", teamId: "t1" }),
    ]);
    fetchTeamsMock.mockResolvedValue([
      { id: "t1", name: "Red", canManage: true } as Team,
      { id: "t2", name: "Blue", canManage: true } as Team,
    ]);
    setForkTeamsMock.mockResolvedValue(fork({ sourcePoolId: "scribe", teamId: "t2" }));
    await mountEdit("scribe");

    const section = container.querySelector(".edit-agent-team");
    const pills = container.querySelectorAll<HTMLButtonElement>(".edit-agent-team-pill");
    expect(pills[0]!.classList.contains("selected")).toBe(true);
    expect(section?.textContent).toContain("Red");

    pills[0]!.click();
    pills[1]!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const button = container.querySelector<HTMLButtonElement>(
      ".edit-agent-team-button"
    )!;
    expect(button.textContent).toBe("Save");
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const confirm = container.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(confirm.textContent).toContain("If you remove scribe from Red, members of Red can no longer chat with scribe.");
    expect(setForkTeamsMock).not.toHaveBeenCalled();
    [...confirm.querySelectorAll("button")].find((item) => item.textContent === "Remove")!.click();
    await vi.waitFor(() => expect(setForkTeamsMock).toHaveBeenCalledWith("scribe", { mode: "list", teamIds: ["t2"] }, undefined));
    await vi.waitFor(() => expect(container.querySelector('[role="alertdialog"]')).toBeNull());
  });

  it("warns that only a superadmin can reassign an agent left with no team", async () => {
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe", name: "Scribe" })]);
    fetchForksMock.mockResolvedValue([fork({ sourcePoolId: "scribe", teamId: "t1" })]);
    fetchTeamsMock.mockResolvedValue([{ id: "t1", name: "Red", canManage: true } as Team]);
    await mountEdit("scribe");

    container.querySelector<HTMLButtonElement>('[aria-pressed="true"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    [...container.querySelectorAll("button")].find((item) => item.textContent === "Save")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain("If you remove Scribe from Red, Scribe has no team. Only a superadmin can assign Scribe to a team again.");
    [...container.querySelectorAll("button")].find((item) => item.textContent === "Cancel" && item.closest('[role="alertdialog"]'))!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(setForkTeamsMock).not.toHaveBeenCalled();
  });

  it("limits an admin to their own teams and keeps other teams' links", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchForksMock.mockResolvedValue([]);
    fetchTeamsMock.mockResolvedValue([
      { id: "t1", name: "Red", canManage: true } as Team,
      { id: "t2", name: "Blue", canManage: false } as Team,
    ]);
    setForkTeamsMock.mockResolvedValue(fork({ sourcePoolId: "scribe", teamId: "t1" }));
    await mountEdit("scribe");

    const pills = container.querySelectorAll<HTMLButtonElement>(".edit-agent-team-pill");
    expect(pills).toHaveLength(1);
    expect(pills[0]!.disabled).toBe(false);
    expect(container.textContent).not.toContain("All teams");
    expect(container.querySelector(".edit-agent-team")?.textContent).not.toContain("Blue");
  });

  it("does not render the team controls for a non-admin", async () => {
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    await mountEdit("scribe");

    expect(container.querySelector(".edit-agent-team")).toBeNull();
  });

  it("shows a checkmark for set-up extensions and a + link otherwise", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    const base = {
      builtIn: false,
      configured: true,
      configJsonSchema: null,
      requiredSecrets: [],
      advancedConfigFields: [],
      configRoutePath: null,
    };
    fetchAgentExtensionsMock.mockResolvedValue([
      { ...base, id: "crm", displayName: "CRM", description: "", enabled: true, tier: "toggle-only" },
      { ...base, id: "mailer", displayName: "Mailer", description: "", enabled: false, tier: "toggle-only" },
      { ...base, id: "exa", displayName: "Exa", description: "", enabled: true, tier: "auto-form", requiredSecrets: ["apiKey"], configValues: { apiKey: "********" } },
      { ...base, id: "jira", displayName: "Jira", description: "", enabled: true, tier: "auto-form", requiredSecrets: ["token"], configValues: {} },
      { ...base, id: "notion", displayName: "Notion", description: "", enabled: false, tier: "auto-form", requiredSecrets: ["token"], configValues: {}, personalSecretFields: ["token"] },
      { ...base, id: "gmail", displayName: "Gmail", description: "", enabled: false, tier: "toggle-only", oauth: { provider: "google", scopes: [] }, oauthConnected: true },
      { ...base, id: "drive", displayName: "Drive", description: "", enabled: true, tier: "toggle-only", oauth: { provider: "google", scopes: [] }, oauthConnected: false },
    ]);
    await mountEdit("scribe");

    expect(container.querySelector(".edit-agent-ext-list [role=switch]")).toBeNull();
    const checked = Array.from(container.querySelectorAll(".edit-agent-ext-check")).map(
      (el) => el.getAttribute("aria-label")
    );
    expect(checked).toEqual(["CRM configured", "Exa configured", "Gmail configured", "Notion configured"]);
    const adds = Array.from(
      container.querySelectorAll<HTMLAnchorElement>("a.edit-agent-ext-add")
    ).map((el) => el.getAttribute("href"));
    expect(adds).toEqual([
      "/agents/scribe/extensions/drive",
      "/agents/scribe/extensions/jira",
      "/agents/scribe/extensions/mailer",
    ]);
  });

  function seedSystemItems(enabled = true) {
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([
      { id: "webhooks", displayName: "Webhooks", description: "Incoming events", enabled, tier: "toggle-only", requiredSecrets: [] },
      { id: "notion", displayName: "Notion", description: "Notes", enabled: false, tier: "auto-form", requiredSecrets: [] },
    ]);
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: false, servers: [
      { name: "email", title: "AIMX Email", type: "http", url: "HTTPS://Email.test/mcp/?agent=scribe", auth: "none", state: enabled ? "connected" : "disconnected", readOnly: true },
      { name: "docs", title: "Public Docs", type: "http", url: "https://docs.test/mcp", auth: "none", state: "connected", readOnly: true },
      { name: "local", title: "Local tools", type: "stdio", auth: "stdio", state: "connected", readOnly: true },
    ] });
    fetchTopExtensionsMock.mockResolvedValue({ extensions: [], mcp: [], system: { extensions: ["webhooks"], mcp: ["https://email.test/mcp"] } });
  }

  it.each([
    { role: "user", enabled: true }, { role: "user", enabled: false },
    { role: "admin", enabled: true }, { role: "admin", enabled: false },
  ])("hides system extensions and MCP servers for $role, enabled=$enabled", async ({ role, enabled }) => {
    setCapabilitiesForTests({ multiUser: true, extensions: { mcp: true } });
    setSession(role);
    seedSystemItems(enabled);
    await mountEdit("scribe");
    expect(container.textContent).not.toContain("Webhooks");
    expect(container.textContent).not.toContain("AIMX Email");
    expect(container.textContent).toContain("Notion");
    expect(container.textContent).toContain("Public Docs");
    expect(container.textContent).toContain("Local tools");
  });

  it("shows system items with badges to a superadmin", async () => {
    setCapabilitiesForTests({ multiUser: true, extensions: { mcp: true } });
    setSession("superadmin");
    seedSystemItems();
    await mountEdit("scribe");
    expect(container.textContent).toContain("Webhooks");
    expect(container.textContent).toContain("AIMX Email");
    expect(container.textContent).toContain("Notion");
    expect(container.textContent).toContain("Public Docs");
    expect(queryAllByText("System")).toHaveLength(2);
  });

  it("shows the empty state when a user's only items are system items", async () => {
    setCapabilitiesForTests({ multiUser: true, extensions: { mcp: true } });
    setSession("user");
    seedSystemItems();
    fetchAgentExtensionsMock.mockResolvedValue([{ id: "webhooks", displayName: "Webhooks", enabled: true, tier: "toggle-only", requiredSecrets: [] }]);
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: false, servers: [
      { name: "email", title: "AIMX Email", type: "http", url: "https://email.test/mcp", auth: "none", state: "connected", readOnly: true },
    ] });
    await mountEdit("scribe");
    expect(container.textContent).toContain("No extensions available.");
    expect(container.textContent).not.toContain("Webhooks");
    expect(container.textContent).not.toContain("AIMX Email");
  });

  it.each(["user", "superadmin"])("ignores system flags in single-user mode for role %s", async (role) => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession(role);
    seedSystemItems();
    await mountEdit("scribe");
    expect(container.textContent).toContain("Webhooks");
    expect(container.textContent).toContain("AIMX Email");
    expect(container.textContent).toContain("Notion");
    expect(container.textContent).toContain("Public Docs");
    expect(queryAllByText("System")).toHaveLength(0);
  });

  it("sorts Top extensions and Top MCP servers first, then by name", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    const base = {
      builtIn: false,
      configured: true,
      configJsonSchema: null,
      requiredSecrets: [],
      advancedConfigFields: [],
      configRoutePath: null,
      description: "",
      enabled: true,
      tier: "toggle-only",
    };
    fetchAgentExtensionsMock.mockResolvedValue([
      { ...base, id: "alpha", displayName: "Alpha" },
      { ...base, id: "beta", displayName: "Beta" },
      { ...base, id: "zeta", displayName: "Zeta" },
    ]);
    fetchMcpServersMock.mockResolvedValue({
      canConfigureTeam: true,
      servers: [
        { name: "linear", type: "http", url: "https://mcp.linear.app/mcp/?x=1", auth: "oauth", state: "connected", readOnly: false },
        { name: "aaa", type: "http", url: "https://aaa.example/mcp", auth: "oauth", state: "connected", readOnly: false },
      ],
    });
    fetchTopExtensionsMock.mockResolvedValue({ extensions: ["zeta"], mcp: ["https://mcp.linear.app/mcp"], system: { extensions: [], mcp: [] } });
    await mountEdit("scribe");

    expect(Array.from(container.querySelectorAll(".edit-agent-ext-name")).map((n) => n.textContent)).toEqual([
      "Linear",
      "Zeta",
      "Aaa",
      "Alpha",
      "Beta",
    ]);
  });

  it("links the card body to the extension details page", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([
      {
        id: "crm",
        displayName: "CRM",
        description: "CRM tools",
        builtIn: false,
        enabled: true,
        configJsonSchema: null,
        requiredSecrets: [],
        tier: "toggle-only",
      },
    ]);
    await mountEdit("scribe");

    const link = container.querySelector<HTMLAnchorElement>(
      ".edit-agent-ext-open"
    )!;
    expect(link.getAttribute("href")).toBe("/agents/scribe/extensions/crm");
    expect(link.querySelector(".edit-agent-ext-name")?.textContent).toBe("CRM");
  });

  it("routes a needs-configuration auto-form extension to its config surface", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([{
      id: "exa",
      displayName: "Exa",
      description: "Search",
      builtIn: true,
      enabled: true,
      configured: false,
      missingConfig: ["apiKey"],
      configJsonSchema: { type: "object" },
      requiredSecrets: ["apiKey"],
      advancedConfigFields: [],
      configRoutePath: null,
      tier: "auto-form",
    }]);
    await mountEdit("scribe");

    const link = container.querySelector<HTMLAnchorElement>(".edit-agent-ext-open")!;
    expect(link.getAttribute("href")).toBe("/agents/scribe/extensions/exa");
    expect(link.textContent).toContain("Needs configuration");
  });

  it("shows missing channel settings and uses the configured check only when complete", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    const channel = { builtIn: true, enabled: true, teamOnly: true, requiredSecrets: [], tier: "auto-form" };
    fetchAgentExtensionsMock.mockResolvedValue([
      {
        ...channel, id: "mattermost", displayName: "Mattermost", configured: false, missingConfig: ["token"],
        configJsonSchema: { properties: { token: { type: "string", title: "Bot token", writeOnly: true } } },
      },
      { ...channel, id: "discord", displayName: "Discord", configured: true, missingConfig: [] },
    ]);
    await mountEdit("scribe");

    const link = container.querySelector('a[href="/agents/scribe/extensions/mattermost"]');
    expect(link?.textContent).toContain("Enabled, not connected: missing Bot token");
    expect(container.querySelector('[aria-label="Mattermost configured"]')).toBeNull();
    expect(container.querySelector('[aria-label="Discord configured"]')).not.toBeNull();
  });

  it("routes a needs-configuration bespoke extension to its config surface", async () => {
    setSession("admin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([{
      id: "slack",
      displayName: "Slack",
      description: "Slack config",
      builtIn: false,
      enabled: true,
      configured: false,
      missingConfig: ["servers"],
      configJsonSchema: null,
      requiredSecrets: [],
      advancedConfigFields: [],
      configRoutePath: "/agents/scribe/extensions/slack/configure",
      tier: "bespoke-route",
    }]);
    await mountEdit("scribe");

    expect(container.querySelector<HTMLAnchorElement>(".edit-agent-ext-open")?.getAttribute("href"))
      .toBe("/agents/scribe/extensions/slack/configure");
  });

  it("does not render team controls for a non-admin", async () => {
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([]);
    await mountEdit("scribe");

    expect(container.querySelector(".edit-agent-team")).toBeNull();
  });

  it("shows one card per existing MCP server beside regular extensions, with an icon fallback", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([
      { id: "mcp", displayName: "MCP", description: "Old hub" },
      { id: "notion", displayName: "Notion", description: "Notes", enabled: false, tier: "auto-form", requiredSecrets: [] },
    ]);
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [
      { name: "docs", type: "http", url: "https://docs.test/mcp", auth: "oauth", state: "disconnected", personalState: "disconnected", teamState: "disconnected", readOnly: true },
      { name: "local", type: "stdio", auth: "stdio", state: "connected", readOnly: true },
    ] });
    await mountEdit("scribe");

    expect(Array.from(container.querySelectorAll(".edit-agent-ext-name")).map((node) => node.textContent)).toEqual(["Docs", "Local", "Notion"]);
    expect(container.querySelector('[aria-label="Set up docs"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="local connected"]')).not.toBeNull();
    expect(getByRole(container, "link", { name: /Docs https:/ })?.getAttribute("href")).toBe("/agents/scribe/mcp-servers/docs");
    expect(getByRole(container, "link", { name: "Set up docs" })?.getAttribute("href")).toBe("/agents/scribe/mcp-servers/docs");
    expect(container.querySelectorAll(`${mcpCardSelector} button`).length).toBe(0);
    expect(container.querySelector(`${mcpCardSelector} .edit-agent-ext-icon svg`)).not.toBeNull();
    expect(container.querySelector(`${mcpCardSelector} .edit-agent-ext-icon img`)).toBeNull();
  });

  it("shows a loading state until both extensions and MCP servers load, then the ordered list", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([
      { id: "notion", displayName: "Notion", description: "Notes", enabled: false, tier: "auto-form", requiredSecrets: [] },
    ]);
    let resolveMcp: (value: unknown) => void = () => {};
    fetchMcpServersMock.mockReturnValue(new Promise((resolve) => { resolveMcp = resolve; }));
    fetchTopExtensionsMock.mockResolvedValue({ extensions: [], mcp: ["https://docs.test/mcp"], system: { extensions: [], mcp: [] } });
    useParamsMock.mockReturnValue({ agentId: "scribe" });
    dispose = render(() => <Suspense fallback={<p class="suspended">Loading</p>}><EditAgent /></Suspense>, container);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector(".suspended")).toBeNull();
    expect(container.textContent).toContain("Loading agent extensions");
    expect(container.querySelector(".edit-agent-ext-name")).toBeNull();

    resolveMcp({ canConfigureTeam: true, servers: [{ name: "docs", type: "http", url: "https://docs.test/mcp", auth: "oauth", state: "connected", readOnly: false }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.textContent).not.toContain("Loading agent extensions");
    expect(Array.from(container.querySelectorAll(".edit-agent-ext-name")).map((node) => node.textContent)).toEqual(["Docs", "Notion"]);
  });

  it("shows extensions without MCP cards when the MCP fetch fails", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([
      { id: "notion", displayName: "Notion", description: "Notes", enabled: false, tier: "auto-form", requiredSecrets: [] },
    ]);
    fetchMcpServersMock.mockRejectedValue(new Error("boom"));
    await mountEdit("scribe");
    expect(container.textContent).not.toContain("Loading agent extensions");
    expect(Array.from(container.querySelectorAll(".edit-agent-ext-name")).map((node) => node.textContent)).toEqual(["Notion"]);
    expect(container.textContent).toContain("Failed to load MCP servers.");
  });

  it("refreshes MCP servers on focus without suspending the page", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([]);
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [
      { name: "docs", type: "http", url: "https://docs.test/mcp", auth: "none", state: "connected", readOnly: true },
    ] });
    useParamsMock.mockReturnValue({ agentId: "scribe" });
    dispose = render(() => <Suspense fallback={<p class="suspended">Loading</p>}><EditAgent /></Suspense>, container);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const card = container.querySelector(mcpCardSelector);
    expect(card).not.toBeNull();

    fetchMcpServersMock.mockReturnValue(new Promise(() => {}));
    window.dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector(".suspended")).toBeNull();
    expect(container.querySelector(mcpCardSelector)).toBe(card);
  });

  it("keeps regular extensions visible when MCP loading fails and can retry", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([
      { id: "notion", displayName: "Notion", description: "Notes", enabled: false, tier: "auto-form", requiredSecrets: [] },
    ]);
    fetchMcpServersMock.mockRejectedValueOnce(new Error("gateway unavailable"));
    await mountEdit("scribe");

    expect(container.querySelector(".edit-agent-ext-name")?.textContent).toBe("Notion");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Failed to load MCP servers");
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [
      { name: "docs", type: "http", auth: "none", state: "connected", readOnly: false },
    ] });
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Retry")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(Array.from(container.querySelectorAll(".edit-agent-ext-name")).map((node) => node.textContent)).toEqual(["Docs", "Notion"]);
  });

  it("falls back to the MCP icon when a server icon fails to load", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [
      { name: "docs", type: "http", iconUrl: "https://docs.test/favicon.ico", auth: "none", state: "connected", readOnly: true },
    ] });
    await mountEdit("scribe");
    const icon = container.querySelector<HTMLImageElement>(`${mcpCardSelector} .edit-agent-ext-icon img`)!;
    expect(icon).not.toBeNull();
    icon.dispatchEvent(new Event("error"));
    expect(container.querySelector(`${mcpCardSelector} .edit-agent-ext-icon img`)).toBeNull();
    expect(container.querySelector(`${mcpCardSelector} .edit-agent-ext-icon svg`)).not.toBeNull();
  });

  it("redirects after the add request completes and keeps a canceled server disconnected", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    const pending = Promise.withResolvers<{ server: unknown; authorizationUrl: string }>();
    addMcpServerMock.mockReturnValue(pending.promise);
    const popup = { closed: false, location: { replace: vi.fn() }, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [] });
    await mountEdit("scribe");

    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Add custom extension")!.click();
    const input = container.querySelector<HTMLInputElement>('.mcp-ext-dialog input[type="url"]')!;
    input.value = "https://docs.test/mcp";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    container.querySelector<HTMLFormElement>(".mcp-ext-dialog form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(open).not.toHaveBeenCalled();
    expect(addMcpServerMock).toHaveBeenCalledWith("scribe", "https://docs.test/mcp", "personal", "/agents/scribe/edit");

    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [
      { name: "docs", type: "http", url: "https://docs.test/mcp", auth: "oauth", state: "disconnected", personalState: "disconnected", readOnly: false },
    ] });
    pending.resolve({ server: { name: "docs" }, authorizationUrl: "https://provider.test/authorize" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(assign).toHaveBeenCalledWith("https://provider.test/authorize");
    window.dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector('[aria-label="Set up docs"]')).not.toBeNull();
  });

  describe("non-DCR server: OAuth app step", () => {
    const SLACK = "https://slack.test/mcp";
    const REDIRECT = "https://gw.test/api/mcp/oauth/callback";
    const clientRequired = () => new OAuthClientRequiredError("no DCR", "slack", REDIRECT, "Slack");
    const tick = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); };
    const field = (label: string) => Array.from(container.querySelectorAll<HTMLLabelElement>(".mcp-ext-dialog label")).find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
    const type = (input: HTMLInputElement, value: string) => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };
    const buttonNamed = (text: string) => Array.from(container.querySelectorAll<HTMLButtonElement>(".mcp-ext-dialog button")).find((b) => b.textContent?.trim() === text)!;
    const submit = () => container.querySelector<HTMLFormElement>(".mcp-ext-dialog form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const status = (state: string, failed: unknown[] = []) => ({ servers: [{ name: "slack", url: SLACK, auth: "oauth", state }], failedAttempts: failed });

    async function openOAuthStep() {
      setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
      setSession("user");
      fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
      fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [] });
      await mountEdit("scribe");
      vi.useFakeTimers();
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Add custom extension")!.click();
      type(container.querySelector<HTMLInputElement>('.mcp-ext-dialog input[type="url"]')!, SLACK);
      addMcpServerMock.mockRejectedValueOnce(clientRequired());
      submit();
      await tick();
    }

    it("widens the dialog with the redirect URL instead of the red error", async () => {
      await openOAuthStep();
      expect(container.querySelector(".mcp-ext-dialog-wide")).not.toBeNull();
      expect(container.textContent).toContain("Slack needs its own OAuth app.");
      expect(container.textContent).toContain(REDIRECT);
      expect(container.querySelector(".mcp-ext-error")).toBeNull();
      expect(buttonNamed("Save and connect").disabled).toBe(true);
      type(field("Client ID"), "cid-1");
      expect(buttonNamed("Save and connect").disabled).toBe(false);
    });

    it("keeps the narrow dialog and the red text for any other failure", async () => {
      setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
      setSession("user");
      fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
      await mountEdit("scribe");
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Add custom extension")!.click();
      type(container.querySelector<HTMLInputElement>('.mcp-ext-dialog input[type="url"]')!, SLACK);
      addMcpServerMock.mockRejectedValueOnce(new Error("Server unreachable"));
      submit();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(container.querySelector(".mcp-ext-dialog-wide")).toBeNull();
      expect(container.querySelector(".mcp-ext-error")?.textContent).toBe("Server unreachable");
    });

    it("signs in through the popup with the typed app and closes on a connected server of the same URL", async () => {
      await openOAuthStep();
      const popup = { closed: false, location: { href: "" }, close: vi.fn() };
      vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
      type(field("Client ID"), "cid-1");
      type(field("Client secret"), "shh-1");
      fetchMcpOAuthStatusMock.mockResolvedValue(status("disconnected"));
      addMcpServerMock.mockResolvedValueOnce({ server: { name: "slack" }, authorizationUrl: "https://provider.test/authorize" });
      submit();
      await tick();
      expect(addMcpServerMock).toHaveBeenLastCalledWith("scribe", SLACK, "personal", undefined, undefined, { clientId: "cid-1", clientSecret: "shh-1" });
      expect(popup.location.href).toBe("https://provider.test/authorize");
      expect(buttonNamed("Waiting for sign-in…").disabled).toBe(true);
      expect(field("Client ID").disabled).toBe(true);
      expect(container.textContent).toContain("Finish the sign-in in the new window.");
      // A different server that took the name does not count.
      fetchMcpOAuthStatusMock.mockResolvedValue({ servers: [{ name: "slack", url: "https://other.test/mcp", auth: "oauth", state: "connected" }], failedAttempts: [] });
      await tick(2_000);
      expect(container.querySelector(".mcp-ext-dialog")).not.toBeNull();
      fetchMcpOAuthStatusMock.mockResolvedValue(status("connected"));
      await tick(2_000);
      expect(container.querySelector(".mcp-ext-dialog")).toBeNull();
      expect(container.textContent).toContain("Added Slack.");
    });

    it.each([
      ["client", "doesn't recognise this client ID or secret"],
      ["redirect", "refused this redirect URL"],
    ])("shows a %s failure at its field, keeps the typed values and moves focus", async (kind, text) => {
      await openOAuthStep();
      vi.spyOn(window, "open").mockReturnValue({ closed: false, location: { href: "" }, close: vi.fn() } as unknown as Window);
      type(field("Client ID"), "cid-1");
      type(field("Client secret"), "shh-1");
      fetchMcpOAuthStatusMock.mockResolvedValue(status("disconnected", [{ url: SLACK, kind, at: 1 }]));
      addMcpServerMock.mockResolvedValueOnce({ server: { name: "slack" }, authorizationUrl: "https://provider.test/authorize" });
      submit();
      await tick();
      // The failure before the attempt does not count; a new one does, even next to a connected status.
      await tick(2_000);
      expect(container.querySelector(".mcp-ext-dialog")).not.toBeNull();
      fetchMcpOAuthStatusMock.mockResolvedValue(status("connected", [{ url: SLACK, kind, at: 2 }]));
      await tick(2_000);
      expect(container.querySelector(".mcp-ext-dialog")).not.toBeNull();
      expect(container.querySelector(".mcp-ext-dialog [role=alert]")?.textContent).toContain(text);
      expect(container.textContent).not.toContain("Added Slack.");
      expect(field("Client ID").value).toBe("cid-1");
      expect(field("Client secret").value).toBe("shh-1");
      await tick();
      expect(document.activeElement).toBe(kind === "client" ? field("Client ID") : buttonNamed("Copy"));
    });

    it("goes back to the URL step on Change and clears the typed app for a different URL", async () => {
      await openOAuthStep();
      type(field("Client ID"), "cid-1");
      buttonNamed("Change").click();
      expect(container.querySelector('.mcp-ext-dialog input[type="url"]')).not.toBeNull();
      expect(container.querySelector(".mcp-ext-dialog-wide")).toBeNull();
      addMcpServerMock.mockRejectedValueOnce(new OAuthClientRequiredError("no DCR", "hub", REDIRECT, "Hub"));
      type(container.querySelector<HTMLInputElement>('.mcp-ext-dialog input[type="url"]')!, "https://hub.test/mcp");
      submit();
      await tick();
      expect(field("Client ID").value).toBe("");
    });
  });

  describe("without the mcp extension", () => {
    it("reads no MCP servers and shows no MCP error or Add custom extension", async () => {
      setCapabilitiesForTests({ multiUser: false, extensions: {} });
      setSession("user");
      fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
      fetchAgentExtensionsMock.mockResolvedValue([
        { id: "notion", displayName: "Notion", description: "Notes", enabled: false, tier: "auto-form", requiredSecrets: [] },
      ]);
      fetchMcpServersMock.mockRejectedValue(new Error("not found"));
      await mountEdit("scribe");
      expect(fetchMcpServersMock).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Notion");
      expect(container.textContent).not.toContain("Failed to load MCP servers");
      expect(Array.from(container.querySelectorAll("button")).some((button) => button.textContent === "Add custom extension")).toBe(false);
    });
  });

  it("offers no Just me choice when adding a custom extension on a single-user gateway", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [] });
    await mountEdit("scribe");
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Add custom extension")!.click();
    expect(container.textContent).not.toContain("Just me");
  });

  describe("adding a custom extension", () => {
    async function submitAdd(url: string, scope?: "team", arrange?: () => void) {
      setCapabilitiesForTests({ multiUser: true, extensions: { mcp: true } });
      setSession("user");
      fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
      addMcpServerMock.mockResolvedValue({ server: { name: "docs" } });
      arrange?.();
      await mountEdit("scribe");
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Add custom extension")!.click();
      if (scope) {
        container.querySelectorAll<HTMLInputElement>('.mcp-ext-dialog input[name="mcp-scope"]')[1].click();
      }
      const input = container.querySelector<HTMLInputElement>('.mcp-ext-dialog input[type="url"]')!;
      input.value = url;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      container.querySelector<HTMLFormElement>(".mcp-ext-dialog form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    it("adds without a popup when no personal connection exists", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue({ close: vi.fn() } as unknown as Window);
      await submitAdd("https://docs.test/mcp");
      expect(open).not.toHaveBeenCalled();
    });

    it("shows a success toast naming the added server", async () => {
      vi.spyOn(window, "open").mockReturnValue({ close: vi.fn() } as unknown as Window);
      await submitAdd("https://docs.test/mcp");
      expect(container.querySelector('[data-testid="toast-success"]')?.textContent).toContain("Added Docs.");
    });

    it("shows no success toast when the add fails", async () => {
      vi.spyOn(window, "open").mockReturnValue({ close: vi.fn() } as unknown as Window);
      await submitAdd("https://docs.test/mcp", undefined, () => addMcpServerMock.mockRejectedValue(new Error("nope")));
      expect(container.querySelector('[data-testid="toast-success"]')).toBeNull();
      expect(container.querySelector(".mcp-ext-error")?.textContent).toContain("nope");
    });

    it("warns instead of adding a server whose URL is already configured", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue({ close: vi.fn() } as unknown as Window);
      await submitAdd("https://docs.test/mcp/", undefined, () => fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [
        { name: "docs", type: "http", url: "https://docs.test/mcp", auth: "none", state: "connected", readOnly: false },
      ] }));
      expect(addMcpServerMock).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="toast-warning"]')?.textContent).toContain("This MCP server has already been added.");
    });

    it("adds without a popup for team scope", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue({ close: vi.fn() } as unknown as Window);
      await submitAdd("https://docs.test/mcp", "team");
      expect(addMcpServerMock).toHaveBeenCalledWith("scribe", "https://docs.test/mcp", "team", "/agents/scribe/edit");
      expect(open).not.toHaveBeenCalled();
    });
  });

  it("marks an OAuth MCP server set up when only the team connection exists", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [
      { name: "docs", type: "http", auth: "oauth", state: "disconnected", personalState: "disconnected", teamState: "connected", readOnly: false },
    ] });
    await mountEdit("scribe");
    expect(container.querySelector('[aria-label="docs connected"]')).not.toBeNull();
  });

  it("uses the route agent for MCP status and add", async () => {
    setSession("superadmin");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [] });
    addMcpServerMock.mockResolvedValue({ server: { name: "docs" } });
    const popup = { close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    await mountEdit("scribe");
    expect(fetchMcpServersMock).toHaveBeenCalledWith("scribe", undefined, undefined);

    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Add custom extension")!.click();
    const input = container.querySelector<HTMLInputElement>('.mcp-ext-dialog input[type="url"]')!;
    input.value = "https://docs.test/mcp";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    container.querySelector<HTMLFormElement>(".mcp-ext-dialog form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(addMcpServerMock).toHaveBeenCalledWith("scribe", "https://docs.test/mcp", "personal", "/agents/scribe/edit");
  });

  it("links a member to the extension settings for the route agent", async () => {
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockResolvedValue([{
      id: "notion", displayName: "Notion", description: "Notes", enabled: false, tier: "auto-form", requiredSecrets: [],
    }]);
    await mountEdit("scribe");
    expect(fetchAgentExtensionsMock).toHaveBeenCalledWith("scribe", undefined);
    expect(container.querySelector<HTMLAnchorElement>(".edit-agent-ext-open")?.getAttribute("href")).toBe("/agents/scribe/extensions/notion");
  });

  it("keeps MCP cards and Add visible when the extension catalog fails", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchAgentExtensionsMock.mockRejectedValue(new Error("forbidden"));
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [
      { name: "docs", type: "http", auth: "none", state: "connected", readOnly: true },
    ] });
    await mountEdit("scribe");
    expect(container.querySelector(".edit-agent-ext-name")?.textContent).toBe("Docs");
    expect(container.textContent).toContain("Failed to load extensions");
    expect(container.querySelector<HTMLButtonElement>("button.mcp-ext-add-button")?.disabled).toBe(false);
  });

  it("puts Browse the catalog left of Add custom extension in the Extensions heading on a single-user gateway", async () => {
    setCapabilitiesForTests({ multiUser: false, extensions: { mcp: true } });
    setSession("user");
    fetchAgentsMock.mockResolvedValue([agent({ id: "scribe" })]);
    fetchMcpServersMock.mockResolvedValue({ canConfigureTeam: true, servers: [] });
    await mountEdit("scribe");
    const actions = Array.from(container.querySelectorAll<HTMLElement>(".edit-agent-ext-head .edit-agent-ext-action"));
    expect(actions.map((action) => [action.tagName, action.textContent?.trim()])).toEqual([
      ["A", "Browse the catalog"],
      ["BUTTON", "Add custom extension"],
    ]);
    expect(actions[0]!.getAttribute("href")).toBe("/settings/extensions");
    expect(actions.every((action) => action.querySelector("svg[aria-hidden='true']"))).toBe(true);
  });


});
