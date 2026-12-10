import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, stat, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverExternalExtensions, GatewayConfigSchema, type AgentConfig } from "@yoplai/shared";
import {
  buildExtensionCatalog,
  resolveExtensionDefinition,
} from "./catalog.js";
import { getBuiltInExtensionRegistrations } from "./registry.js";
import { CredentialStore } from "../credentials/store.js";
import { getOAuthService } from "../oauth/service.js";

const require = createRequire(import.meta.url);
const zodUrl = pathToFileURL(require.resolve("zod")).href;

/** Write a valid external extension dir with an index.js under `root/id`. */
async function writeExternalExtension(
  root: string,
  id: string,
  body: {
    routePrefixes?: string;
    configSchema?: string;
    configJsonSchema?: string;
    requiredSecrets?: string;
    advancedConfigFields?: string;
    oauthHiddenFields?: string;
    configRoute?: string;
    oauth?: string;
    factory?: boolean;
    validateAgentConfig?: string;
  } = {}
): Promise<void> {
  const dir = path.join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ type: "module" })
  );
  await writeFile(
    path.join(dir, "index.js"),
    [
      `import { z } from ${JSON.stringify(zodUrl)};`,
      "export default {",
      `  id: ${JSON.stringify(id)},`,
      `  displayName: ${JSON.stringify(`Ext ${id}`)},`,
      `  description: ${JSON.stringify(`Extension ${id}`)},`,
      "  dependencies: [],",
      `  configSchema: ${body.configSchema ?? "z.object({})"},`,
      body.configJsonSchema
        ? `  configJsonSchema: ${body.configJsonSchema},`
        : "",
      body.requiredSecrets ? `  requiredSecrets: ${body.requiredSecrets},` : "",
      body.advancedConfigFields
        ? `  advancedConfigFields: ${body.advancedConfigFields},`
        : "",
      body.oauthHiddenFields ? `  oauthHiddenFields: ${body.oauthHiddenFields},` : "",
      body.configRoute ? `  configRoute: ${body.configRoute},` : "",
      body.oauth ? `  oauth: ${body.oauth},` : "",
      body.validateAgentConfig
        ? `  validateAgentConfig: ${body.validateAgentConfig},`
        : "",
      body.factory !== undefined ? `  factory: ${body.factory},` : "",
      `  routePrefixes: ${body.routePrefixes ?? "[]"},`,
      "  validateConfig: () => ({ valid: true, errors: [] }),",
      "  registerRoutes: () => undefined,",
      "  start: async () => undefined,",
      "  stop: async () => undefined,",
      "  capabilities: () => [],",
      "};",
    ]
      .filter(Boolean)
      .join("\n")
  );
}

function makeAgent(
  extensions?: Record<string, Record<string, unknown>>,
  rootConfig?: Record<string, unknown>
): AgentConfig {
  return GatewayConfigSchema.parse({
    version: 2,
    agents: [
      {
        id: "main",
        name: "Main",
        workspace: "~/agents/main",
        model: { provider: "anthropic", model: "claude" },
        ...(extensions ? { extensions } : {}),
        ...rootConfig,
      },
    ],
    extensions: {},
  }).agents[0];
}

function configWith(agent: AgentConfig, extensionsPath: string) {
  return GatewayConfigSchema.parse({
    version: 2,
    agents: [agent],
    extensions: {},
    extensionsPath,
  });
}

