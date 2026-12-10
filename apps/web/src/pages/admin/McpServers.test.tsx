// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, getByRole, queryByRole } from "@testing-library/dom";
import { render } from "solid-js/web";

const m = vi.hoisted(() => ({ refreshMcpCatalogIcon: vi.fn(), fetchMcpCatalog: vi.fn(), addMcpCatalogServer: vi.fn(), updateMcpCatalogServer: vi.fn(), removeMcpCatalogServer: vi.fn(), sessionPending: false, gatewayParam: undefined as string | undefined, tab: undefined as string | undefined, role: undefined as string | undefined, fetchAdminTopExtensions: vi.fn() }));
vi.mock("../../api/mcp-servers", async () => ({ ...m, iconRefreshOutcome: (await vi.importActual<typeof import("../../api/mcp-servers")>("../../api/mcp-servers")).iconRefreshOutcome, refreshMcpServerIcon: vi.fn(), ICON_REFRESH_UNCERTAIN: "uncertain", mcpDisplayName: (name: string, title?: string) => title || name }));
vi.mock("@solidjs/router", () => ({
  A: (props: Record<string, unknown>) => <a {...props} />,
  useLocation: () => ({ pathname: "/admin/mcp-servers", search: "" }),
  useParams: () => ({ tab: m.tab }),
  useSearchParams: () => [m.gatewayParam === undefined ? {} : { gateway: m.gatewayParam }, vi.fn()],
}));
vi.mock("../../auth/client", () => ({ useSession: () => () => ({ isPending: m.sessionPending, data: m.role ? { user: { id: "s", role: m.role } } : null }) }));
vi.mock("../../api/top-extensions", () => ({ fetchAdminTopExtensions: m.fetchAdminTopExtensions }));
vi.mock("../../api/gateway", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../api/gateway")>()), fetchGatewayList: vi.fn().mockResolvedValue({ state: "unavailable" }) }));

const { fetchGatewayList } = await import("../../api/gateway");
const { default: AdminMcpServersPage } = await import("./McpServers");
const { loadCapabilities, resetCapabilitiesForTests, setCapabilitiesForTests } = await import("../../lib/capabilities");
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };

describe("AdminMcpServersPage", () => {
  let dispose: () => void;
  beforeEach(() => setCapabilitiesForTests({ extensions: { mcp: true } }));
  afterEach(() => { dispose?.(); document.body.innerHTML = ""; vi.clearAllMocks(); m.sessionPending = false; m.gatewayParam = undefined; m.role = undefined; m.tab = undefined; vi.unstubAllGlobals(); resetCapabilitiesForTests(); });

  async function mount(servers = [{ name: "linear", url: "https://mcp.linear.app/mcp", displayName: "Linear", description: "Issues" }]) {
    m.fetchMcpCatalog.mockResolvedValue(servers);
    const container = document.createElement("div");
    document.body.appendChild(container);
    dispose = render(() => <AdminMcpServersPage />, container);
    await flush();
    return container;
  }
  const click = (container: HTMLElement, label: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label)!.click();
  const type = (input: HTMLInputElement, value: string) => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };

  it("hides cached rows once MCP is not installed, so they send no write", async () => {
    const container = await mount();
    expect(container.querySelector('[data-server="linear"]')).not.toBeNull();
    setCapabilitiesForTests({ extensions: { mcp: false } });
    await flush();
    expect(container.querySelector('[data-server="linear"]')).toBeNull();
    expect(Array.from(container.querySelectorAll("button")).some((b) => b.textContent === "Remove")).toBe(false);
  });

  it("hides cached rows when a later capability read fails", async () => {
    const container = await mount();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 500 })));
    await loadCapabilities().catch(() => undefined);
    await flush();
    expect(container.textContent).toContain("Retry");
    expect(container.querySelector('[data-server="linear"]')).toBeNull();
  });

  it("retries gateway discovery without reading the local catalog", async () => {
    m.gatewayParam = "missing";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 500 })));
    await loadCapabilities().catch(() => undefined);
    const container = await mount();
    expect(container.textContent).toContain("Linked gateways are not available on this gateway.");
    const reads = vi.mocked(fetchGatewayList).mock.calls.length;
    click(container, "Retry");
    await flush();
    expect(fetchGatewayList).toHaveBeenCalledTimes(reads + 1);
    expect(m.fetchMcpCatalog).not.toHaveBeenCalled();
  });

  it("opens Visibility help on hover, focus and tap and closes it with Escape", async () => {
    m.role = "superadmin";
    m.tab = "visibility";
    setCapabilitiesForTests({ multiUser: true, extensions: {} });
    m.fetchAdminTopExtensions.mockResolvedValue({
      mcp: [], extensions: [], system: { mcp: [], extensions: [] },
      candidates: { extensions: [], mcp: [
        { url: "https://one.test/mcp", displayName: "One", agentCount: 6, source: { shared: true, agents: [] } },
        { url: "https://two.test/mcp", displayName: "Two", agentCount: 1, source: { shared: false, agents: ["Pom"] } },
      ] },
    });
    const container = await mount();
    expect(container.textContent).toContain("Shared · used by 6 agents");
    expect(container.textContent).toContain("Pom's mcp.json · used by 1 agent");
    expect(m.fetchMcpCatalog).not.toHaveBeenCalled();
    const help = getByRole(container, "button", { name: "What these mean" });
    fireEvent.mouseEnter(help.parentElement!);
    expect(getByRole(container, "tooltip").textContent).toContain("Shared servers, plus HTTP servers in each agent's mcp.json.");
    fireEvent.mouseLeave(help.parentElement!);
    expect(queryByRole(container, "tooltip")).toBeNull();
    help.focus();
    expect(getByRole(container, "tooltip")).toBeTruthy();
    fireEvent.keyDown(help, { key: "Escape" });
    expect(queryByRole(container, "tooltip")).toBeNull();
    fireEvent.click(help);
    expect(getByRole(container, "tooltip")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(queryByRole(container, "tooltip")).toBeNull();
  });

  it("opens the Add MCP server dialog with the URL focused and closes it with Escape, Cancel or backdrop", async () => {
    const container = await mount();
    expect(queryByRole(container, "textbox", { name: "Server URL" })).toBeNull();
    const open = () => {
      getByRole(container, "button", { name: "Add server" }).click();
      return getByRole(container, "dialog", { name: "Add MCP server" });
    };
    const dialog = open();
    expect(container.textContent).toContain("MCP servers every agent on this computer can enable. Connect each one from the agent's page.");
    expect(dialog.textContent).toContain("Every agent on this computer can turn it on. Connect it from the agent's page.");
    await flush();
    expect(document.activeElement).toBe(getByRole(dialog, "textbox", { name: "Server URL" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(queryByRole(container, "dialog")).toBeNull();
    getByRole(open(), "button", { name: "Cancel" }).click();
    expect(queryByRole(container, "dialog")).toBeNull();
    fireEvent.click(open().parentElement!);
    expect(queryByRole(container, "dialog")).toBeNull();
  });

  it("adds from the empty state, stays open while saving, then closes and loads the new list", async () => {
    const container = await mount([]);
    const empty = Array.from(container.querySelectorAll("p")).find((item) => item.textContent === "No shared MCP servers yet.")!;
    getByRole(empty.parentElement!, "button", { name: "Add server" }).click();
    const dialog = getByRole(container, "dialog", { name: "Add MCP server" });
    const url = getByRole<HTMLInputElement>(dialog, "textbox", { name: "Server URL" });
    type(url, "https://x.test/mcp");
    type(getByRole<HTMLInputElement>(dialog, "textbox", { name: /^Name/ }), "X");
    const save = Promise.withResolvers<object>();
    m.addMcpCatalogServer.mockReturnValueOnce(save.promise);
    m.fetchMcpCatalog.mockResolvedValueOnce([{ name: "x", url: "https://x.test/mcp", displayName: "X" }]);
    getByRole(dialog, "button", { name: "Add server" }).click();
    expect(m.addMcpCatalogServer).toHaveBeenCalledWith({ url: "https://x.test/mcp", displayName: "X", description: "" }, undefined);
    url.blur();
    fireEvent.keyDown(document.body, { key: "Tab" });
    expect(document.activeElement).toBe(url);
    fireEvent.keyDown(url, { key: "Escape" });
    fireEvent.click(dialog.parentElement!);
    expect(getByRole(container, "dialog")).toBe(dialog);
    save.resolve({});
    await flush();
    expect(queryByRole(container, "dialog")).toBeNull();
    expect(container.textContent).toContain("1 shared server");
    expect(container.textContent).toContain("https://x.test/mcp");
    getByRole(container, "button", { name: "Add server" }).click();
    expect(getByRole<HTMLInputElement>(container, "textbox", { name: "Server URL" }).value).toBe("");
  });

  it("lists, edits and removes catalog servers", async () => {
    const container = await mount();
    expect(container.textContent).toContain("Linear");
    expect(container.textContent).toContain("https://mcp.linear.app/mcp");
    expect(container.textContent).toContain("Issues");

    m.updateMcpCatalogServer.mockResolvedValue({ name: "linear", url: "https://mcp.linear.app/mcp", displayName: "Lin", description: "Issues" });
    click(container, "Edit");
    expect(Array.from(container.querySelectorAll("button")).some((button) => button.textContent === "Refresh icon")).toBe(false);
    type(container.querySelector<HTMLInputElement>('[aria-label="Name for linear"]')!, "Lin");
    click(container, "Save");
    await flush();
    expect(m.updateMcpCatalogServer).toHaveBeenCalledWith("linear", { displayName: "Lin", description: "Issues" }, undefined);
    expect(container.textContent).toContain("Lin");

    m.removeMcpCatalogServer.mockResolvedValue(undefined);
    click(container, "Remove");
    expect(Array.from(container.querySelectorAll("button")).some((button) => button.textContent === "Refresh icon")).toBe(false);
    expect(m.removeMcpCatalogServer).not.toHaveBeenCalled();
    click(container, "Confirm remove");
    await flush();
    expect(m.removeMcpCatalogServer).toHaveBeenCalledWith("linear", undefined);
    expect(container.textContent).toContain("No shared MCP servers yet.");
  });

  it("refreshes a catalog row icon with inline feedback", async () => {
    const container = await mount();
    const refresh = Promise.withResolvers<{ status: string; server: object }>();
    m.refreshMcpCatalogIcon.mockReturnValue(refresh.promise);
    click(container, "Refresh icon");
    expect(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Refreshing…")?.disabled).toBe(true);
    refresh.resolve({ status: "updated", server: { name: "linear", url: "https://mcp.linear.app/mcp", iconUrl: "https://linear.test/new.png" } });
    await flush();
    expect(m.refreshMcpCatalogIcon).toHaveBeenCalledWith("linear", undefined);
    expect(container.querySelector('[data-server="linear"] [role="status"]')?.textContent).toBe("Icon updated");
    expect(container.querySelector('[data-server="linear"] img')?.getAttribute("src")).toBe("https://linear.test/new.png");
  });

  it.each([
    ["unchanged", "No new icon found; kept the current one"],
    ["not_connected", "This server needs sign-in; its own icon is captured the next time an agent connects."],
  ])("shows the %s result and replaces the returned row icon", async (status, expected) => {
    const container = await mount();
    m.refreshMcpCatalogIcon.mockResolvedValue({ status, server: { name: "linear", url: "https://mcp.linear.app/mcp", iconUrl: "https://linear.test/favicon.png" } });
    click(container, "Refresh icon");
    await flush();
    expect(container.querySelector('[data-server="linear"] [role="status"]')?.textContent).toBe(expected);
    expect(container.querySelector('[data-server="linear"] img')?.getAttribute("src")).toBe("https://linear.test/favicon.png");
  });

  it.each([
    [{ status: "unreachable", error: "MCP server status timed out" }],
    [{ status: "unchanged", error: "MCP server status timed out" }],
  ])("reports a timed-out refresh as a row error, never as no new icon (%o)", async (response) => {
    const container = await mount();
    m.refreshMcpCatalogIcon.mockResolvedValue({ ...response, server: { name: "linear", url: "https://mcp.linear.app/mcp" } });
    click(container, "Refresh icon");
    await flush();
    expect(container.querySelector('[data-server="linear"] [role="alert"]')?.textContent).toContain("MCP server status timed out");
    expect(container.textContent).not.toContain("No new icon found");
  });

  it("reports a failed icon save as a row error, never as updated", async () => {
    const container = await mount();
    m.refreshMcpCatalogIcon.mockResolvedValue({ status: "save_failed", error: "disk full", server: { name: "linear", url: "https://mcp.linear.app/mcp" } });
    click(container, "Refresh icon");
    await flush();
    expect(container.querySelector('[data-server="linear"] [role="alert"]')?.textContent).toContain("Couldn't save the new icon: disk full");
    expect(container.textContent).not.toContain("Icon updated");
  });

  it("reports a refresh error on its row and allows retry", async () => {
    const container = await mount();
    m.refreshMcpCatalogIcon.mockRejectedValue(new Error("Icon lookup timed out"));
    click(container, "Refresh icon");
    await flush();
    expect(container.querySelector('[data-server="linear"] [role="alert"]')?.textContent).toBe("Icon lookup timed out");
    expect(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Refresh icon")?.disabled).toBe(false);
  });

  it("keeps the dialog open with the add error and preserves the draft", async () => {
    const container = await mount();
    m.addMcpCatalogServer.mockRejectedValueOnce(new Error("Superadmin access required"));
    getByRole(container, "button", { name: "Add server" }).click();
    const dialog = getByRole(container, "dialog", { name: "Add MCP server" });
    const url = getByRole<HTMLInputElement>(dialog, "textbox", { name: "Server URL" });
    type(url, "https://x.test/mcp");
    getByRole(dialog, "button", { name: "Add server" }).click();
    await flush();
    expect(getByRole(dialog, "alert").textContent).toContain("Superadmin access required");
    expect(url.value).toBe("https://x.test/mcp");
    expect(getByRole<HTMLButtonElement>(dialog, "button", { name: "Add server" }).disabled).toBe(false);
  });

  it("shows neutral text and no form or catalog read when the mcp extension is off", async () => {
    setCapabilitiesForTests({ extensions: {} });
    const container = await mount();
    expect(m.fetchMcpCatalog).not.toHaveBeenCalled();
    expect(container.querySelector('[role="status"]')?.textContent).toBe("The MCP extension is not installed on this gateway.");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[aria-label="Server URL"]')).toBeNull();
  });

  it("shows no form and reads no catalog while the capabilities are not known", async () => {
    m.sessionPending = true;
    const container = await mount();
    expect(m.fetchMcpCatalog).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-label="Server URL"]')).toBeNull();
  });
});
