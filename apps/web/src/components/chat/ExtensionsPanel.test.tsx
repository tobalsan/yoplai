// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { createSignal } from "solid-js";
import { fireEvent, getByRole, queryByRole, waitFor } from "@testing-library/dom";
import { MemoryRouter, Route } from "@solidjs/router";
import { ExtensionsPanel } from "./ExtensionsPanel";
import { createAgentExtensions } from "./agent-extensions";
import type { Requester } from "../../lib/requester";

const requester: Requester = {
  gateway: "studio", ready: true, unknown: false, multiUser: false,
  localClis: false, enableCronMonitoring: false, retry: () => undefined,
  isStaff: false, isSuperadmin: false, isExtensionEnabled: () => false,
};
const ext = { id: "atlas", displayName: "Atlas", enabled: true, configured: true,
  description: "Search the catalog", tier: "toggle-only" };
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

test("a linked agent switch saves on its gateway and keeps a recently disabled row", async () => {
  const calls: unknown[] = [];
  let finish: ((response: Response) => void) | undefined;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      calls.push([path, JSON.parse(String(init.body))]);
      return new Promise<Response>((resolve) => { finish = resolve; });
    }
    return Response.json(path.endsWith("/top-extensions") ? { extensions: [], mcp: [], system: { extensions: [], mcp: [] } } : { extensions: [ext] });
  });
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <MemoryRouter><Route path="/" component={() => {
    const state = createAgentExtensions(() => "pif@studio", () => "studio", () => requester);
    return <ExtensionsPanel agentName="Pif" extensions={state} openPanel={() => undefined} />;
  }} /></MemoryRouter>, root);
  const control = await waitFor(() => getByRole(root, "switch", { name: "Atlas" }));
  fireEvent.click(control);
  await waitFor(() => expect(calls).toEqual([
    ["/api/relay/gateways/studio/api/agents/pif%40studio/extensions/atlas", { enabled: false }],
  ]));
  const pending = getByRole(root, "switch", { name: "Atlas" });
  expect(pending.getAttribute("aria-checked")).toBe("false");
  expect(pending.getAttribute("aria-busy")).toBe("true");
  finish?.(Response.json({ extensions: [{ ...ext, enabled: false }] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await waitFor(() => expect(getByRole(root, "switch", { name: "Atlas" }).hasAttribute("disabled")).toBe(false));
  expect(root.textContent).toContain("Off");

  fireEvent.click(getByRole(root, "switch", { name: "Atlas" }));
  await waitFor(() => expect(calls[1]).toEqual([
    "/api/relay/gateways/studio/api/agents/pif%40studio/extensions/atlas", { enabled: true },
  ]));
  finish?.(new Response("Incomplete settings", { status: 422 }));
  await waitFor(() => expect(getByRole(root, "alert").textContent).toMatch(/Couldn't turn Atlas on:/));
  expect(getByRole(root, "switch", { name: "Atlas" }).getAttribute("aria-checked")).toBe("false");

  fireEvent.click(getByRole(root, "switch", { name: "Atlas" }));
  await waitFor(() => expect(calls).toHaveLength(3));
  finish?.(Response.json({ extensions: [ext] }));
  await waitFor(() => expect(getByRole(root, "switch", { name: "Atlas" }).hasAttribute("disabled")).toBe(false));
  expect(getByRole(root, "switch", { name: "Atlas" }).getAttribute("aria-checked")).toBe("true");
});

test("a pending save does not delay a newly selected agent or overwrite its panel", async () => {
  let finish: ((response: Response) => void) | undefined;
  const [agent, selectAgent] = createSignal("pif");
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return new Promise<Response>((resolve) => { finish = resolve; });
    if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [], system: { extensions: [], mcp: [] } });
    return Response.json({ extensions: [path.includes("/pif/") ? ext : { ...ext, id: "grove", displayName: "Grove" }] });
  });
  vi.stubGlobal("fetch", fetcher);
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <MemoryRouter><Route path="/" component={() => {
    const state = createAgentExtensions(agent, () => undefined, () => ({ ...requester, gateway: undefined }));
    return <ExtensionsPanel agentName={agent()} extensions={state} openPanel={() => undefined} />;
  }} /></MemoryRouter>, root);
  fireEvent.click(await waitFor(() => getByRole(root, "switch", { name: "Atlas" })));
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  selectAgent("ash");
  await waitFor(() => expect(getByRole(root, "switch", { name: "Grove" }).getAttribute("aria-checked")).toBe("true"));
  finish?.(Response.json({ extensions: [{ ...ext, enabled: false }] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await waitFor(() => expect(getByRole(root, "switch", { name: "Grove" }).getAttribute("aria-checked")).toBe("true"));
  expect(getByRole(root, "heading", { name: "On for ash" })).toBeTruthy();
});

test("uses the shared MCP route and opens registered panels or their existing pages", async () => {
  const calls: unknown[] = [];
  const server = { name: "atlas", title: "Atlas MCP", shared: true, enabled: true, auth: "none", type: "http" };
  const top = { extensions: [], mcp: [], system: { extensions: [], mcp: [] } };
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      calls.push([path, JSON.parse(String(init.body))]);
      return Response.json({ server: { ...server, enabled: false } });
    }
    if (path.endsWith("/top-extensions")) return Response.json(top);
    if (path.includes("/api/mcp/servers?")) return Response.json({ servers: [server], canConfigureTeam: true });
    return Response.json({ extensions: [{ ...ext, id: "webhooks", displayName: "Webhooks" }] });
  });
  const root = document.createElement("div");
  document.body.append(root);
  const open = vi.fn();
  const [registered, register] = createSignal(false);
  dispose = render(() => <MemoryRouter><Route path="/" component={() => {
    const state = createAgentExtensions(() => "pif@studio", () => "studio", () => ({
      ...requester, isExtensionEnabled: (id) => ["mcp", "scheduler", "webhooks"].includes(id),
    }));
    return <ExtensionsPanel agentName="Pif" extensions={state} hasPanel={() => registered()} openPanel={open} />;
  }} /></MemoryRouter>, root);
  const control = await waitFor(() => getByRole(root, "switch", { name: "Atlas MCP" }));
  expect(getByRole(root, "link", { name: "Configure Atlas MCP" }).getAttribute("href")).toBe("/agents/pif%40studio/mcp-servers/atlas");
  expect(getByRole(root, "link", { name: "Open Scheduler" }).getAttribute("href")).toBe("/agents/pif%40studio/edit?tab=schedules");
  expect(getByRole(root, "link", { name: "Open Webhooks" }).getAttribute("href")).toBe("/agents/pif%40studio/extensions/webhooks");
  expect(queryByRole(root, "switch", { name: "Webhooks" })).toBeNull();
  register(true);
  fireEvent.click(getByRole(root, "button", { name: "Open Scheduler" }));
  fireEvent.click(getByRole(root, "button", { name: "Open Webhooks" }));
  expect(open.mock.calls).toEqual([["jobs"], ["webhooks"]]);
  fireEvent.click(control);
  await waitFor(() => expect(control.hasAttribute("disabled")).toBe(false));
  expect(calls).toEqual([["/api/relay/gateways/studio/api/mcp/servers/shared?agent=pif%40studio&server=atlas", { enabled: false }]]);
  expect(control.getAttribute("aria-checked")).toBe("false");
});

