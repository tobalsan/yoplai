// @vitest-environment jsdom
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { batch, createSignal, type Accessor, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import type { Requester } from "../../lib/requester";
import { createAgentJobs } from "./agent-jobs";
import { JobsPanel } from "./JobsPanel";

vi.mock("@solidjs/router", () => ({
  A: (props: { href: string; "aria-label"?: string; children?: JSX.Element }) => <a {...props} />,
  useNavigate: () => vi.fn(),
}));

const job = { id: "bank", name: "Bank sync", schedule: { cron: "0 7 * * 1,4" }, payload: {} };
const local: Requester = {
  gateway: undefined, ready: true, unknown: false, multiUser: false, localClis: false,
  enableCronMonitoring: false, isExtensionEnabled: () => true, retry: () => {},
  isStaff: false, isSuperadmin: false,
};

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mount(requester: Accessor<Requester> = () => local, agent: Accessor<string> = () => "ledger") {
  const root = document.createElement("div");
  document.body.appendChild(root);
  dispose = render(() => {
    const state = createAgentJobs(agent, () => requester().gateway, requester, () => true);
    return <JobsPanel agentName="Ledger" state={state} />;
  }, root);
  return within(root);
}

it("pauses and resumes a job by PATCH with monitoring off", async () => {
  let enabled = true;
  const patches: unknown[] = [];
  const fetchFixture = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/schedules/ledger/bank" && init?.method === "PATCH") {
      const patch = JSON.parse(String(init.body));
      patches.push(patch);
      enabled = patch.enabled;
      return Response.json({ ...job, enabled });
    }
    if (path === "/api/schedules?agent=ledger") return Response.json([{ ...job, enabled }]);
    return Response.json([], { status: 404 });
  });
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount();
  const control = await panel.findByRole("switch", { name: "Run Bank sync on schedule", checked: true });
  fireEvent.click(control);
  await panel.findByText("Paused");
  await waitFor(() => expect(control.hasAttribute("disabled")).toBe(false));
  expect(control.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(control);
  await panel.findByRole("switch", { name: "Run Bank sync on schedule", checked: true });
  await waitFor(() => expect(patches).toEqual([{ enabled: false }, { enabled: true }]));
  expect(fetchFixture.mock.calls.some(([path]) => String(path).endsWith("/runs"))).toBe(false);
  expect(panel.queryByText("No runs yet.")).toBeNull();
});

it("keeps a job on cancel and deletes it after confirmation", async () => {
  let exists = true;
  const fetchFixture = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/schedules/ledger/bank" && init?.method === "DELETE") {
      exists = false;
      return Response.json({ ok: true });
    }
    return Response.json(exists ? [job] : []);
  });
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount();
  const more = await panel.findByRole("button", { name: "More for Bank sync" });
  fireEvent.click(more);
  expect(panel.queryByRole("menuitem", { name: "Run history" })).toBeNull();
  expect(panel.queryByRole("menuitemradio", { name: "Runs with Mine" })).toBeNull();
  fireEvent.click(panel.getByRole("menuitem", { name: "Delete" }));
  let dialog = panel.getByRole("alertdialog", { name: "Delete “Bank sync”?" });
  expect(within(dialog).getByText(/This can't be undone/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(more));
  expect(panel.getByText("Bank sync")).toBeTruthy();

  fireEvent.click(more);
  fireEvent.click(panel.getByRole("menuitem", { name: "Delete" }));
  dialog = panel.getByRole("alertdialog", { name: "Delete “Bank sync”?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete job" }));
  await panel.findByText("No scheduled jobs yet. Create one, or ask Ledger in chat.");
  expect(fetchFixture).toHaveBeenCalledWith("/api/schedules/ledger/bank", expect.objectContaining({ method: "DELETE" }));
});