describe("buildExtensionCatalog", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "yoplai-catalog-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("discovers catalog versions and skips work folders", async () => {
    await writeExternalExtension(root, "catalogExt");
    await writeExternalExtension(root, ".staging");
    const record = {
      id: "catalogExt", version: "1.0.0", sha256: "a".repeat(64),
      url: "https://example.com/bundle.tgz", release: "v1", installedAt: new Date().toISOString(),
      installedBy: "local",
    };
    const recordPath = path.join(root, record.id, ".install.json");
    await writeFile(recordPath, JSON.stringify(record));
    const first = await discoverExternalExtensions(root);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ managed: "catalog", install: record, key: record.sha256 });
    const indexPath = path.join(root, record.id, "index.js");
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { discoverExternalExtensions } from ${JSON.stringify(new URL("../../../../packages/shared/src/extensions/discovery.ts", import.meta.url).href)};
      import { readFile, writeFile } from "node:fs/promises";
      const [root, indexPath, recordPath] = process.argv.slice(1);
      const [first] = await discoverExternalExtensions(root);
      await writeFile(indexPath, (await readFile(indexPath, "utf8")).replace("Ext catalogExt", "New catalogExt"));
      await writeFile(recordPath, JSON.stringify({ ...first.install, sha256: "b".repeat(64) }));
      const [next] = await discoverExternalExtensions(root);
      console.log(next.extension.displayName);
    `, root, indexPath, recordPath], { encoding: "utf8" });
    expect(output.trim()).toBe("New catalogExt");
    await writeFile(recordPath, "{}");
    const index = await stat(indexPath);
    expect((await discoverExternalExtensions(root))[0]).toMatchObject({
      managed: "manual", key: `${index.mtimeMs}-${index.size}`,
    });
  });

  // The first catalog read loads the built-in extension registry on a cold worker.
  it("shows scopes from merged root settings and agent overrides", async () => {
    await writeExternalExtension(root, "dynamic-oauth", {
      oauth: '(config) => ({ provider: "google", scopes: config.merged.allowWrite ? ["read", "write"] : ["read"] })',
    });
    const discovered = await discoverExternalExtensions(root);
    expect(discovered.map((entry) => entry.id)).toContain("dynamic-oauth");
    expect(typeof discovered.find((entry) => entry.id === "dynamic-oauth")?.extension.oauth).toBe("function");
    const agent = makeAgent({ "dynamic-oauth": { allowWrite: false } });
    const config = { ...configWith(agent, root), extensions: { "dynamic-oauth": { allowWrite: true } } };
    const catalog = await buildExtensionCatalog(config, agent);
    expect(catalog.find((entry) => entry.id === "dynamic-oauth")?.oauth?.scopes).toEqual(["read"]);
    const rootAgent = makeAgent();
    const rootCatalog = await buildExtensionCatalog(config, rootAgent);
    expect(rootCatalog.find((entry) => entry.id === "dynamic-oauth")?.oauth?.scopes).toEqual(["read", "write"]);
  }, 15_000);

  it("shows team scopes in oauth.scopes and the requester's own in oauth.personalScopes", async () => {
    await writeExternalExtension(root, "dynamic-oauth", {
      configJsonSchema: '{ properties: { allowWrite: { type: "boolean" } } }',
      oauth: '(config) => ({ provider: "google", scopes: config.merged.allowWrite ? ["read", "write"] : ["read"] })',
    });
    const agent = makeAgent({ "dynamic-oauth": { enabled: true } });
    const config = { ...configWith(agent, root), extensions: { "dynamic-oauth": { allowWrite: false } } };
    const personal = vi.spyOn(CredentialStore.prototype, "get").mockImplementation((key) => key.integration === "extension-config:dynamic-oauth" && key.scope.type === "personal" && key.scope.userId === "alice" ? { allowWrite: true } : undefined);
    const grant = vi.spyOn(getOAuthService(), "getScopedConnection").mockReturnValue({ agentId: "main", provider: "google", accessToken: "token", scopes: [], scope: "personal", userId: "alice" } as never);
    try {
      const alice = (await buildExtensionCatalog(config, agent, { requesterUserId: "alice" })).find((entry) => entry.id === "dynamic-oauth");
      expect(alice?.oauth).toEqual({ provider: "google", scopes: ["read"], personalScopes: ["read", "write"] });
      const bob = (await buildExtensionCatalog(config, agent, { requesterUserId: "bob" })).find((entry) => entry.id === "dynamic-oauth");
      expect(bob?.oauth).toEqual({ provider: "google", scopes: ["read"], personalScopes: ["read"] });
      const anonymous = (await buildExtensionCatalog(config, agent)).find((entry) => entry.id === "dynamic-oauth");
      expect(anonymous?.oauth).toEqual({ provider: "google", scopes: ["read"] });
    } finally { personal.mockRestore(); grant.mockRestore(); }
  });

  it("exposes OAuth (not the secret form) only for agents in oauth mode, and only requires secrets in api_key mode", async () => {
    await writeExternalExtension(root, "dual-mode", {
      configSchema: 'z.object({ mode: z.enum(["api_key", "oauth"]).default("api_key"), apiKey: z.string().optional(), subdomain: z.string().optional() })',
      configJsonSchema: '{ type: "object", properties: { mode: { type: "string" }, apiKey: { type: "string" }, subdomain: { type: "string" } } }',
      oauthHiddenFields: '["mode", "subdomain"]',
      requiredSecrets: '["apiKey"]',
      oauth: '(config) => config.merged.mode === "oauth" ? { provider: "zendesk", scopes: ["read"] } : undefined',
    });
    const oauthAgent = makeAgent({ "dual-mode": { enabled: true, mode: "oauth" } });
    const keyAgent = makeAgent({ "dual-mode": { enabled: true, mode: "api_key" } });
    const store = vi.spyOn(CredentialStore.prototype, "get").mockReturnValue(undefined);
    try {
    const oauthEntry = (await buildExtensionCatalog(configWith(oauthAgent, root), oauthAgent, { requesterUserId: "alice" })).find((entry) => entry.id === "dual-mode");
    expect(oauthEntry).toMatchObject({ oauth: { provider: "zendesk", scopes: ["read"] }, requiredSecrets: [], configured: true });
    // Every field hidden: no form, just the connect button.
    expect(oauthEntry).toMatchObject({ tier: "toggle-only" });
    expect(Object.keys((oauthEntry?.configJsonSchema?.properties ?? {}) as object)).toEqual([]);
    const keyEntry = (await buildExtensionCatalog(configWith(keyAgent, root), keyAgent, { requesterUserId: "alice" })).find((entry) => entry.id === "dual-mode");
    expect(keyEntry).toMatchObject({ oauth: null, requiredSecrets: ["apiKey"], configured: false });
    expect(Object.keys((keyEntry?.configJsonSchema?.properties ?? {}) as object)).toEqual(["mode", "apiKey", "subdomain"]);
    expect(keyEntry).toMatchObject({ tier: "auto-form" });
    } finally { store.mockRestore(); }
  });

  it("lists the full built-in registry with no ghosts and no missing ids", async () => {
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);

    const builtInIds = catalog
      .filter((entry) => entry.builtIn)
      .map((entry) => entry.id)
      .sort();

    // Every user-facing built-in that loads in this deployment must appear exactly once.
    const registrations = getBuiltInExtensionRegistrations();
    const loadable: string[] = [];
    for (const registration of registrations) {
      try {
        const ext = await registration.load();
        if (!ext.factory && ext.id !== "mcp") loadable.push(ext.id);
      } catch {
        // package not installed here — must NOT be in the catalog
      }
    }
    expect(builtInIds).toEqual([...loadable].sort());

    // No duplicate ids across the whole catalog.
    const allIds = catalog.map((entry) => entry.id);
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  it("exposes an extension OAuth requirement", async () => {
    await writeExternalExtension(root, "oauth-tool", {
      oauth: `{ provider: "google", scopes: ["scope.one"] }`,
    });
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);

    expect(catalog.find((entry) => entry.id === "oauth-tool")?.oauth).toEqual({
      provider: "google",
      scopes: ["scope.one"],
    });
  });

  it("includes runtime-scanned external extensions alongside built-ins", async () => {
    await writeExternalExtension(root, "acme-tool");
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);

    const acme = catalog.find((entry) => entry.id === "acme-tool");
    expect(acme).toBeDefined();
    expect(acme?.builtIn).toBe(false);
    // built-ins still present
    expect(catalog.some((entry) => entry.builtIn)).toBe(true);
  });

  it("reports per-agent enabled state correctly", async () => {
    await writeExternalExtension(root, "on-ext");
    await writeExternalExtension(root, "off-ext");
    await writeExternalExtension(root, "absent-ext");

    const agent = makeAgent({
      "on-ext": { enabled: true },
      "off-ext": { enabled: false },
      // absent-ext: not referenced by the agent at all
    });
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);

    const byId = Object.fromEntries(catalog.map((e) => [e.id, e]));
    expect(byId["on-ext"].enabled).toBe(true);
    expect(byId["off-ext"].enabled).toBe(false);
    // Not referenced by the agent → disabled for this agent, but still listed.
    expect(byId["absent-ext"].enabled).toBe(false);
  });

  it("marks entries not configurable when no writable fork backs them", async () => {
    await writeExternalExtension(root, "acme-tool");
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(
      configWith(agent, root),
      agent,
      {
        configurable: false,
      }
    );

    expect(
      catalog.find((entry) => entry.id === "acme-tool")?.configurable
    ).toBe(false);
  });

  it("treats a present-but-empty agent config as enabled (enabled defaults true)", async () => {
    await writeExternalExtension(root, "bare-ext");
    const agent = makeAgent({ "bare-ext": {} });
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);
    const bare = catalog.find((e) => e.id === "bare-ext");
    expect(bare?.enabled).toBe(true);
  });

  it("reports root-configured stock extensions as enabled and managed", async () => {
    const agent = makeAgent({ slack: { token: "x", appToken: "x" } }, { legacyChannelExtensions: ["slack"] });
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);
    const slack = catalog.find((entry) => entry.id === "slack");

    expect(slack).toMatchObject({ enabled: true, managedAtRoot: true });
  });

  it("keeps a legacy Slack setup managed after toggling it", async () => {
    const disabled = makeAgent(
      { slack: { enabled: false, token: "x", appToken: "x" } },
      { legacyChannelExtensions: ["slack"] }
    );
    const enabled = makeAgent(
      { slack: { token: "x", appToken: "x" } },
      { legacyChannelExtensions: ["slack"] }
    );

    const disabledEntry = (
      await buildExtensionCatalog(configWith(disabled, root), disabled)
    ).find((entry) => entry.id === "slack");
    const enabledEntry = (
      await buildExtensionCatalog(configWith(enabled, root), enabled)
    ).find((entry) => entry.id === "slack");

    expect(disabledEntry).toMatchObject({
      enabled: false,
      managedAtRoot: true,
    });
    expect(enabledEntry).toMatchObject({ enabled: true, managedAtRoot: true });
  });

  it("requires non-empty root config and ignores extensions without root keys", async () => {
    await writeExternalExtension(root, "no-root");
    const emptyWebhooks = makeAgent(undefined, { webhooks: {} });
    const populatedWebhooks = makeAgent(undefined, {
      webhooks: { incoming: { prompt: "hello" } },
    });
    const neither = makeAgent();

    const emptyEntry = (
      await buildExtensionCatalog(
        configWith(emptyWebhooks, root),
        emptyWebhooks
      )
    ).find((entry) => entry.id === "webhooks");
    const populatedEntry = (
      await buildExtensionCatalog(
        configWith(populatedWebhooks, root),
        populatedWebhooks
      )
    ).find((entry) => entry.id === "webhooks");
    const noRootEntry = (
      await buildExtensionCatalog(configWith(neither, root), neither)
    ).find((entry) => entry.id === "no-root");

    expect(emptyEntry).toMatchObject({ enabled: false, managedAtRoot: false });
    expect(populatedEntry).toMatchObject({
      enabled: true,
      managedAtRoot: true,
    });
    expect(noRootEntry).toMatchObject({ enabled: false, managedAtRoot: false });
  });

  it("links root-managed webhooks to their bespoke configuration page", async () => {
    const agent = makeAgent(undefined, { webhooks: { incoming: { prompt: "hello" } } });
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);
    expect(catalog.find((entry) => entry.id === "webhooks")).toMatchObject({
      tier: "bespoke-route",
      configRoutePath: "/agents/main/extensions/webhooks",
      managedAtRoot: true,
    });
  });

  it("assigns tiers: bespoke-route > auto-form > toggle-only", async () => {
    // Self-registered agent-keyed config route → bespoke-route, even with a
    // schema. Backend routePrefixes (API routes) do NOT make it bespoke — only
    // a declared configRoute (config UI surface) does.
    await writeExternalExtension(root, "routed", {
      configRoute: '{ path: "/agents/:agentId/extensions/routed" }',
      routePrefixes: '["/api/routed"]',
      configJsonSchema:
        '{ type: "object", properties: { apiKey: { type: "string" } } }',
    });
    // Backend API routePrefixes but NO configRoute and no schema → toggle-only
    // (owning an API route is not owning a config surface).
    await writeExternalExtension(root, "api-only", {
      routePrefixes: '["/api/api-only"]',
    });
    // Schema-having, no route → auto-form.
    await writeExternalExtension(root, "formy", {
      configJsonSchema:
        '{ type: "object", properties: { apiKey: { type: "string" } } }',
    });
    // No route, only an enabled toggle in schema → toggle-only.
    await writeExternalExtension(root, "toggly", {
      configJsonSchema:
        '{ type: "object", properties: { enabled: { type: "boolean" } } }',
    });
    // No route, no config schema → toggle-only.
    await writeExternalExtension(root, "plain");

    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);
    const byId = Object.fromEntries(catalog.map((e) => [e.id, e]));

    expect(byId["routed"].tier).toBe("bespoke-route");
    expect(byId["routed"].configRoutePath).toBe(
      "/agents/main/extensions/routed"
    );
    expect(byId["api-only"].tier).toBe("toggle-only");
    expect(byId["api-only"].configRoutePath).toBeNull();
    expect(byId["formy"].tier).toBe("auto-form");
    expect(byId["formy"].configRoutePath).toBeNull();
    expect(byId["toggly"].tier).toBe("toggle-only");
    expect(byId["plain"].tier).toBe("toggle-only");
  });

  it("resolves the agent-keyed configRoute :agentId param per agent", async () => {
    await writeExternalExtension(root, "bespoke", {
      configRoute: '{ path: "/agents/:agentId/extensions/bespoke" }',
    });
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);
    const entry = catalog.find((e) => e.id === "bespoke");
    expect(entry?.tier).toBe("bespoke-route");
    expect(entry?.configRoutePath).toBe("/agents/main/extensions/bespoke");
  });

  it("surfaces configJsonSchema and requiredSecrets when the extension exposes them", async () => {
    await writeExternalExtension(root, "secretful", {
      configJsonSchema:
        '{ type: "object", properties: { token: { type: "string" } } }',
      requiredSecrets: '["token"]',
      advancedConfigFields: '["timeoutMs"]',
    });
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);
    const entry = catalog.find((e) => e.id === "secretful");

    expect(entry?.requiredSecrets).toEqual(["token"]);
    expect(entry?.advancedConfigFields).toEqual(["timeoutMs"]);
    expect(entry?.configJsonSchema).toMatchObject({
      properties: { token: { type: "string" } },
    });
    expect(entry?.tier).toBe("auto-form");
  });

  it("shows setting references and masks credentials in the catalog", async () => {
    await writeExternalExtension(root, "configured", {
      configJsonSchema:
        '{ type: "object", properties: { apiKey: { type: "string" }, region: { type: "string" }, maxTokens: { type: "number" } } }',
      requiredSecrets: '["apiKey"]',
    });
    const agent = makeAgent({
      configured: {
        enabled: true,
        apiKey: "$env:CANARY_CATALOG_KEY",
        region: "$env:CANARY_CATALOG_REGION",
        maxTokens: 42,
        token: "canary-channel-token",
        appToken: "canary-app-token",
        requireMention: false,
        channels: [{ id: "channel-a", signingSecret: "canary-signing-secret", auth: { password: "canary-password" } }],
      },
    });
    vi.stubEnv("CANARY_CATALOG_REGION", "canary-resolved-region");
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);
    const entry = catalog.find((e) => e.id === "configured");
    vi.unstubAllEnvs();

    expect(entry?.configValues).toEqual({
      apiKey: "********",
      region: "$env:CANARY_CATALOG_REGION",
      maxTokens: 42,
      token: "********",
      appToken: "********",
      requireMention: false,
      channels: [{ id: "channel-a", signingSecret: "********", auth: { password: "********" } }],
    });
  });

  it("uses raw settings even when runtime configuration has resolved them", async () => {
    await writeExternalExtension(root, "configured");
    const rawAgent = makeAgent({ configured: { region: "$env:CANARY_RAW_REGION" } });
    const rawConfig = {
      ...configWith(rawAgent, root),
      extensions: { configured: { region: "canary-default", url: "$env:CANARY_RAW_URL" } },
    };
    const resolvedAgent = makeAgent({ configured: { region: "canary-resolved-region" } });
    const resolvedConfig = {
      ...configWith(resolvedAgent, root),
      extensions: { configured: { region: "canary-default", url: "canary-resolved-url" } },
    };

    const catalog = await buildExtensionCatalog(resolvedConfig, resolvedAgent, { rawConfig });

    expect(catalog.find((entry) => entry.id === "configured")?.configValues).toEqual({
      region: "$env:CANARY_RAW_REGION",
      url: "$env:CANARY_RAW_URL",
    });
  });

  it("honors declarations for fields inside schema-defined objects and arrays", async () => {
    await writeExternalExtension(root, "configured", {
      configJsonSchema: JSON.stringify({
        properties: {
          channels: {
            type: "array",
            items: {
              type: "object",
              properties: {
                tokenBudget: { type: "number" },
                pin: { type: "string", format: "password" },
              },
            },
          },
        },
      }),
    });
    const agent = makeAgent({
      configured: { channels: [{ tokenBudget: 42, pin: "canary-pin", token: "canary-channel-token" }] },
    });

    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);

    expect(catalog.find((entry) => entry.id === "configured")?.configValues).toEqual({
      channels: [{ tokenBudget: 42, pin: "********", token: "********" }],
    });
  });

  it("never exposes personal tokens in validator messages or catalog config", async () => {
    await writeExternalExtension(root, "personal-token", {
      requiredSecrets: '["apiKey"]',
      configJsonSchema: '{ properties: { apiKey: { type: "string" } } }',
      validateAgentConfig: `(agent) => ({ valid: false, errors: ["apiKey", "Invalid token " + agent.extensions["personal-token"].apiKey] })`,
    });
    const agent = makeAgent({ "personal-token": { enabled: true } });
    const lookup = vi.spyOn(CredentialStore.prototype, "get").mockImplementation((key) => key.integration === "extension-config:personal-token" ? { apiKey: "alice-private-token" } : undefined);
    try {
      const catalog = await buildExtensionCatalog(configWith(agent, root), agent, { requesterUserId: "alice" });
      expect(catalog.find((entry) => entry.id === "personal-token")).toMatchObject({ configured: false, missingConfig: ["apiKey", "config"], configValues: {} });
      expect(JSON.stringify(catalog)).not.toContain("alice-private-token");
    } finally { lookup.mockRestore(); }
  });

  it("reports missing configuration fields without exposing values", async () => {
    await writeExternalExtension(root, "cloudifi-admin", {
      requiredSecrets: '["username", "password"]',
      validateAgentConfig: `(agent) => {
        const value = agent.extensions?.["cloudifi-admin"] ?? {};
        const missing = ["username", "password"].filter((field) => typeof value[field] !== "string" || value[field].length === 0);
        return { valid: missing.length === 0, errors: missing };
      }`,
    });
    const unconfigured = makeAgent({ "cloudifi-admin": { enabled: true } });
    const unconfiguredCatalog = await buildExtensionCatalog(
      configWith(unconfigured, root),
      unconfigured
    );
    const entry = unconfiguredCatalog.find((e) => e.id === "cloudifi-admin");

    expect(entry).toMatchObject({
      enabled: true,
      configured: false,
      missingConfig: ["username", "password"],
    });
    expect(entry?.missingConfig).not.toContain("secret-value");

    const configured = makeAgent({
      "cloudifi-admin": {
        enabled: true,
        username: "secret-value",
        password: "another-secret-value",
      },
    });
    const configuredCatalog = await buildExtensionCatalog(
      configWith(configured, root),
      configured
    );
    expect(
      configuredCatalog.find((e) => e.id === "cloudifi-admin")
    ).toMatchObject({
      enabled: true,
      configured: true,
      missingConfig: [],
    });
  });

  it("produces no external entries when the scan dir does not exist (no ghosts)", async () => {
    const missing = path.join(root, "does-not-exist");
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(
      configWith(agent, missing),
      agent
    );
    expect(catalog.every((entry) => entry.builtIn)).toBe(true);
  });

  it("hides factory extensions from the catalog", async () => {
    await writeExternalExtension(root, "internal-tool", { factory: true });
    await writeExternalExtension(root, "visible-tool");
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);

    expect(catalog.find((e) => e.id === "internal-tool")).toBeUndefined();
    expect(catalog.find((e) => e.id === "visible-tool")).toBeDefined();
  });

  it("still resolves a factory extension's definition directly (for the PATCH guard)", async () => {
    await writeExternalExtension(root, "internal-tool", { factory: true });
    const config = configWith(makeAgent(), root);

    const resolved = await resolveExtensionDefinition(config, "internal-tool");
    expect(resolved?.factory).toBe(true);

    const missing = await resolveExtensionDefinition(config, "nope");
    expect(missing).toBeUndefined();
  });

  it("hides external MCP from the catalog while resolving its definition", async () => {
    await writeExternalExtension(root, "mcp");
    const config = configWith(makeAgent(), root);

    const catalog = await buildExtensionCatalog(config, makeAgent());
    const resolved = await resolveExtensionDefinition(config, "mcp");

    expect(catalog.find((entry) => entry.id === "mcp")).toBeUndefined();
    expect(resolved?.id).toBe("mcp");
  });

  it("inlines an external extension's icon.svg as a data URI", async () => {
    await writeExternalExtension(root, "iconic");
    await writeFile(
      path.join(root, "iconic", "icon.svg"),
      "<svg><circle/></svg>"
    );
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);
    const entry = catalog.find((e) => e.id === "iconic");

    expect(entry?.iconDataUri).toBe(
      `data:image/svg+xml;base64,${Buffer.from("<svg><circle/></svg>").toString(
        "base64"
      )}`
    );
  });

  it("does not follow a symlinked icon out of the extension folder", async () => {
    await writeExternalExtension(root, "linked");
    const outside = path.join(root, "secret.svg");
    await writeFile(outside, "<svg><text>secret</text></svg>");
    await symlink(outside, path.join(root, "linked", "icon.svg"));
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);

    expect(catalog.find((e) => e.id === "linked")?.iconDataUri).toBeUndefined();
  });

  it("leaves iconDataUri undefined when no icon file is present", async () => {
    await writeExternalExtension(root, "no-icon");
    const agent = makeAgent();
    const catalog = await buildExtensionCatalog(configWith(agent, root), agent);
    const entry = catalog.find((e) => e.id === "no-icon");

    expect(entry?.iconDataUri).toBeUndefined();
  });

  it("resolves a built-in package's real directory via ESM resolution", () => {
    // Regression test: the old implementation used `require.resolve`, which
    // throws ERR_PACKAGE_PATH_NOT_EXPORTED against these packages' ESM-only
    // `exports` maps (no `require`/`default` condition) — so it always
    // returned undefined and built-ins never got an icon.
    //
    // This must run in a real Node process rather than through vitest's
    // module runner: vite-node's synthetic `import.meta` only carries
    // `url`/`env`/`filename`/`dirname` and has no `resolve`, so calling
    // `resolveBuiltInExtensionDir` in-process would always see
    // `import.meta.resolve` as undefined regardless of the implementation. The development condition resolves
    // `@yoplai/shared` to its source, so this needs no build; the resolver walks up to the package root from `src/`
    // exactly as it does from `dist/` in a packaged app.
    const catalogUrl = new URL("./catalog.ts", import.meta.url).href;
    const script = [
      `import { resolveBuiltInExtensionDir, resolveIconDataUri } from ${JSON.stringify(catalogUrl)};`,
      'const dir = resolveBuiltInExtensionDir("@yoplai/extension-discord");',
      "process.stdout.write(JSON.stringify({ dir, iconDataUri: resolveIconDataUri(dir) }));",
    ].join("\n");
    const output = execFileSync(
      process.execPath,
      ["--conditions=development", "--import", "tsx", "--input-type=module", "-e", script],
      { encoding: "utf8" }
    );
    const { dir, iconDataUri } = JSON.parse(output) as {
      dir: string | undefined;
      iconDataUri: string | undefined;
    };

    expect(dir).toBeDefined();
    expect(existsSync(dir as string)).toBe(true);
    expect(existsSync(path.join(dir as string, "package.json"))).toBe(true);

    // packages/extensions/discord/icon.svg is committed, so the resolved dir
    // should be the package root, not some nested src/dist subdirectory.
    expect(iconDataUri).toMatch(/^data:image\/svg\+xml;base64,/);
  });
});