test("retries a failed catalog load and then shows the empty state", async () => {
  let failed = false;
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [], system: { extensions: [], mcp: [] } });
    if (!failed) {
      failed = true;
      return new Response(null, { status: 503 });
    }
    return Response.json({ extensions: [] });
  });
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <MemoryRouter><Route path="/" component={() => {
    const state = createAgentExtensions(() => "pif", () => undefined, () => ({ ...requester, gateway: undefined }));
    return <ExtensionsPanel agentName="Pif" extensions={state} openPanel={() => undefined} />;
  }} /></MemoryRouter>, root);
  expect(getByRole(root, "status").textContent).toBe("Loading extensions…");
  const retry = await waitFor(() => getByRole(root, "button", { name: "Try again" }));
  expect(getByRole(root, "alert").textContent).toBe("Could not load extensions.");
  fireEvent.click(retry);
  await waitFor(() => expect(root.textContent).toContain("No extensions are on for Pif yet."));
});

test.each([undefined, "studio"])("adds a shared server and a toggle extension on gateway %s", async (gateway) => {
  const agentId = gateway ? "pif@studio" : "pif";
  const prefix = gateway ? "/api/relay/gateways/studio" : "";
  const server = { name: "cedar", title: "Cedar MCP", shared: true, enabled: false, auth: "none", type: "http" };
  const writes: unknown[] = [];
  let finish: ((response: Response) => void) | undefined;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      writes.push([path, JSON.parse(String(init.body))]);
      return Response.json({ server: { ...server, enabled: true } });
    }
    if (init?.method === "PATCH") {
      writes.push([path, JSON.parse(String(init.body))]);
      return new Promise<Response>((resolve) => { finish = resolve; });
    }
    if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [], system: { extensions: [], mcp: [] } });
    if (path.includes("/api/mcp/servers?")) return Response.json({ servers: [server], canConfigureTeam: true });
    return Response.json({ extensions: [{ ...ext, enabled: false }] });
  });
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <MemoryRouter><Route path="/" component={() => {
    const state = createAgentExtensions(() => agentId, () => gateway, () => ({
      ...requester, gateway, isExtensionEnabled: (id) => id === "mcp",
    }));
    return <ExtensionsPanel agentName="Pif" extensions={state} openPanel={() => undefined} />;
  }} /></MemoryRouter>, root);
  fireEvent.click(await waitFor(() => getByRole(root, "button", { name: "Add Cedar MCP" })));
  await waitFor(() => expect(getByRole(root, "switch", { name: "Cedar MCP" }).getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(getByRole(root, "button", { name: "Add Atlas" }));
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  expect(getByRole(root, "button", { name: "Adding Atlas…" }).hasAttribute("disabled")).toBe(true);
  finish?.(new Response("Unavailable", { status: 503 }));
  await waitFor(() => expect(getByRole(root, "alert").textContent).toContain("Couldn't add Atlas:"));
  expect(getByRole(root, "button", { name: "Add Atlas" }).hasAttribute("disabled")).toBe(false);
  fireEvent.click(getByRole(root, "button", { name: "Add Atlas" }));
  await waitFor(() => expect(writes).toEqual([
    [prefix + "/api/mcp/servers/shared?agent=" + encodeURIComponent(agentId) + "&server=cedar", { enabled: true }],
    [prefix + "/api/agents/" + encodeURIComponent(agentId) + "/extensions/atlas", { enabled: true }],
    [prefix + "/api/agents/" + encodeURIComponent(agentId) + "/extensions/atlas", { enabled: true }],
  ]));
  finish?.(Response.json({ extensions: [ext] }));
  await waitFor(() => expect(getByRole(root, "switch", { name: "Atlas" }).getAttribute("aria-checked")).toBe("true"));
  expect(queryByRole(root, "button", { name: "Add Atlas" })).toBeNull();
  expect(root.textContent).toContain("Nothing else to add to Pif.");
});