it("switches a multi-user job between Mine and Team", async () => {
  let mode = "team";
  const fetchFixture = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/schedules/ledger/bank" && init?.method === "PATCH") {
      mode = JSON.parse(String(init.body)).credentialMode;
      return Response.json({ ...job, credentialMode: mode });
    }
    return Response.json([{ ...job, credentialMode: mode, createdByUserId: "alice" }]);
  });
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount(() => ({ ...local, multiUser: true, isStaff: true, user: { id: "alice", role: "admin" } }));
  const more = await panel.findByRole("button", { name: "More for Bank sync" });
  expect(panel.getByText("Created by you")).toBeTruthy();
  fireEvent.click(more);
  expect(panel.getByRole("menuitemradio", { name: "Runs with Team", checked: true })).toBeTruthy();
  fireEvent.click(panel.getByRole("menuitemradio", { name: "Runs with Mine", checked: false }));
  await panel.findByText(/ · Mine$/);
  fireEvent.click(more);
  const team = await waitFor(() => {
    const option = panel.getByRole("menuitemradio", { name: "Runs with Team", checked: false });
    expect(option.getAttribute("aria-disabled")).toBeNull();
    return option;
  });
  fireEvent.click(team);
  await panel.findByText(/ · Team$/);
  expect(fetchFixture).toHaveBeenCalledWith("/api/schedules/ledger/bank", expect.objectContaining({ method: "PATCH", body: '{"credentialMode":"owner"}' }));
  expect(fetchFixture).toHaveBeenCalledWith("/api/schedules/ledger/bank", expect.objectContaining({ method: "PATCH", body: '{"credentialMode":"team"}' }));
});

it("shows only the three newest runs with the ongoing run first and trace links", async () => {
  const startedAt = new Date(2025, 11, 1, 7).toISOString();
  const finishedAt = new Date(2025, 11, 1, 7, 0, 41).toISOString();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === "/api/schedules/ledger/bank/runs") return Response.json({ runs: [
      { id: "interrupted", status: "interrupted", startedAt: "2025-11-25T07:00:00Z", finishedAt: "2025-11-25T07:02:10Z" },
      { id: "failed", status: "error", startedAt, finishedAt, error: "Bank unavailable\nInternal detail" },
      { id: "ongoing", status: "running", startedAt: new Date(Date.now() - 3_000).toISOString() },
      { id: "done", status: "ok", startedAt: "2025-11-27T07:00:00Z", finishedAt: "2025-11-27T07:02:10Z" },
    ] });
    return Response.json([job]);
  }));
  const panel = mount(() => ({ ...local, enableCronMonitoring: true }));
  const failure = await panel.findByRole("link", { name: /^Failed run of Bank sync, Mon 1 Dec, / });
  expect(within(failure).getByText("Bank unavailable").title).toBe("Bank unavailable\nInternal detail");
  expect(within(failure).getByText("41s")).toBeTruthy();
  const links = panel.getAllByRole("link");
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "/agents/ledger/schedules/bank/runs/ongoing",
    "/agents/ledger/schedules/bank/runs/failed",
    "/agents/ledger/schedules/bank/runs/done",
  ]);
  expect(within(links[0]).getByText("Running")).toBeTruthy();
  expect(within(links[2]).getByText("2m 10s")).toBeTruthy();
  expect(panel.queryByText("Interrupted")).toBeNull();
});

it("reads the final reply from the trace of a pinned legacy run named like a Durable run", async () => {
  const startedAt = "2025-12-01T07:00:00Z";
  const finishedAt = "2025-12-01T07:00:41Z";
  const run = { id: "pinned", status: "ok", runKind: "woke_agent", sessionId: "job:example", pinnedSession: true, startedAt, finishedAt };
  const fetchFixture = vi.fn(async (input: RequestInfo | URL) => {
    switch (String(input)) {
      case "/api/schedules/ledger/bank/runs/pinned/trace": return Response.json({ run, messages: [
        { role: "assistant", content: [{ type: "text", text: "Earlier reply." }] },
        { role: "assistant", content: [
          { type: "text", text: "I’ll check the sample accounts." },
          { type: "text", text: "\n7 of 8 accounts synced\nRemaining: Savings" },
        ] },
      ] });
      case "/api/schedules/ledger/bank/runs": return Response.json({ runs: [run] });
      case "/api/schedules?agent=ledger": return Response.json([job]);
      default: return Response.json({}, { status: 404 });
    }
  });
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount(() => ({ ...local, enableCronMonitoring: true }));
  const result = await panel.findByText("7 of 8 accounts synced");
  expect(result.title).toBe("7 of 8 accounts synced");
  expect(panel.queryByText("Remaining: Savings")).toBeNull();
  expect(fetchFixture.mock.calls.some(([path]) => String(path).includes("/feed?"))).toBe(false);
});

