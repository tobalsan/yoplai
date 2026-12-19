import { expect, test } from "vitest";
import type { ExtensionCatalogEntry } from "../../api/extensions";
import { deriveAgentExtensions } from "./agent-extensions";
import { EMPTY_TOP_EXTENSIONS } from "../../api/top-extensions";

test("an enabled MCP with expired credentials needs reconnection before it can show as a row", () => {
  const panel = deriveAgentExtensions({
    agentId: "pif",
    gateway: undefined,
    catalog: [],
    mcp: { canConfigureTeam: true, servers: [{
      name: "atlas", title: "Atlas MCP", type: "http", auth: "oauth",
      state: "needs_reconnect", personalState: "needs_reconnect", readOnly: false,
    }] },
    top: EMPTY_TOP_EXTENSIONS,
  });
  expect(panel.rows).toEqual([]);
  expect(panel.onCount).toBe(0);
  expect(panel.attention).toBe("Atlas MCP needs you to reconnect");
  expect(panel.notices).toEqual([expect.objectContaining({
    message: "Atlas MCP needs you to reconnect.",
    label: "Reconnect",
    href: "/agents/pif/mcp-servers/atlas",
  })]);
});

function extension(id: string, displayName: string, overrides: Partial<ExtensionCatalogEntry> = {}): ExtensionCatalogEntry {
  return {
    id, displayName, description: "Search and retrieval", enabled: true, configured: true,
    builtIn: false, configurable: true, missingConfig: [], managedAtRoot: false, configJsonSchema: null,
    requiredSecrets: [], advancedConfigFields: [], configValues: {}, configRoutePath: null,
    oauth: null, tier: "auto-form", ...overrides,
  };
}

test("filters and orders the catalog, preserving configured off rows and describing missing settings", () => {
  const panel = deriveAgentExtensions({
    agentId: "pif@studio",
    gateway: "studio",
    requester: { ready: true, unknown: false, multiUser: true, isSuperadmin: false,
      isExtensionEnabled: (id) => ["amber", "scheduler", "webhooks"].includes(id) },
    catalog: [
      extension("echo", "Echo", { enabled: false }),
      extension("amber", "Amber", { tier: "bespoke-route", configRoutePath: "/agents/pif/amber", configured: false, canConfigureTeam: false }),
      extension("cedar", "Cedar", { enabled: false, requiredSecrets: ["key"], configValues: { key: "present" } }),
      extension("grove", "Grove", { managedAtRoot: true }),
      extension("system", "Admin tools"),
      extension("webhooks", "Webhooks"),
    ],
    mcp: { canConfigureTeam: true, servers: [
      { name: "atlas", title: "Atlas MCP", url: "https://atlas.example/mcp", type: "http", auth: "oauth",
        state: "connected", teamState: "connected", readOnly: false, shared: true, enabled: true },
      { name: "hidden", title: "Hidden", type: "stdio", auth: "stdio", state: "disconnected", readOnly: true, shared: true, enabled: false },
    ] },
    top: { extensions: ["grove"], mcp: [], system: { extensions: ["system"], mcp: [] } },
  });
  expect(panel.notices).toEqual([]);
  expect(panel.onCount).toBe(5);
  expect(panel.rows.map(({ name, status }) => [name, status])).toEqual([
    ["Grove", "Search and retrieval"], ["Amber", "Needs configuration"], ["Atlas MCP", "https://atlas.example/mcp"],
    ["Cedar", "Off"], ["Scheduler", "Runs scheduled jobs"], ["Webhooks", "Search and retrieval"],
  ]);
  expect(panel.rows[0].toggle?.disabled).toBe("Configured in agent.yaml — edit the file to change.");
  expect(panel.rows[1]).toMatchObject({ href: "/agents/pif%40studio/amber", toggle: { disabled: "Ask an agent manager" } });
  expect(panel.rows[2].href).toBe("/agents/pif%40studio/mcp-servers/atlas");
  expect(panel.rows.slice(-2).map((row) => row.toggle)).toEqual([undefined, undefined]);
});

test("shows system items and counts account notices for a superadmin", () => {
  const catalog = [
    extension("system", "Audit trail"),
    extension("atlas", "Atlas", { oauth: { provider: "atlas", scopes: [] } }),
    extension("cedar", "Cedar", { oauth: { provider: "cedar", scopes: [] } }),
  ];
  const panel = deriveAgentExtensions({
    agentId: "pif",
    gateway: undefined,
    catalog,
    requester: { ready: true, unknown: false, multiUser: true, isSuperadmin: true, isExtensionEnabled: () => false },
    top: { ...EMPTY_TOP_EXTENSIONS, system: { extensions: ["system"], mcp: [] } },
  });
  expect(panel.rows.map((row) => row.name)).toEqual(["Audit trail"]);
  expect(panel.onCount).toBe(1);
  expect(panel.notices.map((notice) => notice.href)).toEqual(["/agents/pif/extensions/atlas", "/agents/pif/extensions/cedar"]);
  expect(panel.attention).toBe("2 extensions need your account");
});

test("offers unused extensions and shared servers in Top order with gateway permissions", () => {
  const panel = deriveAgentExtensions({
    agentId: "pif",
    gateway: undefined,
    requester: { ready: true, unknown: false, multiUser: true, isSuperadmin: false,
      isExtensionEnabled: (id) => id === "workbench" },
    catalog: [
      extension("mcp", "MCP", { enabled: false }),
      extension("webhooks", "Webhooks", { enabled: false }),
      extension("audit", "Audit", { enabled: false }),
      extension("active", "Active"),
      extension("configured", "Configured", { enabled: false, requiredSecrets: ["key"], configValues: { key: true } }),
      extension("grove", "Grove", { enabled: false, tier: "toggle-only", managedAtRoot: true }),
      extension("birch", "birch", { enabled: false, tier: "toggle-only", oauth: { provider: "birch", scopes: [] } }),
      extension("workbench", "Workbench", { enabled: false, tier: "bespoke-route", configRoutePath: "/agents/pif/workbench" }),
    ],
    mcp: { canConfigureTeam: false, servers: [{
      name: "atlas", title: "Atlas MCP", url: "https://atlas.example/mcp", type: "http", auth: "none",
      state: "disconnected", readOnly: false, shared: true, enabled: false,
    }] },
    top: { extensions: ["workbench"], mcp: [], system: { extensions: ["audit"], mcp: [] } },
  });
  expect(panel.addable).toMatchObject([
    { name: "Workbench", mode: "bespoke", href: "/agents/pif/workbench" },
    { name: "Atlas MCP", mode: "in-place", description: "https://atlas.example/mcp", disabled: "Ask an agent manager" },
    { name: "birch", mode: "setup" },
    { name: "Grove", mode: "in-place", disabled: "Configured in agent.yaml — edit the file to change." },
  ]);
});
