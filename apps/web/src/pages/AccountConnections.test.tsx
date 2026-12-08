// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { Suspense, type JSX } from "solid-js";
import { setCapabilitiesForTests, resetCapabilitiesForTests } from "../lib/capabilities";
import { PairingApiError } from "../api/connections";
import { within } from "@testing-library/dom";
import { MemoryRouter, Route, createMemoryHistory } from "@solidjs/router";
import type { GatewayList } from "../api/gateway";

const { useSessionMock, fetchPairingsMock, unpairMock, fetchMock, fetchGatewayListMock } = vi.hoisted(() => ({
  useSessionMock: vi.fn(),
  fetchPairingsMock: vi.fn(),
  unpairMock: vi.fn(),
  fetchMock: vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(),
  fetchGatewayListMock: vi.fn<() => Promise<GatewayList>>(),
}));
vi.mock("../auth/client", () => ({ useSession: useSessionMock }));
vi.mock("../api/gateway", async (original) => ({ ...(await original<typeof import("../api/gateway")>()), fetchGatewayList: fetchGatewayListMock }));
vi.mock("../api/connections", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api/connections")>(),
  fetchSlackPairings: fetchPairingsMock,
  unpairSlackAccount: unpairMock,
}));

import { AccountConnections } from "./AccountConnections";

function mountPage(history = createMemoryHistory()) {
  history.set({ value: "/settings/pairings", replace: true });
  return render(() => (
    <MemoryRouter history={history} root={(props: { children?: JSX.Element }) => <Suspense>{props.children}</Suspense>}>
      <Route path="/settings/pairings" component={AccountConnections} />
    </MemoryRouter>
  ), root);
}

let root: HTMLDivElement;
let dispose: () => void;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const pairing = { workspaceId: "T1", slackUserId: "U1", pairedAt: 1000 };

beforeEach(() => {
  fetchPairingsMock.mockReset();
  unpairMock.mockReset();
  fetchGatewayListMock.mockReset().mockResolvedValue({ state: "unavailable" });
  fetchMock.mockReset().mockImplementation(async () => Response.json({ links: [] }));
  vi.stubGlobal("fetch", fetchMock);
  root = document.createElement("div");
  document.body.appendChild(root);
});
afterEach(() => {
  dispose?.();
  root.remove();
  vi.unstubAllGlobals();
  resetCapabilitiesForTests();
});