it.each(["admin", "user", "user,admin"] as const)("routes Durable outcomes by execution-time ownership for a %s", async (role) => {
  const startedAt = "2025-12-01T07:00:00Z";
  const finishedAt = "2025-12-01T07:00:41Z";
  const shared = { status: "ok", runKind: "woke_agent", startedAt, finishedAt };
  const fetchFixture = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/schedules/ledger/bank/runs") return Response.json({ runs: [
      { ...shared, id: "mine", sessionId: "job:bank:one", storageOwnerId: "alice" },
      { ...shared, id: "foreign", sessionId: "job:bank:two", storageOwnerId: "bob" },
    ] });
    if (url.pathname === "/api/schedules/ledger/report/runs") return Response.json({ runs: [
      { ...shared, id: "team", sessionId: "job:report:one", storageOwnerId: null },
    ] });
    if (url.pathname === "/api/agents/ledger/feed" && url.searchParams.get("run") === "job:bank:one") {
      return Response.json({ items: [{ role: "assistant", text: "Narration", reply: "Mine reply\nSecond line" }] });
    }
    if (url.pathname === "/api/agents/ledger/team-runs/feed" && url.searchParams.get("run") === "job:report:one") {
      return Response.json({ items: [{ role: "assistant", text: "Team reply" }] });
    }
    if (url.pathname === "/api/schedules") return Response.json([
      { ...job, credentialMode: "team" },
      { ...job, id: "report", name: "Monthly report", credentialMode: "owner", ownerUserId: "alice" },
    ]);
    return Response.json({}, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount(() => ({ ...local, enableCronMonitoring: true, multiUser: true, isStaff: role === "admin", user: { id: "alice", role } }));
  await panel.findByText("Mine reply");
  if (role === "admin") await panel.findByText("Team reply");
  else expect(panel.queryByText("Team reply")).toBeNull();
  expect(panel.queryByText("Narration")).toBeNull();
  expect(panel.getAllByText("Done")).toHaveLength(3);
  const outcomes = fetchFixture.mock.calls.map(([url]) => new URL(String(url), "http://localhost")).filter((url) => url.searchParams.has("run"));
  expect(outcomes.map((url) => [url.pathname, url.searchParams.get("run")]).sort()).toEqual(role === "admin"
    ? [["/api/agents/ledger/feed", "job:bank:one"], ["/api/agents/ledger/team-runs/feed", "job:report:one"]]
    : [["/api/agents/ledger/feed", "job:bank:one"]]);
});

it("shows permission refusals and keeps the job when actions fail", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/schedules/ledger/bank" && (init?.method === "PATCH" || init?.method === "DELETE")) {
      return Response.json({ error: "team_requires_admin" }, { status: 403 });
    }
    return Response.json([{ ...job, credentialMode: "team" }]);
  }));
  const panel = mount(() => ({ ...local, multiUser: true, user: { id: "alice", role: "admin" } }));
  const control = await panel.findByRole("switch", { name: "Run Bank sync on schedule" });
  fireEvent.click(control);
  await panel.findByText("Only admins can pause or resume Team jobs.");
  await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(panel.getByRole("button", { name: "More for Bank sync" }));
  fireEvent.click(panel.getByRole("menuitem", { name: "Delete" }));
  const dialog = within(panel.getByRole("alertdialog", { name: "Delete “Bank sync”?" }));
  expect(dialog.getByText(/It's a Team job, so this removes it for everyone/)).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Delete job" }));
  await dialog.findByText("Only admins can delete Team jobs.");
  expect(panel.getByText("Bank sync")).toBeTruthy();
});

