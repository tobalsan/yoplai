// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "solid-js/web";

const { fetchMcpServersMock, fetchMcpServerConfigMock, saveMcpServerConfigMock } = vi.hoisted(() => ({
  fetchMcpServersMock: vi.fn(),
  fetchMcpServerConfigMock: vi.fn(),
  saveMcpServerConfigMock: vi.fn(),
}));

vi.mock("../api/mcp-servers", async () => ({
  iconRefreshOutcome: vi.fn(),
  refreshMcpServerIcon: vi.fn(),
  cachedMcpServers: () => undefined,
  mcpDisplayName: (name: string, title?: string) => title || name.charAt(0).toUpperCase() + name.slice(1),
  fetchMcpServersFast: fetchMcpServersMock,
  fetchMcpServer: fetchMcpServersMock,
  fetchMcpServerConfig: fetchMcpServerConfigMock,
  saveMcpServerConfig: saveMcpServerConfigMock,
  removeMcpServer: vi.fn(),
  saveMcpServerLabel: vi.fn(),
  setSharedMcpServer: vi.fn(),
  disconnectMcpServer: vi.fn(),
}));
vi.mock("../auth/client", () => ({ useSession: () => () => ({ isPending: false, data: { user: { id: "u" } } }) }));
vi.mock("@solidjs/router", () => ({
  A: (props: { href: string; children: unknown }) => <a href={props.href}>{String(props.children)}</a>,
  useParams: () => ({ agentId: "scribe", serverName: "slack" }),
  useNavigate: () => vi.fn(),
}));

import { McpServerDetails } from "./McpServerDetails";
import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../lib/capabilities";

const REDIRECT = "https://gw.test/api/mcp/oauth/callback";
const MASK = "••••••••";
let container: HTMLElement;
let dispose: () => void;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const button = (label: string) => Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((item) => item.textContent?.trim() === label)!;
const toggle = () => button("Configure OAuth app");
const type = (input: HTMLInputElement, value: string) => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };
const clientInput = () => container.querySelector<HTMLInputElement>('input[type="text"]')!;

const list = (overrides: Record<string, unknown> = {}, canConfigureTeam: boolean | null = true) => ({
  ...(canConfigureTeam === null ? {} : { canConfigureTeam }),
  servers: [{ name: "slack", type: "http", url: "https://slack.test/mcp", auth: "oauth", state: "disconnected", teamState: "disconnected", readOnly: false, ...overrides }],
});
const configView = (oauth: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) => ({
  name: "slack", type: "http", editable: true, oauthRedirectUri: REDIRECT,
  config: { url: "https://slack.test/mcp", yoplaiManaged: true, ...(oauth ? { oauth } : {}) }, ...extra,
});

async function mount() {
  dispose = render(() => <McpServerDetails />, container);
  await tick(); await tick(); await tick();
}

beforeEach(() => {
  vi.resetAllMocks();
  setCapabilitiesForTests({ multiUser: false });
  fetchMcpServersMock.mockResolvedValue(list());
  fetchMcpServerConfigMock.mockResolvedValue(configView({ clientId: "cid-1", clientSecret: MASK, scopes: ["chat:write"] }));
  container = document.createElement("div");
  document.body.appendChild(container);
});
afterEach(() => { dispose?.(); container.remove(); resetCapabilitiesForTests(); });

