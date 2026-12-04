// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, findByRole, findByText, getByRole, queryByRole, queryByText, waitFor, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import App from "./App";
import { resetCapabilitiesForTests } from "./lib/capabilities";

const user = { id: "user-1", name: "Alice", email: "alice@example.test" };
vi.mock("./auth/client", () => ({
  useSession: () => () => ({ data: { user, session: { id: "session-1" } }, isPending: false }),
  signOut: vi.fn(),
}));

let root: HTMLDivElement;
let dispose: (() => void) | undefined;
let multiUser: boolean;
let enabled: boolean;
let unsynced: string[] | undefined;
let save: (setting: boolean, signal?: AbortSignal | null) => Promise<Response>;
let chatReads: boolean[];
let suggestionsRequested: boolean;

beforeEach(() => {
  multiUser = false;
  enabled = false;
  unsynced = undefined;
  chatReads = [];
  suggestionsRequested = false;
  save = async (setting) => {
    enabled = setting;
    return Response.json({ enabled });
  };
  localStorage.clear();
  sessionStorage.clear();
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("WebSocket", class {
    static readonly OPEN = 1;
    readonly readyState = 0;
    close() {}
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), location.origin).pathname;
    if (path === "/api/capabilities") return Response.json({ multiUser, extensions: {}, agents: [], apps: { available: false }, version: 2, ...(multiUser ? { user } : {}) });
    if (path === "/api/me/durable-mode") {
      if (init?.method === "PUT") return save(JSON.parse(String(init.body)).enabled, init.signal);
      return Response.json({ enabled, unsynced });
    }
    if (path === "/api/agents/sage") {
      chatReads.push(enabled);
      return Response.json({ id: "sage", name: "Sage", ...(enabled ? { durable: true } : {}) });
    }
    if (path === "/api/agents/sage/feed") {
      return Response.json({
        items: [{ id: "m_2", role: "assistant", timestamp: 2, text: "Durable transcript", toolCallCount: 0 }],
        hasBefore: false, hasAfter: false, live: null,
      });
    }
    if (path === "/api/agents/sage/history") {
      return Response.json({
        sessionId: "old-chat",
        messages: [
          { role: "user", timestamp: 1, content: [{ type: "text", text: "Check the seedlings" }] },
          { role: "assistant", timestamp: 2, content: [{ type: "text", text: "Legacy transcript" }] },
        ],
      });
    }
    if (path === "/api/agents/sage/suggestions") suggestionsRequested = true;
    return Response.json([]);
  }));
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  dispose?.();
  root.remove();
  resetCapabilitiesForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(path: string) {
  history.replaceState({}, "", path);
  dispose = render(() => <App />, root);
}

it("shows gateways that missed a Durable mode change and clears the note after a synced save", async () => {
  unsynced = ["lab"];
  const saveNormally = save;
  save = async (setting) => {
    enabled = setting;
    return Response.json({ enabled, unsynced: ["studio", "office"] });
  };
  mount("/account/settings");
  const control = await findByRole<HTMLButtonElement>(root, "switch", { name: "Durable mode" });
  expect(await findByText(root, "Not updated on lab. Syncs on reconnect.")).toBeTruthy();
  control.click();
  expect(await findByText(root, "Not updated on studio, office. Syncs on reconnect.")).toBeTruthy();
  expect(control.getAttribute("aria-checked")).toBe("true");

  save = saveNormally;
  control.click();
  await waitFor(() => expect(control.disabled).toBe(false));
  expect(control.getAttribute("aria-checked")).toBe("false");
  expect(queryByText(root, /Not updated on/)).toBeNull();
});

it("loads the setting, saves changes and reverts a failed save with an error toast", async () => {
  mount("/account/settings");
  const control = await findByRole<HTMLButtonElement>(root, "switch", { name: "Durable mode" });
  await waitFor(() => expect(control.disabled).toBe(false));
  expect(control.getAttribute("aria-checked")).toBe("false");
  control.click();
  await waitFor(() => expect(control.disabled).toBe(false));
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(enabled).toBe(true);

  save = async () => new Response(null, { status: 500 });
  control.click();
  expect(control.getAttribute("aria-checked")).toBe("false");
  expect(await findByText(root, "Could not save Durable mode. Try again.")).toBeTruthy();
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(control.disabled).toBe(false);
  getByRole(root, "button", { name: "×" }).click();
});