it("shows the saved private-items preference and pauses a foreign job's controls", async () => {
  localStorage.setItem("mage:show-private-items", "true");
  try {
    const fetchFixture = vi.fn(async () => Response.json([{
      ...job, credentialMode: "owner", ownerUserId: "bob", ownerDisplayName: "Bob", enabled: false,
      pausedReason: { kind: "credentials", integration: "Drive" },
    }]));
    vi.stubGlobal("fetch", fetchFixture);
    const panel = mount(() => ({ ...local, multiUser: true, isSuperadmin: true, user: { id: "alice", role: "superadmin" } }));
    const control = await panel.findByRole("switch", { name: "Run Bank sync on schedule", checked: false });
    expect(control.hasAttribute("disabled")).toBe(true);
    expect(control.title).toBe("Only the owner can change this job");
    expect(panel.getByText("Owned by Bob")).toBeTruthy();
    expect(panel.getByText("Paused: reconnect Drive")).toBeTruthy();
    fireEvent.click(panel.getByRole("button", { name: "More for Bank sync" }));
    const restricted = [...panel.getAllByRole("menuitemradio"), panel.getByRole("menuitem", { name: "Delete" })];
    for (const item of restricted) {
      expect(item.getAttribute("aria-disabled")).toBe("true");
      expect(item.title).toBe("Only the owner can change this job");
      fireEvent.click(item);
    }
    expect(fetchFixture).toHaveBeenCalledTimes(1);
  } finally {
    localStorage.removeItem("mage:show-private-items");
  }
});