describe("AccountConnections", () => {
  it("lists linked Threadit and Mattermost accounts and explains how to connect", async () => {
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockResolvedValue([]);
    fetchMock.mockResolvedValueOnce(Response.json({ links: [
      { id: "link-threadit", surface: "threadit", scope: "https://board.example.test", externalId: "31", username: "river", linkedAt: 1704067200000 },
      { id: "link-mattermost", surface: "mattermost", scope: "https://chat.example.test", externalId: "user-ember", username: "ember", linkedAt: 1704067200000 },
    ] }));
    dispose = mountPage();
    await tick();
    expect(fetchMock).toHaveBeenCalledWith("/api/surface-links", expect.objectContaining({ credentials: "include" }));
    expect(root.textContent).toContain("Threadit @river");
    expect(root.textContent).toContain("Mattermost @ember");
    expect(root.textContent).toContain("https://board.example.test");
    expect(root.textContent).toContain("Linked");
  });

  it("unlinks an account and refreshes the displayed links", async () => {
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockResolvedValue([]);
    fetchMock
      .mockResolvedValueOnce(Response.json({ links: [{ id: "link-threadit", surface: "threadit", scope: "https://board.example.test", externalId: "31", username: "river", linkedAt: 1704067200000 }] }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ links: [] }));
    dispose = mountPage();
    await tick();
    expect(root.textContent).toContain("Threadit @river");
    root.querySelector<HTMLButtonElement>("button")!.click();
    await tick();
    expect(fetchMock).toHaveBeenCalledWith("/api/surface-links/link-threadit", expect.objectContaining({ method: "DELETE", credentials: "include" }));
    expect(root.textContent).not.toContain("Threadit @river");
    expect(root.textContent).not.toMatch(/Threadit|Mattermost|!pair/);
  });

  it("says nothing about Threadit or Mattermost when no account is linked", async () => {
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockResolvedValue([]);
    dispose = mountPage();
    await tick();
    expect(root.textContent).toContain("No pairings on this gateway.");
    expect(root.textContent).not.toMatch(/Threadit|Mattermost|!pair/);
  });

  it("keeps pending unlink state scoped to the account that started it", async () => {
    const [session, setSession] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockResolvedValue([]);
    let finishAlice!: (response: Response) => void;
    let finishBob!: (response: Response) => void;
    fetchMock
      .mockResolvedValueOnce(Response.json({ links: [{ id: "alice-link", surface: "threadit", scope: "https://board.example.test", externalId: "31", username: "river", linkedAt: 1704067200000 }] }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finishAlice = resolve; }))
      .mockResolvedValueOnce(Response.json({ links: [{ id: "bob-link", surface: "mattermost", scope: "https://chat.example.test", externalId: "user-ember", username: "ember", linkedAt: 1704067200000 }] }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finishBob = resolve; }))
      .mockResolvedValueOnce(Response.json({ links: [] }));
    dispose = mountPage();
    await tick();
    root.querySelector<HTMLButtonElement>("button")!.click();
    expect(root.textContent).toContain("Removing…");
    setSession({ data: { user: { id: "bob" } } });
    await tick();
    expect(root.textContent).not.toContain("@river");
    const bobButton = root.querySelector<HTMLButtonElement>("button")!;
    expect(bobButton.disabled).toBe(false);
    bobButton.click();
    finishAlice(Response.json({ ok: true }));
    await tick();
    expect(root.textContent).toContain("Mattermost @ember");
    expect(bobButton.disabled).toBe(true);
    expect(bobButton.textContent).toBe("Removing…");
    finishBob(Response.json({ ok: true }));
    await tick();
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "DELETE").map((call) => call[0])).toEqual([
      "/api/surface-links/alice-link", "/api/surface-links/bob-link",
    ]);
    expect(root.textContent).not.toMatch(/Threadit|Mattermost|!pair/);
  });

  it("ignores a late linked-account response after the signed-in account changes", async () => {
    const [session, setSession] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockResolvedValue([]);
    let finishAlice!: (response: Response) => void;
    fetchMock
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finishAlice = resolve; }))
      .mockResolvedValueOnce(Response.json({ links: [{ id: "bob-link", surface: "mattermost", scope: "https://chat.example.test", externalId: "user-ember", username: "ember", linkedAt: 1704067200000 }] }));
    dispose = mountPage();
    await tick();
    setSession({ data: { user: { id: "bob" } } });
    await tick();
    expect(root.textContent).toContain("Mattermost @ember");
    finishAlice(Response.json({ links: [{ id: "alice-link", surface: "threadit", scope: "https://board.example.test", externalId: "31", username: "river", linkedAt: 1704067200000 }] }));
    await tick();
    expect(root.textContent).toContain("Mattermost @ember");
    expect(root.textContent).not.toContain("@river");
  });

  it("keeps Slack usable while a hung linked-account request reaches its actual timeout", async () => {
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockResolvedValueOnce([pairing]).mockResolvedValueOnce([]);
    unpairMock.mockResolvedValue(undefined);
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_input, init) => new Promise((_resolve, reject) => {
      signal = init?.signal ?? undefined;
      signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
    }));
    dispose = mountPage();
    await tick();
    expect(root.textContent).toContain("Slack user U1");
    root.querySelector<HTMLButtonElement>("button")!.click();
    await tick();
    expect(unpairMock).toHaveBeenCalledWith(pairing, undefined);
    expect(root.textContent).toContain("No pairings on this gateway.");
    expect(root.textContent).not.toContain("Loading linked accounts…");
    await vi.waitFor(() => expect(signal?.aborted).toBe(true), { timeout: 10_000 });
    await tick();
    expect(root.textContent).toContain("No pairings on this gateway.");
    expect(root.textContent).not.toMatch(/Threadit|Mattermost|!pair/);
  }, 15_000);

  it("shows nothing about Threadit or Mattermost when linked accounts fail to load", async () => {
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockResolvedValue([pairing]);
    fetchMock.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }));
    dispose = mountPage();
    await tick();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(root.textContent).not.toMatch(/Threadit|Mattermost|!pair|Failed to load linked accounts/);
    expect(root.textContent).toContain("Slack user U1");
  });

  it("keeps a linked account visible and usable when unlinking fails", async () => {
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockResolvedValue([]);
    fetchMock
      .mockResolvedValueOnce(Response.json({ links: [{ id: "alice-link", surface: "threadit", scope: "https://board.example.test", externalId: "31", username: "river", linkedAt: 1704067200000 }] }))
      .mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }));
    dispose = mountPage();
    await tick();
    root.querySelector<HTMLButtonElement>("button")!.click();
    await tick();
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("Failed to unlink account");
    expect(root.textContent).toContain("Threadit @river");
    expect(root.querySelector<HTMLButtonElement>("button")?.disabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("loads and removes the signed-in user's Slack pairing", async () => {
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockResolvedValue([pairing]);
    unpairMock.mockResolvedValue(undefined);
    dispose = mountPage();
    await tick();
    expect(root.textContent).toContain("U1");
    root.querySelector("button")!.click();
    await tick();
    expect(unpairMock).toHaveBeenCalledWith(pairing, undefined);
    expect(fetchPairingsMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces loading and request failures", async () => {
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    let reject!: (cause: Error) => void;
    fetchPairingsMock.mockReturnValue(new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }));
    dispose = mountPage();
    expect(root.textContent).toContain("Loading");
    reject(new Error("service unavailable"));
    await tick();
    expect(within(root).getByRole("alert").textContent).toBe("service unavailable");
  });

  it("clears prior identity data and ignores a late response after account changes", async () => {
    const [session, setSession] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    let resolveAlice!: (value: unknown) => void;
    fetchPairingsMock
      .mockReturnValueOnce(new Promise((resolve) => { resolveAlice = resolve; }))
      .mockResolvedValueOnce([{ workspaceId: "T2", slackUserId: "U2", pairedAt: 2000 }]);
    dispose = mountPage();
    await tick();
    setSession({ data: { user: { id: "bob" } } });
    await tick();
    expect(root.textContent).toContain("U2");
    resolveAlice([pairing]);
    await tick();
    expect(root.textContent).toContain("U2");
    expect(root.textContent).not.toContain("U1");
  });

  it("shows one list with no group heading and the empty line on a direct multi-user gateway", async () => {
    setCapabilitiesForTests({ multiUser: true });
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockResolvedValue([]);
    dispose = mountPage();
    await tick();
    expect(within(root).getByRole("heading", { level: 1, name: "Pairings" })).toBeTruthy();
    expect(within(root).queryByRole("heading", { level: 2 })).toBeNull();
    expect(root.textContent).toContain("No pairings on this gateway.");
  });

  it("explains why this computer has no pairings when there are no linked gateways", async () => {
    setCapabilitiesForTests({ multiUser: false });
    const [session] = createSignal({ data: null, isPending: false });
    useSessionMock.mockReturnValue(session);
    dispose = mountPage();
    await tick();
    const screen = within(root);
    const status = within(screen.getByRole("status"));
    expect(status.getByText("No pairings on this gateway")).toBeTruthy();
    expect(status.getByText("This computer has no multi-user sign-in.")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Gateway" })).toBeNull();
    expect(within(root).queryByRole("alert")).toBeNull();
    expect(fetchPairingsMock).not.toHaveBeenCalled();
  });

  it("groups pairings by linked gateway, says when one has none, and shows no picker", async () => {
    setCapabilitiesForTests({ multiUser: false });
    const [session] = createSignal({ data: null, isPending: false });
    useSessionMock.mockReturnValue(session);
    fetchGatewayListMock.mockResolvedValue({ state: "ready", names: ["east", "lab"] });
    fetchMock.mockImplementation(async (input) => {
      const path = String(input);
      if (path === "/api/relay/gateways/east/api/capabilities") return Response.json({ multiUser: true, extensions: {}, user: { id: "owner-east" } });
      if (path === "/api/relay/gateways/lab/api/capabilities") return Response.json({ multiUser: true, extensions: {}, user: { id: "owner-lab" } });
      return Response.json({ links: [] });
    });
    fetchPairingsMock.mockImplementation(async (gateway?: string) => gateway === "east" ? [pairing] : []);
    dispose = mountPage();
    const screen = within(root);
    const east = await screen.findByRole("region", { name: "east" });
    const lab = screen.getByRole("region", { name: "lab" });
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["east", "lab"]);
    await vi.waitFor(() => expect(within(east).getByText("Slack user U1")).toBeTruthy());
    await vi.waitFor(() => expect(within(lab).getByText("No pairings on lab.")).toBeTruthy());
    expect(within(east).queryByText(/No pairings on/)).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByText("This computer has no multi-user sign-in.")).toBeNull();
    expect(fetchPairingsMock).not.toHaveBeenCalledWith(undefined);
  });

  it("retries failed gateway discovery without showing it as an empty list", async () => {
    setCapabilitiesForTests({ multiUser: false });
    useSessionMock.mockReturnValue(() => ({ data: null, isPending: false }));
    fetchGatewayListMock.mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValue({ state: "ready", names: ["lab"] });
    fetchMock.mockImplementation(async (input) => String(input).endsWith("/api/capabilities")
      ? Response.json({ multiUser: true, extensions: {}, user: { id: "owner-lab" } })
      : Response.json({ links: [] }));
    fetchPairingsMock.mockResolvedValue([]);
    dispose = mountPage();
    const screen = within(root);
    const error = within(await screen.findByRole("alert"));
    expect(error.getByText("Could not read the linked gateways.")).toBeTruthy();
    expect(screen.queryByText("This computer has no multi-user sign-in.")).toBeNull();
    error.getByRole("button", { name: "Retry" }).click();
    expect(await screen.findByText("No pairings on lab.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the other gateways when one linked gateway fails", async () => {
    setCapabilitiesForTests({ multiUser: false });
    const [session] = createSignal({ data: null, isPending: false });
    useSessionMock.mockReturnValue(session);
    fetchGatewayListMock.mockResolvedValue({ state: "ready", names: ["east", "lab"] });
    fetchMock.mockImplementation(async (input) => {
      const path = String(input);
      if (path === "/api/relay/gateways/east/api/capabilities") return Response.json({}, { status: 504 });
      if (path === "/api/relay/gateways/lab/api/capabilities") return Response.json({ multiUser: true, extensions: {}, user: { id: "owner-lab" } });
      return Response.json({ links: [] });
    });
    fetchPairingsMock.mockResolvedValue([pairing]);
    dispose = mountPage();
    const screen = within(root);
    const lab = await screen.findByRole("region", { name: "lab" });
    await vi.waitFor(() => expect(within(lab).getByText("Slack user U1")).toBeTruthy());
    const east = screen.getByRole("region", { name: "east" });
    expect(within(east).getByRole("alert").textContent).toContain("Could not read the account of the remote gateway.");
    expect(within(east).getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it.each([
    [404, "extension_disabled"],
    [503, "slack_unavailable"],
    [409, "multi_user_required"],
  ])("hides the Slack section and keeps the other channel sections for %i %s", async (status, code) => {
    setCapabilitiesForTests({ multiUser: true });
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockRejectedValue(new PairingApiError("fixed text", status, code));
    fetchMock.mockResolvedValueOnce(Response.json({ links: [{ id: "alice-link", surface: "threadit", scope: "https://board.example.test", externalId: "31", username: "river", linkedAt: 1704067200000 }] }));
    dispose = mountPage();
    await tick();
    expect(within(root).queryByRole("region", { name: "Slack pairings" })).toBeNull();
    expect(within(root).queryByRole("alert")).toBeNull();
    expect(within(root).getByRole("region", { name: "Threadit and Mattermost accounts" })).toBeTruthy();
    expect(within(root).queryByText("No pairings on this gateway.")).toBeNull();
  });

  it("keeps another 404 as an error", async () => {
    setCapabilitiesForTests({ multiUser: true });
    const [session] = createSignal({ data: { user: { id: "alice" } } });
    useSessionMock.mockReturnValue(session);
    fetchPairingsMock.mockRejectedValue(new PairingApiError("Failed to load Slack pairings", 404, "unknown_gateway"));
    dispose = mountPage();
    await tick();
    expect(within(root).getByRole("alert").textContent).toBe("Failed to load Slack pairings");
    expect(within(root).getByRole("region", { name: "Slack pairings" })).toBeTruthy();
  });
});
