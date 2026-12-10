// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, findByRole, findByText, getByRole, queryByRole, queryByText, waitFor, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import App from "./App";
import { resetCapabilitiesForTests } from "./lib/capabilities";

const user: { id: string; name: string; email: string; role?: string } = { id: "user-1", name: "Alice", email: "alice@example.test" };
vi.mock("./auth/client", () => ({
  useSession: () => () => ({ data: { user, session: { id: "session-1" } }, isPending: false }),
  signOut: vi.fn(),
}));

let root: HTMLDivElement;
let dispose: (() => void) | undefined;
let multiUser: boolean;
let localClisFlag: boolean | undefined;
let enabled: boolean;
let unsynced: string[] | undefined;
let save: (setting: boolean, signal?: AbortSignal | null) => Promise<Response>;
let chatReads: boolean[];
let suggestionsRequested: boolean;
let runtimeStatuses: (url: URL) => Promise<Response>;

beforeEach(() => {
  delete user.role;
  multiUser = false;
  localClisFlag = undefined;
  enabled = false;
  unsynced = undefined;
  chatReads = [];
  suggestionsRequested = false;
  runtimeStatuses = async () => Response.json([]);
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
    const url = new URL(String(input), location.origin);
    const path = url.pathname;
    if (path === "/api/capabilities") return Response.json({ multiUser, extensions: {}, agents: [], apps: { available: false }, version: 2, ...(multiUser ? { user, localClis: localClisFlag } : {}) });
    if (path === "/api/runtimes/status") return runtimeStatuses(url);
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

it("shows CLI states, limits version and path to present tools, and copies a login command", async () => {
  runtimeStatuses = async () => Response.json([
    { id: "coding", displayName: "Coding CLI", state: "signed-in", version: "2.3.4", path: "/opt/example/bin/coding", iconDataUri: "data:image/svg+xml;base64,PHN2Zy8+" },
    { id: "login", displayName: "Login CLI", state: "signed-out", version: "5.6.7", path: "/opt/example/bin/login", loginCommand: "login-cli auth" },
    { id: "other", displayName: "Other CLI", state: "signed-out" },
    { id: "provider", displayName: "Provider CLI", state: "installed", version: "1.2.3", path: "/opt/example/bin/provider" },
    { id: "missing", displayName: "Missing CLI", state: "not-installed", version: "0.5.0", path: "/opt/example/bin/missing" },
    { id: "unknown", displayName: "Unknown CLI", state: "unknown", version: "0.6.0", path: "/opt/example/bin/unknown" },
  ]);
  const writeText = vi.fn(async () => {});
  const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    mount("/settings/local-clis");
    const page = within(await findByRole(root, "main", { name: "Local CLIs" }));
    expect(await page.findByRole("heading", { name: "Local CLIs" })).toBeTruthy();
    const rows = within(await page.findByRole("list"));
    expect(rows.getAllByRole("listitem")).toHaveLength(6);
    const signedIn = within(rows.getByRole("listitem", { name: "Coding CLI: Signed in" }));
    expect(signedIn.getByText("2.3.4")).toBeTruthy();
    expect(signedIn.getByTitle("/opt/example/bin/coding").textContent).toBe("/opt/example/bin/coding");
    // A runtime shows its extension's icon; one without an icon keeps the terminal glyph.
    expect(rows.getByRole("listitem", { name: "Coding CLI: Signed in" }).querySelector(".local-clis-tile img")?.getAttribute("src"))
      .toBe("data:image/svg+xml;base64,PHN2Zy8+");
    expect(rows.getByRole("listitem", { name: "Coding CLI: Signed in" }).querySelector(".fa-terminal")).toBeNull();
    const plain = rows.getByRole("listitem", { name: "Provider CLI: Installed" });
    expect(plain.querySelector(".local-clis-tile img")).toBeNull();
    expect(plain.querySelector(".local-clis-tile .fa-terminal")).toBeTruthy();
    const signedOut = within(rows.getByRole("listitem", { name: "Login CLI: Signed out" }));
    expect(signedOut.getByText("5.6.7")).toBeTruthy();
    expect(signedOut.getByText("/opt/example/bin/login")).toBeTruthy();
    expect(signedOut.getByText("login-cli auth")).toBeTruthy();
    expect(rows.getAllByRole("button", { name: "Copy" })).toHaveLength(1);
    signedOut.getByRole("button", { name: "Copy" }).click();
    expect(await signedOut.findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith("login-cli auth");
    const installed = within(rows.getByRole("listitem", { name: "Provider CLI: Installed" }));
    expect(installed.getByText("1.2.3")).toBeTruthy();
    expect(installed.getByText("/opt/example/bin/provider")).toBeTruthy();
    expect(installed.getByText("Signs in per model provider, so Yoplai can't check it.")).toBeTruthy();
    expect(rows.getAllByText(/Yoplai can't check it/)).toHaveLength(1);
    expect(rows.getByRole("listitem", { name: "Missing CLI: Not installed" }).textContent).toContain("Not found on this computer. Install Missing CLI, then Refresh.");
    expect(rows.getByRole("listitem", { name: "Unknown CLI: Status unavailable" }).textContent).toContain("Yoplai could not check Unknown CLI. Refresh to try again.");
    expect(rows.queryByText(/0\.[56]\.0|\/opt\/example\/bin\/(missing|unknown)/)).toBeNull();
  } finally {
    if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("keeps rows while refreshing, then offers Retry on failure and the catalog when empty", async () => {
  const first = Promise.withResolvers<Response>();
  const refreshing = Promise.withResolvers<Response>();
  const read = vi.fn<(url: URL) => Promise<Response>>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(refreshing.promise)
    .mockResolvedValueOnce(Response.json([]));
  runtimeStatuses = read;
  mount("/settings/local-clis");
  const page = within(await findByRole(root, "main", { name: "Local CLIs" }));
  expect(page.getByRole("status").textContent).toBe("Checking Local CLIs…");
  expect(page.getByRole<HTMLButtonElement>("button", { name: "Checking…" }).disabled).toBe(true);

  first.resolve(Response.json([{ id: "coding", displayName: "Coding CLI", state: "signed-in" }]));
  (await page.findByRole("button", { name: "Refresh" })).click();
  expect(read.mock.calls.map(([url]) => url.search)).toEqual(["", "?refresh=1"]);
  expect(page.getByRole<HTMLButtonElement>("button", { name: "Checking…" }).disabled).toBe(true);
  expect(page.getByRole("list").getAttribute("aria-busy")).toBe("true");
  expect(page.getByRole("listitem", { name: "Coding CLI: Signed in" })).toBeTruthy();

  refreshing.resolve(new Response(null, { status: 404 }));
  const error = await page.findByRole("alert");
  expect(error.textContent).toContain("Could not check Local CLIs.");
  expect(page.queryByRole("button", { name: "Refresh" })).toBeNull();
  within(error).getByRole("button", { name: "Retry" }).click();

  const catalog = await page.findByRole("link", { name: "extension catalog" });
  expect(catalog.getAttribute("href")).toBe("/settings/extensions");
  expect(catalog.parentElement?.textContent).toBe("No CLI runtimes. Install one from the extension catalog.");
  expect(read).toHaveBeenCalledTimes(3);
  expect(page.queryByRole("button", { name: "Refresh" })).toBeNull();
});

it.each([false, true])("sends the old Local CLIs link to its Settings page for multi-user %s", async (mode) => {
  multiUser = mode;
  const read = vi.fn(async () => Response.json([]));
  runtimeStatuses = read;
  mount("/account/local-clis");
  expect(await findByRole(root, "heading", { name: mode ? "General" : "Local CLIs", level: 1 })).toBeTruthy();
  // A multi-user gateway without the capability has no CLIs page: it ends on General, with no status request.
  await waitFor(() => expect(location.pathname).toBe(mode ? "/settings/general" : "/settings/local-clis"));
  const sidebar = within(await findByRole(root, "navigation", { name: "Settings" }));
  if (mode) {
    expect(sidebar.queryByRole("link", { name: /CLIs$/ })).toBeNull();
    expect(read).not.toHaveBeenCalled();
  } else {
    const headings = sidebar.getAllByRole("heading", { level: 3 }).map((item) => item.textContent);
    expect(headings).toEqual(["Account", "Configuration"]);
    expect(sidebar.getByRole("link", { name: "Local CLIs", current: "page" })).toBeTruthy();
    expect(sidebar.queryByRole("link", { name: "Server CLIs" })).toBeNull();
  }
});

// ALG-928: on a multi-user gateway the page is for a superadmin while CLI runtimes are on (the capability says so).
it.each([[true, true], [false, false], [undefined, false]])("shows Server CLIs on multi-user only when the capability is %s", async (flag, shown) => {
  multiUser = true;
  user.role = "superadmin";
  localClisFlag = flag;
  const read = vi.fn(async () => Response.json([]));
  runtimeStatuses = read;
  mount("/account/local-clis");
  expect(await findByRole(root, "heading", { name: shown ? "Server CLIs" : "General", level: 1 })).toBeTruthy();
  await waitFor(() => expect(location.pathname).toBe(shown ? "/settings/admin/server-clis" : "/settings/general"));
  const sidebar = within(await findByRole(root, "navigation", { name: "Settings" }));
  expect(sidebar.queryByRole("link", { name: "Server CLIs" }) !== null).toBe(shown);
  expect(sidebar.queryByRole("link", { name: "Local CLIs" })).toBeNull();
  expect(read).toHaveBeenCalledTimes(shown ? 1 : 0);
  if (shown) {
    const page = within(await findByRole(root, "main", { name: "Server CLIs" }));
    expect(page.getByText("Coding tools on the gateway's server that your agents can run on. Yoplai checks them but never signs in for you.")).toBeTruthy();
  }
});

it("keeps direct Server CLIs on this server even when the URL names a gateway", async () => {
  multiUser = true;
  user.role = "superadmin";
  localClisFlag = true;
  mount("/settings/admin/server-clis?gateway=Harbor");
  const page = within(await findByRole(root, "main", { name: "Server CLIs" }));
  expect((await page.findByRole("link", { name: "extension catalog" })).getAttribute("href")).toBe("/settings/admin/extensions");
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toContain("/api/runtimes/status");
});

it("shows gateways that missed a Durable mode change and clears the note after a synced save", async () => {
  unsynced = ["lab"];
  const saveNormally = save;
  save = async (setting) => {
    enabled = setting;
    return Response.json({ enabled, unsynced: ["studio", "office"] });
  };
  mount("/settings/general");
  const control = await findByRole<HTMLButtonElement>(root, "switch", { name: "Natural conversations" });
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
  mount("/settings/general");
  const control = await findByRole<HTMLButtonElement>(root, "switch", { name: "Natural conversations" });
  await waitFor(() => expect(control.disabled).toBe(false));
  expect(control.getAttribute("aria-checked")).toBe("false");
  control.click();
  await waitFor(() => expect(control.disabled).toBe(false));
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(enabled).toBe(true);

  save = async () => new Response(null, { status: 500 });
  control.click();
  expect(control.getAttribute("aria-checked")).toBe("false");
  expect(await findByText(root, "Could not save Natural conversations. Try again.")).toBeTruthy();
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(control.disabled).toBe(false);
  getByRole(root, "button", { name: "×" }).click();
});

it("reverts a stalled save when it times out and accepts another change", async () => {
  enabled = true;
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  mount("/settings/general");
  const control = await findByRole<HTMLButtonElement>(root, "switch", { name: "Natural conversations" });
  await waitFor(() => expect(control.disabled).toBe(false));
  expect(control.getAttribute("aria-checked")).toBe("true");

  const recover = save;
  save = (_setting, signal) => new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  control.click();
  expect(control.disabled).toBe(true);
  deadline.abort(new DOMException("Timed out", "TimeoutError"));
  expect(await findByText(root, "Could not save Natural conversations. Try again.")).toBeTruthy();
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
  (await findByRole(menu, "menuitem", { name: "Settings" })).click();
  expect(await findByRole(root, "heading", { name: "General", level: 1 })).toBeTruthy();
  expect(await findByRole(root, "navigation", { name: "Settings" })).toBeTruthy();
  await waitFor(() => expect(location.pathname).toBe("/settings/general"));
});

it("loads the updated chat detail when opened while the setting is saving", async () => {
  mount("/settings/general");
  const control = await findByRole<HTMLButtonElement>(root, "switch", { name: "Natural conversations" });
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
  mount("/settings/linked-gateways");
  const sidebar = within(await findByRole(root, "navigation", { name: "Settings" }));
  expect(sidebar.queryByRole("link", { name: "Pairings" })).toBeNull();
  expect(sidebar.queryByRole("heading", { name: /Administration/ })).toBeNull();
  const address = await findByRole(root, "textbox", { name: "Remote gateway address" });
  fireEvent.input(address, { target: { value: gateway.remote } });
  fireEvent.submit(address.closest("form")!);
  expect(await findByRole(root, "button", { name: "Disconnect orchard" })).toBeTruthy();
  expect((await sidebar.findByRole("link", { name: "Pairings" })).getAttribute("href")).toBe("/settings/pairings");
  // The linked gateway is administrable (single-user), so Administration appears in place and goes again on disconnect.
  expect((await sidebar.findByRole("heading", { name: /Administration/ })).textContent).toBe("Administrationorchard");
  fireEvent.click(getByRole(root, "button", { name: "Disconnect orchard" }));
  await waitFor(() => expect(sidebar.queryByRole("link", { name: "Pairings" })).toBeNull());
  await waitFor(() => expect(sidebar.queryByRole("heading", { name: /Administration/ })).toBeNull());
  expect(location.pathname).toBe("/settings/linked-gateways");
});

// Last: these load the Durable mode (General) or the linked shell, and the read is cached for the rest of the file.
function linkHarbor(localClis: boolean | undefined) {
  const calls: string[] = [];
  const normalFetch = fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), location.origin).pathname;
    calls.push(path);
    if (path === "/api/capabilities") return Response.json({ multiUser: false, extensions: {}, agents: [], version: 2, relayLink: { available: true } });
    if (path === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Harbor" }] });
    if (path === "/api/relay/gateways/Harbor/api/capabilities") {
      return Response.json({ multiUser: true, extensions: {}, user: { id: "op", role: "superadmin" }, ...(localClis === undefined ? {} : { localClis }) });
    }
    if (path === "/api/relay/gateways/Harbor/api/runtimes/status") {
      return Response.json([{ id: "codex", displayName: "Codex", state: "not-installed" }]);
    }
    return normalFetch(input, init);
  });
  return calls;
}

it("reads the Server CLIs of a linked superadmin gateway through the relay, apart from Local CLIs", async () => {
  const calls = linkHarbor(true);
  mount("/settings/admin/server-clis?gateway=Harbor");
  const page = within(await findByRole(root, "main", { name: "Server CLIs" }));
  const row = await page.findByRole("listitem", { name: "Codex: Not installed" });
  expect(row.textContent).toContain("Not found on the gateway's server. Install Codex, then Refresh.");
  expect(calls).toContain("/api/relay/gateways/Harbor/api/runtimes/status");
  expect(calls).not.toContain("/api/runtimes/status");
  const sidebar = within(await findByRole(root, "navigation", { name: "Settings" }));
  expect(sidebar.getByRole("link", { name: "Server CLIs", current: "page" }).getAttribute("href")).toBe("/settings/admin/server-clis?gateway=Harbor");
  expect(sidebar.getByRole("link", { name: "Local CLIs" }).getAttribute("href")).toBe("/settings/local-clis");
  expect(await findByText(root, "Harbor · Superadmin", { selector: ".settings-scope" })).toBeTruthy();
});

it.each([false, undefined])("sends Server CLIs of a gateway whose capability is %s to General and makes no status request", async (flag) => {
  const calls = linkHarbor(flag);
  mount("/settings/admin/server-clis?gateway=Harbor");
  expect(await findByRole(root, "heading", { name: "General", level: 1 })).toBeTruthy();
  await waitFor(() => expect(location.pathname).toBe("/settings/general"));
  expect(calls.filter((path) => path.endsWith("/runtimes/status"))).toEqual([]);
});

it("applies the Server CLIs capability guard when the desktop URL omits the gateway", async () => {
  const calls = linkHarbor(false);
  mount("/settings/admin/server-clis");
  await waitFor(() => expect(location.pathname + location.search).toBe("/settings/general"));
  expect(calls.filter((path) => path.endsWith("/runtimes/status"))).toEqual([]);
});

it.each([
  ["/account/settings", false, "/settings/general"],
  ["/account/teams", false, "/settings/teams"],
  ["/account/connections?gateway=east", false, "/settings/pairings"],
  ["/account/gateway-links", true, "/settings/linked-devices"],
  ["/remote-gateways", false, "/settings/linked-gateways"],
])("sends the old link %s to %s", async (path, mode, destination) => {
  multiUser = mode;
  mount(path);
  await waitFor(() => expect(location.pathname + location.search).toBe(destination));
});