test.each([undefined, "studio"])("connects an account notice in a popup on gateway %s", async (gateway) => {
  const agentId = gateway ? "pif@studio" : "pif";
  const providerUrl = "https://accounts.example/authorize";
  const popup = { location: { href: "" }, closed: false, close: vi.fn() };
  const open = vi.spyOn(window, "open").mockReturnValueOnce(null).mockImplementation(() => popup as unknown as Window);
  const remoteStart = vi.fn();
  const statusRead = vi.fn();
  const oauth = { ...ext, oauth: { provider: "atlas", scopes: ["team.read"], personalScopes: ["own.read"] } };
  let connected = false;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/relay/oauth/start") {
      remoteStart(JSON.parse(String(init?.body)));
      return Response.json({ authorizationUrl: providerUrl });
    }
    if (path.includes("/api/oauth/atlas/status")) {
      statusRead(path);
      if (popup.location.href) connected = true;
      return Response.json({ connected, provider: "atlas", scopes: ["own.read"] });
    }
    if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [], system: { extensions: [], mcp: [] } });
    return Response.json({ extensions: [{ ...oauth, oauthConnected: connected }] });
  });
  const root = document.createElement("div");
  document.body.append(root);
  try {
    dispose = render(() => <MemoryRouter><Route path="/" component={() => {
      const state = createAgentExtensions(() => agentId, () => gateway, () => ({
        ...requester, gateway, multiUser: true, isSuperadmin: true, user: { id: "ada" },
      }));
      return <ExtensionsPanel agentName="Pif" extensions={state} openPanel={() => undefined} />;
    }} /></MemoryRouter>, root);
    const connect = await waitFor(() => getByRole(root, "button", { name: "Connect" }));
    fireEvent.click(connect);
    expect(getByRole(root, "alert").textContent).toContain("The browser blocked the sign-in window.");
    fireEvent.click(getByRole(root, "button", { name: "Connect" }));
    expect(getByRole(root, "button", { name: "Waiting for sign-in…" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(getByRole(root, "button", { name: "Cancel" }));
    expect(popup.close).toHaveBeenCalledTimes(1);
    fireEvent.click(getByRole(root, "button", { name: "Connect" }));
    await waitFor(() => expect(getByRole(root, "link", { name: "Configure Atlas" })).toBeTruthy());
    expect(open).toHaveBeenCalledTimes(3);
    expect(statusRead).toHaveBeenCalledWith(
      (gateway ? "/api/relay/gateways/studio" : "") + "/api/oauth/atlas/status?agent=" + encodeURIComponent(agentId) + "&scope=personal",
    );
    if (gateway) {
      expect(remoteStart).toHaveBeenCalledWith({ gateway: "studio", agentId: "pif@studio", scope: "personal", kind: "core", provider: "atlas", scopes: ["own.read"] });
      expect(popup.location.href).toBe(providerUrl);
    } else {
      expect(popup.location.href).toBe(window.location.origin + "/api/oauth/atlas/authorize?agent=pif&scopes=own.read&scope=personal");
    }
    expect(queryByRole(root, "button", { name: "Connect" })).toBeNull();
  } finally {
    open.mockRestore();
  }
});

test("keeps OAuth setup in the panel until Done, then shows the enabled extension", async () => {
  const popup = { location: { href: "" }, closed: false, close: vi.fn() };
  const open = vi.spyOn(window, "open").mockImplementation(() => popup as unknown as Window);
  let enabled = false;
  let enableAttempts = 0;
  let connected = false;
  const catalog = () => Response.json({ extensions: [{
    ...ext, enabled, oauthConnected: connected, oauth: { provider: "atlas", scopes: ["read"] },
  }] });
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path.includes("/api/oauth/atlas/status")) {
      if (popup.location.href) connected = true;
      return Response.json({ connected, provider: "atlas", scopes: ["read"] });
    }
    if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [], system: { extensions: [], mcp: [] } });
    if (path === "/api/agents/pif/extensions/atlas" && init?.method === "PATCH") {
      expect(JSON.parse(String(init.body))).toEqual({ enabled: true });
      if (++enableAttempts === 1) return new Response("Agent is temporarily read-only.", { status: 409 });
      enabled = true;
    }
    return catalog();
  });
  const root = document.createElement("div");
  document.body.append(root);
  try {
    dispose = render(() => <MemoryRouter><Route path="/" component={() => {
      const state = createAgentExtensions(() => "pif", () => undefined, () => ({ ...requester, gateway: undefined }));
      return <ExtensionsPanel agentName="Pif" extensions={state} openPanel={() => undefined} />;
    }} /></MemoryRouter>, root);
    fireEvent.click(await waitFor(() => getByRole(root, "button", { name: "Add Atlas" })));
    expect(getByRole(root, "heading", { name: "Add Atlas" })).toBeTruthy();
    expect(queryByRole(root, "button", { name: "Done" })).toBeNull();
    fireEvent.click(getByRole(root, "button", { name: "Back to extensions" }));
    fireEvent.click(await waitFor(() => getByRole(root, "button", { name: "Add Atlas" })));
    fireEvent.click(await waitFor(() => getByRole(root, "button", { name: "Connect Atlas" })));
    await waitFor(() => expect(getByRole(root, "alert").textContent).toContain("Failed to update extension"));
    expect(queryByRole(root, "button", { name: "Done" })).toBeNull();
    fireEvent.click(getByRole(root, "button", { name: "Refresh" }));
    const done = await waitFor(() => getByRole(root, "button", { name: "Done" }));
    expect(popup.location.href).toBe(window.location.origin + "/api/oauth/atlas/authorize?agent=pif&scopes=read&scope=team");
    expect(queryByRole(root, "heading", { name: "On for Pif" })).toBeNull();
    fireEvent.click(done);
    await waitFor(() => expect(getByRole(root, "link", { name: "Configure Atlas" })).toBeTruthy());
    expect(root.textContent).toContain("Nothing else to add to Pif.");
  } finally {
    open.mockRestore();
  }
});