it("drops a pending reply when the chat switches to a different gateway and agent", async () => {
  const trace = Promise.withResolvers<Response>();
  const startedAt = "2025-12-01T07:00:00Z";
  const finishedAt = "2025-12-01T07:00:41Z";
  const run = { id: "same", status: "ok", runKind: "woke_agent", sessionId: "legacy", startedAt, finishedAt };
  const fetchFixture = vi.fn(async (input: RequestInfo | URL) => {
    switch (String(input)) {
      case "/api/schedules/ledger/bank/runs/same/trace": return trace.promise;
      case "/api/relay/gateways/desk/api/schedules/other/bank/runs/same/trace": return Response.json({}, { status: 404 });
      case "/api/schedules/ledger/bank/runs":
      case "/api/relay/gateways/desk/api/schedules/other/bank/runs": return Response.json({ runs: [run] });
      case "/api/relay/gateways/desk/api/schedules?agent=other": return Response.json([{ ...job, name: "Desk sync" }]);
      default: return Response.json([job]);
    }
  });
  vi.stubGlobal("fetch", fetchFixture);
  const [agent, setAgent] = createSignal("ledger");
  const [gateway, setGateway] = createSignal<string>();
  const panel = mount(() => ({ ...local, gateway: gateway(), enableCronMonitoring: true }), agent);
  await waitFor(() => expect(fetchFixture).toHaveBeenCalledWith("/api/schedules/ledger/bank/runs/same/trace", expect.anything()));
  batch(() => { setAgent("other"); setGateway("desk"); });
  await panel.findByRole("link", { name: /^Done run of Desk sync/ });
  trace.resolve(Response.json({ run, messages: [{ role: "assistant", content: [{ type: "text", text: "Old private reply" }] }] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(panel.queryByText("Old private reply")).toBeNull();
  expect(panel.queryByText("Bank sync")).toBeNull();
  expect(fetchFixture).toHaveBeenCalledWith("/api/relay/gateways/desk/api/schedules/other/bank/runs/same/trace", expect.anything());
});

it.each([403, 404])("keeps Done and avoids rereading an unavailable reply (%s)", async (status) => {
  const startedAt = "2025-12-01T07:00:00Z";
  const finishedAt = "2025-12-01T07:00:41Z";
  const shared = { status: "ok", sessionId: "legacy", startedAt, finishedAt };
  const fetchFixture = vi.fn(async (input: RequestInfo | URL) => {
    switch (String(input)) {
      case "/api/schedules/ledger/bank/runs": return Response.json({ runs: [
        { ...shared, id: "agent", runKind: "woke_agent" },
        { ...shared, id: "quiet", runKind: "silent_tick" },
        { ...shared, id: "script", runKind: "script_only" },
      ] });
      case "/api/schedules?agent=ledger": return Response.json([{ ...job, state: { lastRunAtMs: Date.now() } }]);
      default: return Response.json({}, { status });
    }
  });
  vi.stubGlobal("fetch", fetchFixture);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  try {
    const panel = mount(() => ({ ...local, enableCronMonitoring: true }));
    await panel.findAllByText("Done");
    await vi.advanceTimersByTimeAsync(4_000);
    const requests = fetchFixture.mock.calls.map(([url]) => url);
    expect(requests.filter((url) => url === "/api/schedules/ledger/bank/runs").length).toBeGreaterThan(1);
    expect(requests.filter((url) => String(url).endsWith("/trace"))).toEqual(["/api/schedules/ledger/bank/runs/agent/trace"]);
    expect(panel.getAllByText("Done")).toHaveLength(3);
    expect(panel.queryByRole("alert")).toBeNull();
  } finally {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
  }
});

it("recovers from a failed list request using Try again", async () => {
  const first = Promise.withResolvers<Response>();
  const fetchFixture = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(Response.json([job]));
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount();
  expect(panel.getByRole("status").textContent).toBe("Loading scheduled jobs…");
  first.resolve(Response.json({}, { status: 503 }));
  const retry = await panel.findByRole("button", { name: "Try again" });
  expect(panel.getByRole("alert").textContent).toContain("Failed to fetch scheduled jobs");
  fireEvent.click(retry);
  await panel.findByText("Bank sync");
  expect(panel.queryByRole("alert")).toBeNull();
});

it("removes private jobs immediately when the same chat changes to a member", async () => {
  localStorage.setItem("mage:show-private-items", "true");
  const memberJobs = Promise.withResolvers<Response>();
  const fetchFixture = vi.fn()
    .mockResolvedValueOnce(Response.json([{ ...job, credentialMode: "owner", ownerUserId: "bob" }]))
    .mockReturnValueOnce(memberJobs.promise);
  vi.stubGlobal("fetch", fetchFixture);
  const [viewer, setViewer] = createSignal<Requester>({
    ...local, multiUser: true, isSuperadmin: true, isStaff: true, user: { id: "alice", role: "superadmin" },
  });
  const panel = mount(viewer);
  try {
    await panel.findByText("Bank sync");
    expect(panel.queryByRole("button", { name: "Run Bank sync now" })).toBeNull();
    setViewer({ ...local, multiUser: true, user: { id: "member", role: "user" } });
    expect(panel.queryByText("Bank sync")).toBeNull();
    memberJobs.resolve(Response.json([{ ...job, name: "Team rollup", credentialMode: "team" }]));
    await panel.findByText("Team rollup");
    expect(panel.getByRole("button", { name: "Run Team rollup now" })).toBeTruthy();
    expect(fetchFixture).toHaveBeenCalledTimes(2);
  } finally {
    localStorage.removeItem("mage:show-private-items");
  }
});

it("shows Done without substituting earlier narration for an empty final reply", async () => {
  const startedAt = "2025-12-01T07:00:00Z";
  const finishedAt = "2025-12-01T07:00:41Z";
  const shared = { status: "ok", runKind: "woke_agent", startedAt, finishedAt };
  const fetchFixture = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/schedules/ledger/bank/runs") return Response.json({ runs: [
      { ...shared, id: "legacy", sessionId: "session" },
      { ...shared, id: "durable", sessionId: "job:bank:one" },
    ] });
    if (url.endsWith("/trace")) return Response.json({ messages: [
      { role: "assistant", content: [{ type: "text", text: "Legacy narration" }, { type: "text", text: " " }] },
    ] });
    if (url.includes("/feed?")) return Response.json({ items: [
      { role: "assistant", text: "Durable narration" },
      { role: "assistant", text: "Draft", reply: " " },
    ] });
    return Response.json([job]);
  });
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount(() => ({ ...local, enableCronMonitoring: true }));
  await panel.findAllByText("Done");
  expect(fetchFixture).toHaveBeenCalledWith("/api/schedules/ledger/bank/runs/legacy/trace", expect.anything());
  expect(fetchFixture).toHaveBeenCalledWith("/api/agents/ledger/feed?run=job%3Abank%3Aone&limit=50", expect.anything());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(panel.queryByText("Legacy narration")).toBeNull();
  expect(panel.queryByText("Durable narration")).toBeNull();
});