describe("Configure OAuth app section", () => {
  it("describes the OAuth app as the agent's sign-in on single-user gateways", async () => {
    await mount();
    toggle().click();
    expect(container.textContent).toContain("This agent signs in to Slack through this app.");
    expect(container.textContent).not.toContain("Changes apply to everyone");
  });

  it("is a collapsed disclosure button below the connection card", async () => {
    setCapabilitiesForTests({ multiUser: true });
    await mount();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    const panel = container.querySelector<HTMLElement>(`#${toggle().getAttribute("aria-controls")}`)!;
    expect(panel.hidden).toBe(true);
    toggle().click();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(panel.hidden).toBe(false);
    expect(panel.textContent).toContain("Slack signs people in through this app. Changes apply to everyone on this agent.");
    expect(panel.textContent).toContain(REDIRECT);
    expect(clientInput().value).toBe("cid-1");
    expect(panel.textContent).toContain(MASK);
    expect(container.textContent).not.toContain("shh");
  });

  it.each([
    ["a plain member", () => fetchMcpServersMock.mockResolvedValue(list({}, false))],
    ["permissions that did not load", () => fetchMcpServersMock.mockResolvedValue(list({}, null))],
    ["a shared server", () => fetchMcpServersMock.mockResolvedValue(list({ shared: true, enabled: true }))],
    ["a DCR server without a saved client ID", () => fetchMcpServerConfigMock.mockResolvedValue(configView(undefined))],
    ["an older extension without the redirect URL", () => fetchMcpServerConfigMock.mockResolvedValue(configView({ clientId: "cid-1" }, { oauthRedirectUri: undefined }))],
    ["a server list still loading", () => fetchMcpServersMock.mockReturnValue(new Promise(() => {}))],
    ["a failed server list read", () => fetchMcpServersMock.mockRejectedValue(new Error("boom"))],
    ["a failed config read", () => fetchMcpServerConfigMock.mockRejectedValue(new Error("boom"))],
  ])("is hidden for %s", async (_name, arrange) => {
    arrange();
    await mount();
    expect(container.textContent).not.toContain("Configure OAuth app");
  });

  it("enables Save and Discard only on a change, and warns about a new client ID", async () => {
    setCapabilitiesForTests({ multiUser: true });
    await mount();
    toggle().click();
    expect(button("Save").disabled).toBe(true);
    expect(button("Discard").disabled).toBe(true);
    type(clientInput(), "cid-2");
    expect(button("Save").disabled).toBe(false);
    expect(container.textContent).toContain("A new client ID signs everyone out of Slack on this agent. Each person reconnects once.");
    type(clientInput(), "  ");
    expect(button("Save").disabled).toBe(true);
    button("Discard").click();
    expect(clientInput().value).toBe("cid-1");
    expect(container.textContent).not.toContain("A new client ID signs everyone out");
  });

  it("keeps unsaved edits through collapse and reopen", async () => {
    await mount();
    toggle().click();
    type(clientInput(), "cid-2");
    button("Replace").click();
    type(container.querySelector<HTMLInputElement>('input[type="password"]')!, "new-secret");
    toggle().click();
    toggle().click();
    expect(clientInput().value).toBe("cid-2");
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("new-secret");
  });

  it.each([
    ["keeps the mask when only the client ID changes", async () => { type(clientInput(), " cid-2 "); }, { clientId: "cid-2", clientSecret: MASK, scopes: ["chat:write"] }],
    ["sends a replaced secret", async () => { button("Replace").click(); type(container.querySelector<HTMLInputElement>('input[type="password"]')!, "s3cret-new"); }, { clientId: "cid-1", clientSecret: "s3cret-new", scopes: ["chat:write"] }],
    ["omits the secret once removed", async () => { button("Remove").click(); }, { clientId: "cid-1", scopes: ["chat:write"] }],
  ])("%s", async (_name, act, oauth) => {
    await mount();
    toggle().click();
    await act();
    saveMcpServerConfigMock.mockResolvedValue(configView({ clientId: "x" }));
    button("Save").click();
    await tick();
    expect(saveMcpServerConfigMock).toHaveBeenCalledWith("scribe", "slack", { url: "https://slack.test/mcp", yoplaiManaged: true, oauth }, undefined);
    await tick();
    expect(container.textContent).toContain("Saved");
    expect(fetchMcpServerConfigMock.mock.calls.length).toBeGreaterThan(1);
  });

  it("adds a secret when none is saved", async () => {
    fetchMcpServerConfigMock.mockResolvedValue(configView({ clientId: "cid-1" }));
    await mount();
    toggle().click();
    expect(container.textContent).toContain("Not set");
    expect(Array.from(container.querySelectorAll("button")).some((b) => b.textContent === "Remove")).toBe(false);
    button("Add").click();
    type(container.querySelector<HTMLInputElement>('input[type="password"]')!, "s3cret-new");
    saveMcpServerConfigMock.mockResolvedValue(configView({ clientId: "cid-1" }));
    button("Save").click();
    await tick();
    expect(saveMcpServerConfigMock.mock.calls[0]?.[2]).toMatchObject({ oauth: { clientId: "cid-1", clientSecret: "s3cret-new" } });
  });
});