it("reverts a stalled save when it times out and accepts another change", async () => {
  enabled = true;
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  mount("/account/settings");
  const control = await findByRole<HTMLButtonElement>(root, "switch", { name: "Durable mode" });
  await waitFor(() => expect(control.disabled).toBe(false));
  expect(control.getAttribute("aria-checked")).toBe("true");

  const recover = save;
  save = (_setting, signal) => new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  control.click();
  expect(control.disabled).toBe(true);
  deadline.abort(new DOMException("Timed out", "TimeoutError"));
  expect(await findByText(root, "Could not save Durable mode. Try again.")).toBeTruthy();
  await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("true"));

  save = recover;
  control.click();
  await waitFor(() => expect(control.disabled).toBe(false));
  expect(control.getAttribute("aria-checked")).toBe("false");
  expect(enabled).toBe(false);
  getByRole(root, "button", { name: "×" }).click();
});

it.each([false, true])("opens account settings through the sidebar with multi-user mode %s", async (mode) => {
  multiUser = mode;
  mount("/agents");
  const toggle = await findByRole(root, "button", { name: "Settings" });
  toggle.click();
  const menu = await findByRole(root, "menu");
  expect(Boolean(queryByRole(menu, "menuitem", { name: "Sign out" }))).toBe(mode);
  expect(queryByRole(menu, "menuitem", { name: /^(Pairings|Link(?:ed)? gateways?|Linked devices)$/i })).toBeNull();
  (await findByRole(menu, "menuitem", { name: "Account settings" })).click();
  expect(await findByRole(root, "heading", { name: "General", level: 1 })).toBeTruthy();
  expect(await findByRole(root, "navigation", { name: "Account settings" })).toBeTruthy();
  await waitFor(() => expect(location.pathname).toBe("/account/settings"));
});

it("loads the updated chat detail when opened while the setting is saving", async () => {
  mount("/account/settings");
  const control = await findByRole<HTMLButtonElement>(root, "switch", { name: "Durable mode" });
  const apply = save;
  let settle!: () => void;
  save = (setting) => new Promise((resolve) => { settle = () => resolve(apply(setting)); });
  control.click();

  history.pushState({}, "", "/chat/sage");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await waitFor(() => expect(suggestionsRequested).toBe(true));
  settle();
  expect(await findByText(root, "Durable transcript")).toBeTruthy();
  expect(chatReads).toEqual([true]);
});

it("updates Pairings when the first gateway is linked and disconnected on the same page", async () => {
  const normalFetch = fetch;
  let linked = false;
  const gateway = {
    name: "orchard", remote: "http://127.0.0.1:4123", kind: "open", keyState: "none", connection: "connected",
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    switch (String(input)) {
      case "/api/capabilities": return Response.json({ multiUser: false, extensions: {}, agents: [], version: 2, relayLink: { available: true } });
      case "/api/relay/gateways":
      case "/api/relay/link/metadata": return Response.json({ gateways: linked ? [gateway] : [] });
      case "/api/relay/link/start":
        linked = true;
        return Response.json({ status: "linked", name: "orchard" });
      case "/api/relay/link/disconnect":
        linked = false;
        return Response.json({ name: "orchard", revoked: "none" });
      default: return normalFetch(input, init);
    }
  });
  mount("/remote-gateways");
  const sidebar = within(await findByRole(root, "navigation", { name: "Account settings" }));
  expect(sidebar.queryByRole("link", { name: "Pairings" })).toBeNull();
  const address = await findByRole(root, "textbox", { name: "Remote gateway address" });
  fireEvent.input(address, { target: { value: gateway.remote } });
  fireEvent.submit(address.closest("form")!);
  expect(await findByRole(root, "button", { name: "Disconnect orchard" })).toBeTruthy();
  expect((await sidebar.findByRole("link", { name: "Pairings" })).getAttribute("href")).toBe("/account/connections?gateway=orchard");
  fireEvent.click(getByRole(root, "button", { name: "Disconnect orchard" }));
  await waitFor(() => expect(sidebar.queryByRole("link", { name: "Pairings" })).toBeNull());
  expect(location.pathname).toBe("/remote-gateways");
});