it("starts a paused job once and waits for the refresh before releasing Run now", async () => {
  let listReads = 0;
  let replyToRun!: (response: Response) => void;
  let replyToRefresh!: (response: Response) => void;
  const fetchFixture = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/schedules/ledger/bank/run" && init?.method === "POST") {
      return new Promise<Response>((resolve) => { replyToRun = resolve; });
    }
    if (++listReads === 1) return Promise.resolve(Response.json([{ ...job, enabled: false }]));
    return new Promise<Response>((resolve) => { replyToRefresh = resolve; });
  });
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount();
  const play = await panel.findByRole<HTMLButtonElement>("button", { name: "Run Bank sync now" });
  expect(play.disabled).toBe(false);
  fireEvent.click(play);
  fireEvent.click(play);
  expect(play.disabled).toBe(true);
  expect(play.getAttribute("aria-busy")).toBe("true");
  expect(fetchFixture.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  replyToRun(Response.json({ status: "accepted" }, { status: 202 }));
  await waitFor(() => expect(replyToRefresh).toBeDefined());
  expect(play.disabled).toBe(true);
  replyToRefresh(Response.json([{ ...job, enabled: false, state: { runningForMs: 0 } }]));
  await waitFor(() => expect(play.getAttribute("aria-busy")).toBe("false"));
  expect(play.disabled).toBe(true);
  expect(panel.getByRole("status").textContent).toBe("Started Bank sync.");
});

it("creates a daily job from the empty panel and focuses the new job", async () => {
  const created = { ...job, id: "brief", name: "Morning brief" };
  let saved = false;
  const fetchFixture = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/schedules" && init?.method === "POST") {
      saved = true;
      return Response.json(created, { status: 201 });
    }
    return Response.json(saved ? [created] : []);
  });
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount();
  const newJob = await panel.findByRole("button", { name: "New job" });
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValueOnce({
    ...Intl.DateTimeFormat().resolvedOptions(), timeZone: "Europe/Paris",
  });
  fireEvent.click(newJob);
  vi.restoreAllMocks();
  fireEvent.input(panel.getByLabelText("Name"), { target: { value: "  Morning brief  " } });
  fireEvent.input(panel.getByLabelText("Prompt"), { target: { value: "  Summarize updates  " } });
  expect(panel.queryByRole("button", { name: "Runs with" })).toBeNull();
  fireEvent.click(panel.getByRole("button", { name: "Create job" }));
  const title = await panel.findByText("Morning brief");
  expect(panel.queryByLabelText("Prompt")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(title));
  const request = fetchFixture.mock.calls.find(([, init]) => init?.method === "POST");
  expect(request?.[0]).toBe("/api/schedules");
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({
    agentId: "ledger", name: "Morning brief", payload: { message: "Summarize updates" },
    schedule: { cron: "0 9 * * *", tz: "Europe/Paris" },
  });
});

function choose(panel: ReturnType<typeof within>, field: string, option: string) {
  fireEvent.click(panel.getByRole("button", { name: field }));
  fireEvent.click(panel.getByRole("option", { name: option }));
}

