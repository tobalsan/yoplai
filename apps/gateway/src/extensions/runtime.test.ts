import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  GatewayConfigSchema,
  registerCredentialConnectLinkProvider,
  type AgentConfig,
  getOAuthProvider,
  type Extension,
} from "@yoplai/shared";
import { ExtensionRuntime } from "./runtime.js";
import { getOAuthService } from "../oauth/service.js";

function extension(overrides: Partial<Extension> & { id: string }): Extension {
  const { id, ...rest } = overrides;
  return {
    id,
    displayName: id,
    description: id,
    dependencies: [],
    configSchema: z.object({}),
    routePrefixes: [],
    validateConfig: () => ({ valid: true, errors: [] }),
    registerRoutes: () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
    capabilities: () => [],
    ...rest,
  };
}

const agent: AgentConfig = {
  id: "main",
  name: "Main",
  workspace: "~/agents/main",
  queueMode: "queue",
  model: { provider: "anthropic", model: "claude" },
};

const config = GatewayConfigSchema.parse({
  version: 2,
  agents: [agent],
  extensions: {
    sample: { enabled: true },
  },
});

describe("ExtensionRuntime", () => {
  it("passes the originating reply destination to extension tool execution", async () => {
    const runtime = new ExtensionRuntime();
    runtime.load([extension({
      id: "sample",
      getAgentTools: () => [{
        name: "sample_origin",
        description: "Show the reply destination",
        parameters: {},
        execute: (_args, context) => context.origin,
      }],
    })]);
    const result = await runtime.executeTool(agent, "sample_origin", {}, config, "session", undefined, undefined, undefined, {
      origin: { sink: "mattermost", destination: { channel: "channel:root" } },
    });
    expect(result).toEqual({ found: true, result: { sink: "mattermost", destination: { channel: "channel:root" } } });
  });

  it("warns on one JSON line for failed tool hooks while healthy tools remain available", async () => {
    const runtime = new ExtensionRuntime();
    runtime.load([
      extension({ id: "broken", getAgentTools: () => { throw new Error("bad hook"); } }),
      extension({ id: "healthy", getAgentTools: () => [{ name: "healthy_run", description: "Healthy", parameters: {}, execute: () => "ok" }] }),
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const tools = await runtime.getTools(agent, config);
      expect(tools.map((tool) => tool.name)).toEqual(["healthy_run"]);
      expect(await tools[0]!.execute({}, { agent, config })).toBe("ok");
      expect(warn.mock.calls).toHaveLength(1);
      expect(warn.mock.calls[0]).toHaveLength(1);
      const line = warn.mock.calls[0]![0] as string;
      expect(line.split("\n")).toHaveLength(1);
      expect(JSON.parse(line)).toEqual({ level: "warn", ts: expect.any(String), msg: "Skipping extension tools", extensionId: "broken", agentId: "main", fields: ["config"] });
    } finally {
      warn.mockRestore();
    }
  });

  it("warns on one JSON line for failed prompt hooks while healthy prompts remain available", async () => {
    const runtime = new ExtensionRuntime();
    runtime.load([
      extension({ id: "broken", getSystemPromptContributions: () => { throw new Error("bad hook"); } }),
      extension({ id: "healthy", getSystemPromptContributions: () => "Use healthy tools." }),
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await runtime.getPromptContributions(agent, config)).toEqual(["Use healthy tools."]);
      expect(warn.mock.calls).toHaveLength(1);
      expect(warn.mock.calls[0]).toHaveLength(1);
      const line = warn.mock.calls[0]![0] as string;
      expect(line.split("\n")).toHaveLength(1);
      expect(JSON.parse(line)).toEqual({ level: "warn", ts: expect.any(String), msg: "Skipping extension prompt", extensionId: "broken", agentId: "main", fields: ["config"] });
    } finally {
      warn.mockRestore();
    }
  });

  it("carries explicit eval authority through dispatch without selecting synthetic user credentials", async () => {
    const runtime = new ExtensionRuntime();
    runtime.load([extension({ id: "identity", getAgentTools: () => [{
      name: "identity", description: "Identity", parameters: {},
      execute: (_args, context) => ({ actorUserId: context.actorUserId, actorKind: context.actorKind, credentialUserId: context.userId }),
    }] })]);
    expect(await runtime.executeTool(agent, "identity", {}, config, "eval", undefined, undefined, undefined, { actorKind: "eval", actorUserId: "eval:fixture" })).toEqual({
      found: true, result: { actorUserId: "eval:fixture", actorKind: "eval", credentialUserId: undefined },
    });
  });
  it("gives the tool the run origin of the caller", async () => {
    const runtime = new ExtensionRuntime();
    runtime.load([extension({ id: "origin", getAgentTools: () => [{
      name: "origin", description: "Origin", parameters: {},
      execute: (_args, context) => context.run,
    }] })]);
    expect(await runtime.executeTool(agent, "origin", {}, config, "s", undefined, undefined, undefined, { source: "heartbeat", background: true })).toEqual({
      found: true, result: { source: "heartbeat", background: true, sender: undefined },
    });
  });
  it("retains server namespace metadata and extension capabilities when loading tools", async () => {
    const runtime = new ExtensionRuntime();
    runtime.load([extension({
      id: "mcp",
      description: "Connected external services",
      getAgentTools: async () => [{
        name: "mcp__recordings__get_transcript",
        description: "Get one transcript",
        namespace: { name: "recordings", displayName: "Meeting recordings", description: "Search recorded meetings and read transcripts", instructions: "Call search before get_transcript." },
        parameters: {},
        execute: async () => "transcript",
      }],
    })]);

    const tools = await runtime.getTools(agent, config);

    expect(tools).toMatchObject([{
      extensionId: "mcp",
      extensionDescription: "Connected external services",
      namespace: { name: "recordings", displayName: "Meeting recordings", description: "Search recorded meetings and read transcripts", instructions: "Call search before get_transcript." },
    }]);
    await expect(tools[0]!.execute({}, { agent, config })).resolves.toBe("transcript");
  });

  it("points a single-user requester to the agent page in both the tool refusal and the prompt", async () => {
    const runtime = new ExtensionRuntime();
    runtime.load([extension({
      id: "sample", displayName: "Sample", requiredSecrets: ["token"],
      getAgentTools: () => [{ name: "sample_send", description: "Send", parameters: {}, execute: () => "sent" }],
    })]);
    const requester = { ...agent, extensions: { sample: { enabled: true } } };
    const result = await runtime.executeTool(requester, "sample_send", {}, config, "session");
    const prompt = await runtime.getPromptContributions(requester, config);
    const message = "Add a token on the agent's page: [Configure Sample](";
    expect(result.result).toMatchObject({ error: "extension_credentials_required", message: expect.stringContaining(message) });
    expect(prompt.join("\n")).toContain(message);
    expect(prompt.join("\n")).not.toMatch(/Just me|Whole team|admin/);
  });

  it("refuses a missing token with the trusted Slack flow link without executing the extension", async () => {
    const execute = vi.fn();
    const provider = vi.fn(async () => "<slack-pair-link>");
    const unregister = registerCredentialConnectLinkProvider(provider);
    const runtime = new ExtensionRuntime();
    runtime.load([extension({ id: "sample", requiredSecrets: ["token"], getAgentTools: async () => [{ name: "sample_send", description: "Send", parameters: {}, execute }] })]);
    const requester = { ...agent, extensions: { sample: { enabled: true } } };
    try {
      const result = await runtime.executeTool(requester, "sample_send", {}, config, "session");
      expect(result.result).toMatchObject({ isError: true, error: "extension_credentials_required", connectUrl: "<slack-pair-link>" });
      expect(provider).toHaveBeenCalledWith(expect.objectContaining({ agent: requester, sessionId: "session" }), { kind: "token", extensionId: "sample" });
      expect(execute).not.toHaveBeenCalled();
    } finally { unregister(); }
  });

  it("refuses a disconnected external OAuth extension with the trusted Slack flow link", async () => {
    const execute = vi.fn();
    const provider = vi.fn(async () => "<slack-pair-link>");
    const unregister = registerCredentialConnectLinkProvider(provider);
    const resolveToken = vi.spyOn(getOAuthService(), "resolveToken").mockResolvedValue({ connected: false, provider: "google", reason: "not_connected", message: "not connected" });
    const oauth = { provider: "google", scopes: ["gmail"] };
    const runtime = new ExtensionRuntime();
    runtime.load([extension({ id: "sample", oauth, getAgentTools: async () => [{ name: "sample_send", description: "Send", parameters: {}, execute }] })]);
    try {
      const result = await runtime.executeTool(agent, "sample_send", {}, config, "session");
      expect(result.result).toMatchObject({ error: "oauth_connection_required", authorizeUrl: "<slack-pair-link>" });
      expect(provider).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session" }), { kind: "oauth", ...oauth });
      expect(execute).not.toHaveBeenCalled();
    } finally { unregister(); resolveToken.mockRestore(); }
  });

  it("passes config-dependent scopes to the external OAuth connect flow", async () => {
    const execute = vi.fn();
    const provider = vi.fn(async () => "<slack-pair-link>");
    const unregister = registerCredentialConnectLinkProvider(provider);
    const resolveToken = vi.spyOn(getOAuthService(), "resolveToken").mockResolvedValue({ connected: false, provider: "google", reason: "insufficient_scope", message: "Reconnect" });
    const runtime = new ExtensionRuntime();
    runtime.load([extension({ id: "sample", oauth: (resolved) => ({ provider: "google", scopes: resolved.merged.allowWrite ? ["read", "write"] : ["read"] }), getAgentTools: async () => [{ name: "sample_send", description: "Send", parameters: {}, execute }] })]);
    const writeConfig = { ...config, extensions: { sample: { allowWrite: true } } };
    const requester = { ...agent, extensions: { sample: { enabled: true, allowWrite: false } } };
    try {
      const result = await runtime.executeTool(requester, "sample_send", {}, writeConfig, "session");
      expect(result.result).toMatchObject({ connected: false, reason: "insufficient_scope", authorizeUrl: "<slack-pair-link>" });
      expect(resolveToken).toHaveBeenLastCalledWith("main", { provider: "google", scopes: ["read"] }, undefined);
      expect(provider).toHaveBeenLastCalledWith(expect.anything(), { kind: "oauth", provider: "google", scopes: ["read"] });
      await runtime.executeTool(agent, "sample_send", {}, writeConfig, "session");
      expect(provider).toHaveBeenLastCalledWith(expect.anything(), { kind: "oauth", provider: "google", scopes: ["read", "write"] });
      expect(execute).not.toHaveBeenCalled();
    } finally { unregister(); resolveToken.mockRestore(); }
  });

  it("pins the OAuth refusal payload, the no-link fallback and provider_not_configured passthrough", async () => {
    const execute = vi.fn(async () => "ran");
    const oauth = { provider: "google", scopes: ["gmail"] };
    const runtime = new ExtensionRuntime();
    runtime.load([extension({ id: "sample", oauth, getAgentTools: async () => [{ name: "sample_send", description: "Send", parameters: {}, execute }] })]);
    const resolveToken = vi.spyOn(getOAuthService(), "resolveToken");
    const unregister = registerCredentialConnectLinkProvider(async () => "<link>");
    try {
      resolveToken.mockResolvedValue({ connected: false, provider: "google", reason: "insufficient_scope", message: "Reconnect" });
      expect((await runtime.executeTool(agent, "sample_send", {}, config, "s")).result).toEqual({
        isError: true, error: "oauth_connection_required", connected: false, reason: "insufficient_scope", authorizeUrl: "<link>",
        message: "Connect your personal google account at <link>, then try again.",
      });
      resolveToken.mockResolvedValue({ connected: false, provider: "google", reason: "not_connected", message: "nc" });
      expect((await runtime.executeTool(agent, "sample_send", {}, config, "s")).result).toEqual({
        isError: true, error: "oauth_connection_required", authorizeUrl: "<link>",
        message: "Connect your personal google account at <link>, then try again.",
      });
      expect(execute).not.toHaveBeenCalled();
      resolveToken.mockResolvedValue({ connected: false, provider: "google", reason: "provider_not_configured", message: "pnc" });
      expect((await runtime.executeTool(agent, "sample_send", {}, config, "s")).result).toBe("ran");
      unregister();
      resolveToken.mockResolvedValue({ connected: false, provider: "google", reason: "not_connected", message: "nc" });
      expect((await runtime.executeTool(agent, "sample_send", {}, config, "s")).result).toBe("ran");
    } finally { unregister(); resolveToken.mockRestore(); }
  });

  it("rebuilds the extension tool at call time so a changed token config applies after mount", async () => {
    const seen: unknown[] = [];
    const runtime = new ExtensionRuntime();
    runtime.load([extension({
      id: "sample",
      requiredSecrets: ["token"],
      getAgentTools: async (a) => [{ name: "sample_send", description: "Send", parameters: {}, execute: async () => { seen.push((a as AgentConfig).extensions?.sample); return "ok"; } }],
    })]);
    const withToken = { ...agent, extensions: { sample: { enabled: true, token: "t1" } } };
    const mounted = await runtime.getTool(withToken, "sample_send", config);
    const other = { ...agent, extensions: { sample: { enabled: true, token: "t2" } } };
    const result = await mounted!.execute({}, { agent: other, config, env: {}, sessionId: "s" });
    expect(result).toBe("ok");
    expect(seen).toEqual([expect.objectContaining({ token: "t2" })]);
    const missing = await mounted!.execute({}, { agent: { ...agent, extensions: { sample: { enabled: true } } }, config, env: {}, sessionId: "s" });
    expect(missing).toMatchObject({ error: "extension_credentials_required" });
  });

  it("owns loaded extension state and capabilities", () => {
    const runtime = new ExtensionRuntime();
    runtime.load(
      [
        extension({
          id: "sample",
          capabilities: () => ["sample-capability"],
        }),
      ],
      "sample"
    );

    expect(runtime.getLoadedExtensions().map((item) => item.id)).toEqual([
      "sample",
    ]);
    expect(runtime.isEnabled("sample")).toBe(true);
    expect(runtime.getHomeExtension()).toBe("sample");
    expect(runtime.getCapabilities()).toEqual({
      extensions: { sample: true },
      capabilities: { sample: ["sample-capability"] },
      multiUser: false,
      home: "sample",
    });
  });

  it("lists human-chat as a capability only when an agent opts in", () => {
    const runtime = new ExtensionRuntime();
    runtime.load([extension({ id: "human-chat" })]);
    const withAgents = (extensions: Record<string, unknown> | undefined) => GatewayConfigSchema.parse({
      version: 2,
      agents: [{ id: "a", name: "A", workspace: ".", model: { provider: "anthropic", model: "claude" }, extensions }],
    });
    expect(runtime.getCapabilities(withAgents(undefined)).extensions).toEqual({});
    expect(runtime.getCapabilities(withAgents({ "human-chat": { enabled: false } })).extensions).toEqual({});
    expect(runtime.getCapabilities(withAgents({ "human-chat": {} })).extensions).toEqual({ "human-chat": true });
    expect(runtime.getCapabilities(withAgents({ "human-chat": null })).capabilities).toEqual({ "human-chat": [] });
  });

  it("builds route matchers from metadata", () => {
    const runtime = new ExtensionRuntime([
      {
        id: "sample",
        routePrefixes: ["/api/sample", "/api/agents/:id/sample"],
        allowWhenDisabled: true,
      },
    ]);

    const matchers = runtime.getRouteMatchers();
    expect(
      matchers.find((matcher) => matcher.matches("/api/sample/item"))?.extension
    ).toBe("sample");
    const agentMatcher = matchers.find((matcher) =>
      matcher.matches("/api/agents/main/sample")
    );
    expect(agentMatcher?.extension).toBe("sample");
    expect(agentMatcher?.allowWhenDisabled).toBe(true);
    expect(
      matchers.some((matcher) => matcher.matches("/api/agents/main/other"))
    ).toBe(false);
  });

  it("merges loaded extension routes without replacing known metadata", () => {
    const runtime = new ExtensionRuntime([
      {
        id: "scheduler",
        routePrefixes: ["/api/schedules"],
        allowWhenDisabled: true,
      },
    ]);

    runtime.load([
      extension({ id: "scheduler", routePrefixes: ["/api/other-schedules"] }),
      extension({
        id: "external",
        routePrefixes: ["/api/thing", "/api/agents/:id/thing"],
      }),
    ]);

    const matchers = runtime.getRouteMatchers();
    expect(
      matchers.find((matcher) => matcher.matches("/api/schedules"))
        ?.allowWhenDisabled
    ).toBe(true);
    expect(
      matchers.some((matcher) => matcher.matches("/api/other-schedules"))
    ).toBe(false);
    expect(
      matchers.find((matcher) => matcher.matches("/api/thing/sub"))?.extension
    ).toBe("external");
    expect(
      matchers.find((matcher) =>
        matcher.matches("/api/agents/main/thing")
      )?.extension
    ).toBe("external");
  });

  it("resolves prompt and tool lookups through loaded extensions", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const runtime = new ExtensionRuntime();
    runtime.load([
      extension({
        id: "sample",
        getSystemPromptContributions: () => ["Use sample.", " "],
        getAgentTools: () => [
          {
            name: "sample_run",
            description: "Run sample",
            parameters: { type: "object" },
            execute,
          },
        ],
      }),
    ]);

    await expect(
      runtime.getPromptContributions(agent, config)
    ).resolves.toEqual(["Use sample."]);
    await expect(runtime.getTools(agent, config)).resolves.toMatchObject([
      { extensionId: "sample", name: "sample_run" },
    ]);
    await expect(
      runtime.executeTool(agent, "sample_run", { value: 1 }, config)
    ).resolves.toEqual({ found: true, result: { ok: true } });
    expect(execute).toHaveBeenCalledWith(
      { value: 1 },
      expect.objectContaining({
        agent,
        config,
        env: expect.objectContaining(process.env),
      })
    );
  });

  it("passes the call abort signal into executing extension tools", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const runtime = new ExtensionRuntime();
    runtime.load([extension({
      id: "sample",
      getAgentTools: () => [{
        name: "sample_run", description: "Run sample", parameters: { type: "object" }, execute,
      }],
    })]);
    const controller = new AbortController();
    await runtime.executeTool(agent, "sample_run", {}, config, undefined, undefined, undefined, controller.signal);
    expect(execute).toHaveBeenCalledWith({}, expect.objectContaining({ signal: controller.signal }));
    controller.abort();
    await expect(runtime.executeTool(agent, "sample_run", {}, config, undefined, undefined, undefined, controller.signal)).rejects.toThrow();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("passes requester identity into extension hooks and tool execution", async () => {
    let promptUserId: string | undefined;
    let toolUserId: string | undefined;
    const runtime = new ExtensionRuntime();
    runtime.load([
      extension({
        id: "identity",
        getSystemPromptContributions: (_agent, context) => {
          promptUserId = context?.userId;
          return "identity prompt";
        },
        getAgentTools: (_agent, context) => {
          expect(context?.userId).toBe("user-1");
          return [{
            name: "identity_run",
            description: "Run identity",
            parameters: {},
            execute: async (_args, toolContext) => {
              toolUserId = toolContext.userId;
            },
          }];
        },
      }),
    ]);

    await runtime.getPromptContributions(agent, config, "user-1");
    await runtime.executeTool(agent, "identity_run", {}, config, undefined, "user-1");

    expect(promptUserId).toBe("user-1");
    expect(toolUserId).toBe("user-1");
  });

  it("rejects duplicate tool names", async () => {
    const runtime = new ExtensionRuntime();
    runtime.load([
      extension({
        id: "one",
        getAgentTools: () => [
          {
            name: "duplicate",
            description: "One",
            parameters: {},
            execute: async () => undefined,
          },
        ],
      }),
      extension({
        id: "two",
        getAgentTools: () => [
          {
            name: "duplicate",
            description: "Two",
            parameters: {},
            execute: async () => undefined,
          },
        ],
      }),
    ]);

    await expect(runtime.getTools(agent, config)).rejects.toThrow(
      "Duplicate extension agent tool: duplicate"
    );
  });

  it("skips a failing extension without exposing its secret", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const runtime = new ExtensionRuntime();
    runtime.load([
      extension({ id: "broken", getAgentTools: () => { throw new Error('missing required secret "token" value=super-secret'); }, getSystemPromptContributions: () => { throw new Error('missing required secret "token" value=super-secret'); } }),
      extension({ id: "healthy", getAgentTools: () => [{ name: "ok", description: "ok", parameters: {}, execute: async () => undefined }], getSystemPromptContributions: () => "healthy" }),
    ]);

    await expect(runtime.getTools(agent, config)).resolves.toMatchObject([{ name: "ok" }]);
    await expect(runtime.getPromptContributions(agent, config)).resolves.toEqual(["healthy"]);
    expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { level: "warn", ts: expect.any(String), msg: "Skipping extension tools", extensionId: "broken", agentId: "main", fields: ["token"] },
      { level: "warn", ts: expect.any(String), msg: "Skipping extension prompt", extensionId: "broken", agentId: "main", fields: ["token"] },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("super-secret");
    warn.mockRestore();
  });
});

describe("ExtensionRuntime OAuth provider registration", () => {
  const descriptor = {
    id: "runtime-test-provider",
    displayName: "Runtime Test",
    authorizeUrl: "https://example.test/authorize",
    tokenUrl: "https://example.test/token",
    defaultScopes: ["read"],
  };

  it("registers descriptors shipped by loaded extensions, tolerating equivalent duplicates", () => {
    new ExtensionRuntime().load([
      extension({ id: "one", oauthProviders: [descriptor] }),
      extension({ id: "two", oauthProviders: [{ ...descriptor }] }),
    ]);
    expect(getOAuthProvider("runtime-test-provider")).toBe(descriptor);
  });

  it("fails load with a clear error on a conflicting descriptor", () => {
    expect(() =>
      new ExtensionRuntime().load([
        extension({ id: "one", oauthProviders: [descriptor] }),
        extension({
          id: "two",
          oauthProviders: [{ ...descriptor, tokenUrl: "https://other.test/token" }],
        }),
      ])
    ).toThrow(
      'Extension "two" cannot register OAuth provider: OAuth provider "runtime-test-provider" is already registered with a conflicting descriptor'
    );
  });
});
