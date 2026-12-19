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