it.each([
  { repeat: "Every weekday", cron: "30 7 * * 1-5" },
  { repeat: "Every week", option: ["Day", "Monday"], cron: "30 7 * * 1", preview: /^Monday at .*\(.+\)$/ },
  { repeat: "Every month", option: ["Day of month", "19"], cron: "30 7 19 * *" },
  { repeat: "Custom", cron: "H 23 * * 1-5", preview: /^No preview for this schedule/ },
])("sends the selected $repeat schedule and keeps the inputs on rejection", async ({ repeat, option, cron, preview }) => {
  const fetchFixture = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "POST"
    ? Response.json({ error: "Internal parser detail" }, { status: 404 }) : Response.json([]));
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount();
  fireEvent.click(await panel.findByRole("button", { name: "New job" }));
  fireEvent.input(panel.getByLabelText("Name"), { target: { value: "Sample brief" } });
  fireEvent.input(panel.getByLabelText("Prompt"), { target: { value: "Summarize updates" } });
  choose(panel, "Repeat", repeat);
  if (option) choose(panel, option[0]!, option[1]!);
  if (repeat === "Custom") fireEvent.input(panel.getByLabelText("Cron"), { target: { value: "H 23 * * 1-5" } });
  else fireEvent.input(panel.getByLabelText("Time"), { target: { value: "07:30" } });
  if (preview) expect(panel.getByText(preview)).toBeTruthy();
  fireEvent.click(panel.getByRole("button", { name: "Create job" }));
  expect((await panel.findByRole("alert")).textContent).toBe("Could not create the job. Check its schedule.");
  expect(panel.getByLabelText<HTMLInputElement>("Name").value).toBe("Sample brief");
  expect(panel.getByLabelText<HTMLTextAreaElement>("Prompt").value).toBe("Summarize updates");
  const post = fetchFixture.mock.calls.find(([, init]) => init?.method === "POST");
  expect(JSON.parse(String(post?.[1]?.body)).schedule).toEqual({ cron, tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
  expect(fetchFixture.mock.calls.filter(([url]) => url === "/api/schedules?agent=ledger").length).toBeGreaterThan(1);
});

it("blocks a past one-off and sends a future one-off as a local time converted to ISO", async () => {
  const fetchFixture = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "POST"
    ? Response.json({ ...job, name: "One-off" }, { status: 201 }) : Response.json([]));
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount();
  fireEvent.click(await panel.findByRole("button", { name: "New job" }));
  fireEvent.input(panel.getByLabelText("Name"), { target: { value: "One-off" } });
  fireEvent.input(panel.getByLabelText("Prompt"), { target: { value: "Leave a reminder" } });
  choose(panel, "Repeat", "Once");
  const date = panel.getByLabelText("Date");
  fireEvent.input(date, { target: { value: "2001-02-03" } });
  const create = panel.getByRole<HTMLButtonElement>("button", { name: "Create job" });
  expect(create.disabled).toBe(true);
  expect(panel.getByText("Pick a time in the future.")).toBeTruthy();
  fireEvent.input(date, { target: { value: "2099-12-03" } });
  fireEvent.input(panel.getByLabelText("Time"), { target: { value: "07:10" } });
  expect(create.disabled).toBe(false);
  fireEvent.click(create);
  await waitFor(() => expect(panel.queryByLabelText("Prompt")).toBeNull());
  const post = fetchFixture.mock.calls.find(([, init]) => init?.method === "POST");
  expect(JSON.parse(String(post?.[1]?.body)).schedule).toEqual({ runAt: new Date(2099, 11, 3, 7, 10).toISOString() });
});

it.each([
  { id: "alice", change: false, credentialMode: "owner" },
  { id: "alice", change: true, credentialMode: "team" },
  { id: undefined, change: false, credentialMode: "team" },
])("sends $credentialMode for linked gateway requester $id (changes selection=$change)", async ({ id, change, credentialMode }) => {
  const fetchFixture = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "POST"
    ? Response.json(job, { status: 201 }) : Response.json([]));
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount(() => ({ ...local, gateway: "remote", multiUser: true, user: id ? { id } : undefined }));
  fireEvent.click(await panel.findByRole("button", { name: "New job" }));
  const runsWith = panel.getByRole("button", { name: "Runs with" });
  expect(runsWith.textContent).toContain(id ? "Mine" : "Team");
  if (change) choose(panel, "Runs with", "Team");
  if (!id) {
    fireEvent.click(runsWith);
    expect(panel.getByRole<HTMLButtonElement>("option", { name: "Mine" }).disabled).toBe(true);
    fireEvent.click(panel.getByRole("option", { name: "Team" }));
  }
  fireEvent.input(panel.getByLabelText("Name"), { target: { value: "Sample job" } });
  fireEvent.input(panel.getByLabelText("Prompt"), { target: { value: "Summarize updates" } });
  fireEvent.click(panel.getByRole("button", { name: "Create job" }));
  await waitFor(() => expect(panel.queryByLabelText("Prompt")).toBeNull());
  const post = fetchFixture.mock.calls.find(([, init]) => init?.method === "POST");
  expect(post?.[0]).toBe("/api/relay/gateways/remote/api/schedules");
  expect(JSON.parse(String(post?.[1]?.body)).credentialMode).toBe(credentialMode);
});