test.each([false, true])("uses a popup for a local custom MCP server in multi-user mode %s", async (multiUser) => {
  const who = { ...requester, gateway: undefined, multiUser, isExtensionEnabled: (id: string) => id === "mcp" };
  const [requesterState, setRequester] = createSignal<Requester>(multiUser ? { ...who, ready: false } : who);
  const authorize = "https://accounts.example/custom";
  const popup = { location: { href: "" }, closed: false, close: vi.fn() };
  const open = vi.spyOn(window, "open").mockImplementation(() => popup as unknown as Window);
  const post = vi.fn();
  const server = { name: "cedar", title: "Cedar MCP", url: "https://cedar.example/mcp", auth: "oauth", type: "http" };
  let added = false;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/mcp/servers?agent=pif" && init?.method === "POST") {
      post(JSON.parse(String(init.body)));
      added = true;
      return Response.json({ server, authorizationUrl: authorize });
    }
    if (path.includes("/api/mcp/oauth/status")) return Response.json({ servers: [{ name: "cedar", state: "connected" }] });
    if (path.includes("/api/mcp/servers?")) return Response.json({
      canConfigureTeam: true, servers: added ? [{ ...server, teamState: "connected" }] : [],
    });
    if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [], system: { extensions: [], mcp: [] } });
    return Response.json({ extensions: [] });
  });
  const root = document.createElement("div");
  document.body.append(root);
  try {
    dispose = render(() => <MemoryRouter><Route path="/" component={() => {
      const state = createAgentExtensions(() => "pif", () => undefined, requesterState);
      return <ExtensionsPanel agentName="Pif" extensions={state} openPanel={() => undefined} />;
    }} /></MemoryRouter>, root);
    if (multiUser) setRequester({ ...who, user: { id: "ada" } });
    fireEvent.click(await waitFor(() => getByRole(root, "button", { name: "Add custom extension" })));
    const dialog = getByRole(document.body, "dialog", { name: "Add custom extension" });
    if (multiUser) expect((getByRole(dialog, "radio", { name: "Just me" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.input(getByRole(dialog, "textbox", { name: "MCP server URL" }), { target: { value: "https://cedar.example/mcp" } });
    fireEvent.click(getByRole(dialog, "button", { name: "Add and connect" }));
    await waitFor(() => expect(popup.location.href).toBe(authorize));
    expect(post).toHaveBeenCalledWith({ url: "https://cedar.example/mcp", credentialScope: multiUser ? "personal" : "team" });
    expect(queryByRole(document.body, "dialog")).toBeNull();
    await waitFor(() => expect(getByRole(root, "link", { name: "Configure Cedar MCP" })).toBeTruthy());
  } finally {
    open.mockRestore();
  }
});

test("reconnects an expired MCP account on a single-user gateway and refreshes the notice", async () => {
  const popup = { location: { href: "" }, closed: false, close: vi.fn() };
  const open = vi.spyOn(window, "open").mockImplementation(() => popup as unknown as Window);
  const read = vi.fn();
  let connected = false;
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.includes("/api/mcp/oauth/status")) {
      read(path);
      if (popup.location.href) connected = true;
      return Response.json({ servers: [{ name: "cedar", state: connected ? "connected" : "needs_reconnect" }] });
    }
    if (path.includes("/api/mcp/servers?")) return Response.json({
      canConfigureTeam: true, servers: [{
        name: "cedar", title: "Cedar MCP", url: "https://cedar.example/mcp", auth: "oauth", type: "http",
        teamState: connected ? "connected" : "needs_reconnect",
      }],
    });
    if (path.endsWith("/top-extensions")) return Response.json({ extensions: [], mcp: [], system: { extensions: [], mcp: [] } });
    return Response.json({ extensions: [] });
  });
  const root = document.createElement("div");
  document.body.append(root);
  try {
    dispose = render(() => <MemoryRouter><Route path="/" component={() => {
      const state = createAgentExtensions(() => "pif", () => undefined, () => ({
        ...requester, gateway: undefined, isExtensionEnabled: (id) => id === "mcp",
      }));
      return <ExtensionsPanel agentName="Pif" extensions={state} openPanel={() => undefined} />;
    }} /></MemoryRouter>, root);
    fireEvent.click(await waitFor(() => getByRole(root, "button", { name: "Reconnect" })));
    await waitFor(() => expect(getByRole(root, "link", { name: "Configure Cedar MCP" })).toBeTruthy());
    expect(read).toHaveBeenCalledWith("/api/mcp/oauth/status?agent=pif&scope=team");
    expect(popup.location.href).toBe(window.location.origin + "/api/mcp/oauth/authorize?agent=pif&server=cedar&scope=team");
    expect(queryByRole(root, "button", { name: "Reconnect" })).toBeNull();
  } finally {
    open.mockRestore();
  }
});