it.each([
  { status: 409, message: "Bank sync is already running." },
  { status: 403, message: "Could not start this job. It belongs to another user or no longer exists." },
])("refreshes the jobs and reports a $status from Run now", async ({ status, message }) => {
  let sent = false;
  const fetchFixture = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      sent = true;
      return Response.json({}, { status });
    }
    return Response.json(sent && status === 403 ? [] : [job]);
  });
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount();
  fireEvent.click(await panel.findByRole("button", { name: "Run Bank sync now" }));
  expect((await panel.findByRole("alert")).textContent).toBe(message);
  await waitFor(() => expect(fetchFixture.mock.calls.filter(([url]) => url === "/api/schedules?agent=ledger")).toHaveLength(2));
  if (status === 403) await waitFor(() => expect(panel.queryByText("Bank sync")).toBeNull());
});

it.each(["create", "run"] as const)("ignores a late %s result after changing gateway and agent", async (action) => {
  const post = Promise.withResolvers<Response>();
  const fetchFixture = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") return post.promise;
    return Response.json(String(input).endsWith("ledger") ? [job] : [{ ...job, name: "Second job" }]);
  });
  vi.stubGlobal("fetch", fetchFixture);
  const [agent, setAgent] = createSignal("ledger");
  const [viewer, setViewer] = createSignal(local);
  const panel = mount(viewer, agent);
  await panel.findByText("Bank sync");
  if (action === "create") {
    fireEvent.click(panel.getByRole("button", { name: "New job" }));
    fireEvent.input(panel.getByLabelText("Name"), { target: { value: "Old job" } });
    fireEvent.input(panel.getByLabelText("Prompt"), { target: { value: "Summarize updates" } });
    fireEvent.click(panel.getByRole("button", { name: "Create job" }));
  } else fireEvent.click(panel.getByRole("button", { name: "Run Bank sync now" }));
  expect(fetchFixture.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  batch(() => {
    setAgent("other");
    setViewer({ ...local, gateway: "desk" });
  });
  await panel.findByText("Second job");
  const count = fetchFixture.mock.calls.length;
  post.resolve(action === "create" ? Response.json({ ...job, name: "Old job" }, { status: 201 })
    : Response.json({ status: "accepted" }, { status: 202 }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(fetchFixture.mock.calls).toHaveLength(count);
  expect(panel.queryByText("Old job")).toBeNull();
  expect(panel.queryByText("Started Bank sync.")).toBeNull();
});

it("hides private Run now without a confirmed owner and hides all mutations when context fails", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([{ ...job, ownerUserId: "alice", credentialMode: "owner" }])));
  const [requester, setRequester] = createSignal<Requester>({ ...local, gateway: "desk", multiUser: true });
  const panel = mount(requester);
  await panel.findByText("Bank sync");
  expect(panel.queryByRole("button", { name: "Run Bank sync now" })).toBeNull();
  expect(panel.getByRole("button", { name: "New job" })).toBeTruthy();
  setRequester({ ...requester(), unknown: true });
  expect(panel.queryByRole("button", { name: "New job" })).toBeNull();
  expect(panel.queryByRole("button", { name: "Run Bank sync now" })).toBeNull();
});

it("keeps Run now disabled until the newest overlapping list refresh is applied", async () => {
  const other = { ...job, id: "brief", name: "Team brief" };
  const first = Promise.withResolvers<Response>();
  const newest = Promise.withResolvers<Response>();
  let listReads = 0;
  const fetchFixture = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json({ status: "accepted" }, { status: 202 });
    if (++listReads === 1) return Response.json([job, other]);
    return listReads === 2 ? first.promise : newest.promise;
  });
  vi.stubGlobal("fetch", fetchFixture);
  const panel = mount();
  const firstPlay = await panel.findByRole<HTMLButtonElement>("button", { name: "Run Bank sync now" });
  fireEvent.click(firstPlay);
  await waitFor(() => expect(listReads).toBe(2));
  fireEvent.click(panel.getByRole("button", { name: "Run Team brief now" }));
  await waitFor(() => expect(listReads).toBe(3));
  first.resolve(Response.json([{ ...job, state: { runningForMs: 0 } }, other]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(firstPlay.disabled).toBe(true);
  expect(firstPlay.getAttribute("aria-busy")).toBe("true");
  newest.resolve(Response.json([job, other].map((item) => ({ ...item, state: { runningForMs: 0 } }))));
  await waitFor(() => expect(firstPlay.getAttribute("aria-busy")).toBe("false"));
  expect(firstPlay.disabled).toBe(true);
});
