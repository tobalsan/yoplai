import { describe, it, expect } from "vitest";
import {
  AgentConfigSchema,
  AgentYamlConfigSchema,
  AgentContextSchema,
  CapabilitiesResponseSchema,
  ContainerFileOutputRequestSchema,
  ContainerInputSchema,
  ContainerOutputSchema,
  ContainerRunnerProtocolEventSchema,
  GatewayConfigSchema,
  GatewayLinkRequestInputSchema,
  GatewayLinkTokenInputSchema,
  HistoryEventSchema,
  MultiUserConfigSchema,
  ScheduleSchema,
  SlackAgentConfigSchema,
  SlackExtensionConfigSchema,
  StreamEventSchema,
  SubagentsExtensionConfigSchema,
  WebhookConfigSchema,
} from "./types.js";

describe("SubagentsExtensionConfigSchema", () => {
  it.each(["opencode", "antigravity", "grok"])("accepts a %s profile", (cli) => {
    const profile = { name: "Scout", cli, model: "example/model" };
    expect(SubagentsExtensionConfigSchema.parse({ profiles: [profile] }).profiles).toEqual([profile]);
  });

  it("rejects an unknown CLI", () => {
    const profile = { name: "Scout", cli: "gemini" };
    expect(SubagentsExtensionConfigSchema.safeParse({ profiles: [profile] }).success).toBe(false);
  });
});

describe("WebhookConfigSchema", () => {
  it("keeps existing webhooks on team credentials", () => {
    expect(WebhookConfigSchema.parse({ prompt: "Handle event" }).credentialMode).toBe("team");
  });

  it("enables webhooks by default and accepts enabled false", () => {
    expect(WebhookConfigSchema.parse({ prompt: "Handle event" }).enabled).toBe(true);
    expect(WebhookConfigSchema.parse({ prompt: "Handle event", enabled: false }).enabled).toBe(false);
  });

  it("accepts the saved owner identity", () => {
    expect(WebhookConfigSchema.parse({
      prompt: "Handle event",
      credentialMode: "owner",
      ownerUserId: "user-alice",
    })).toMatchObject({ credentialMode: "owner", ownerUserId: "user-alice" });
  });

  it("rejects an empty owner identity", () => {
    expect(WebhookConfigSchema.safeParse({
      prompt: "Handle event",
      credentialMode: "owner",
      ownerUserId: "",
    }).success).toBe(false);
  });
});

describe("multi-user legacy config compatibility", () => {
  it("loads the retired auto-join key without enabling enrollment", () => {
    expect(MultiUserConfigSchema.parse({ enabled: true, emailAndPassword: { enabled: true }, sessionSecret: "legacy-config-secret", autoJoinPublicTeams: true })).toEqual({
      enabled: true, emailAndPassword: { enabled: true }, sessionSecret: "legacy-config-secret",
    });
  });
});

describe("Mattermost config schemas", () => {
  const agent = {
    id: "main",
    name: "Main",
    workspace: "~/main",
    model: { provider: "anthropic", model: "claude" },
  };

  it("accepts a root bot with routed channels and DMs, and a per-agent bot", () => {
    const config = GatewayConfigSchema.parse({
      version: 2,
      agents: [
        {
          ...agent,
          extensions: {
            mattermost: {
              url: "https://chat.example.test",
              token: "$env:MATTERMOST_BOT_TOKEN",
              channels: { chan1: { requireMention: false } },
              dm: { enabled: true, allowFrom: ["alice"] },
            },
          },
        },
      ],
      extensions: {
        mattermost: {
          enabled: true,
          url: "https://chat.example.test",
          token: "$env:MATTERMOST_BOT_TOKEN",
          channels: { chan1: { agent: "main", requireMention: true, threadUnlock: true } },
          dm: { enabled: true, agent: "main" },
          acknowledgeMessages: false,
        },
      },
    });
    expect(config.extensions?.mattermost?.channels?.chan1.agent).toBe("main");
    expect(config.agents[0].extensions?.mattermost?.dm).toEqual({ enabled: true, allowFrom: ["alice"] });
  });

  it("accepts an $env: ref for url", () => {
    const parsed = GatewayConfigSchema.safeParse({
      version: 2,
      agents: [
        {
          ...agent,
          extensions: { mattermost: { url: "$env:MATTERMOST_URL", token: "$env:MATTERMOST_BOT_TOKEN" } },
        },
      ],
      extensions: {
        mattermost: { url: "$env:MATTERMOST_URL", token: "$env:MATTERMOST_BOT_TOKEN" },
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects a non-http url and a channel without an agent", () => {
    const base = { version: 2, agents: [agent] };
    expect(
      GatewayConfigSchema.safeParse({
        ...base,
        extensions: { mattermost: { url: "ftp://chat.example.test", token: "t" } },
      }).success
    ).toBe(false);
    expect(
      GatewayConfigSchema.safeParse({
        ...base,
        extensions: {
          mattermost: { url: "https://chat.example.test", token: "t", channels: { c: {} } },
        },
      }).success
    ).toBe(false);
  });
});

describe("bare extension keys", () => {
  it.each(["human-chat", "another-extension"])("parses a bare %s key as an empty block", (id) => {
    const parsed = AgentConfigSchema.parse({
      id: "main",
      name: "Main",
      workspace: "~/main",
      model: { provider: "anthropic", model: "claude" },
      extensions: { [id]: null },
    });
    expect(parsed.extensions).toEqual({ [id]: {} });
  });
});

describe("ScheduleSchema", () => {
  it("requires exactly one schedule kind", () => {
    expect(
      ScheduleSchema.safeParse({ cron: "0 9 * * *", tz: "UTC" }).success
    ).toBe(true);
    expect(
      ScheduleSchema.safeParse({ runAt: "2026-05-11T09:00:00Z" }).success
    ).toBe(true);
    expect(ScheduleSchema.safeParse({}).success).toBe(false);
    expect(
      ScheduleSchema.safeParse({
        cron: "0 9 * * *",
        tz: "UTC",
        runAt: "2026-05-11T09:00:00Z",
      }).success
    ).toBe(false);
    expect(
      ScheduleSchema.safeParse({
        runAt: "2026-05-11T09:00:00Z",
        startAt: "2026-05-01T09:00:00Z",
      }).success
    ).toBe(false);
    expect(ScheduleSchema.safeParse({ runAt: "tomorrow" }).success).toBe(false);
  });
});

describe.each([AgentConfigSchema, AgentYamlConfigSchema])("agent SDK validation", (schema) => {
  it("uses the runtime's default model when an extension SDK has no model", () => {
    const agent = {
      id: "local-agent",
      name: "Local agent",
      workspace: "~/agents/local",
      sdk: "local-echo2",
    };

    expect(schema.parse(agent).model).toEqual({ provider: "local-echo2", model: "default" });
    expect(schema.safeParse({ ...agent, sdk: undefined }).success).toBe(false);
    expect(schema.safeParse({ ...agent, sdk: "Echo!" }).success).toBe(false);
  });

  it.each(["openclaw", "claude"])("rejects the removed %s SDK with migration guidance", (sdk) => {
    const result = schema.safeParse({
      id: "stale",
      name: "Stale",
      workspace: "~/agents/stale",
      model: { provider: "anthropic", model: "claude-sonnet-4" },
      sdk,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(expect.objectContaining({
        path: ["sdk"],
        message: `${sdk} SDK was removed, use pi`,
      }));
    }
  });

  it.each([{}, null, { sessionMode: "fixed" }])("rejects a removed SDK block with migration guidance: %j", (openclaw) => {
    const result = schema.safeParse({
      id: "stale",
      name: "Stale",
      workspace: "~/agents/stale",
      model: { provider: "anthropic", model: "claude-sonnet-4" },
      openclaw,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(expect.objectContaining({
        path: ["openclaw"],
        message: "openclaw SDK was removed, use pi",
      }));
    }
  });
});

describe("AgentConfigSchema model handling", () => {
  it("accepts a complete fallback model and rejects incomplete identities", () => {
    expect(
      AgentConfigSchema.parse({
        id: "fallback-agent",
        name: "Fallback Agent",
        workspace: "~/agents/fallback",
        model: { provider: "anthropic", model: "claude" },
        fallback_model: { provider: "openai", model: "gpt-5" },
      }).fallback_model
    ).toEqual({ provider: "openai", model: "gpt-5" });
    expect(
      AgentConfigSchema.safeParse({
        id: "fallback-agent",
        name: "Fallback Agent",
        workspace: "~/agents/fallback",
        model: { provider: "anthropic", model: "claude" },
        fallback_model: { provider: "openai" },
      }).success
    ).toBe(false);
  });

  it("accepts reasoning as lead-agent thinking config", () => {
    const result = AgentConfigSchema.parse({
      id: "reasoning-agent",
      name: "Reasoning Agent",
      workspace: "~/agents/reasoning",
      model: { provider: "anthropic", model: "claude-sonnet-4" },
      reasoning: "max",
    });

    expect(result.reasoning).toBe("max");
  });

  it("accepts agent-level slack channels without an agent field", () => {
    const result = AgentConfigSchema.safeParse({
      id: "slack-agent",
      name: "Slack Agent",
      workspace: "~/agents/slack",
      model: { provider: "anthropic", model: "claude" },
      extensions: {
        slack: {
          token: "xoxb-test",
          appToken: "xapp-test",
          channels: { C0123456789: { requireMention: false } },
        },
      },
    });

    expect(result.success).toBe(true);
  });

  it("rejects invalid reasoning values", () => {
    const result = AgentConfigSchema.safeParse({
      id: "reasoning-agent",
      name: "Reasoning Agent",
      workspace: "~/agents/reasoning",
      model: { provider: "anthropic", model: "claude-sonnet-4" },
      reasoning: "insane",
    });

    expect(result.success).toBe(false);
  });

  it("parses reflect config shapes and rejects provider without model", () => {
    const base = {
      id: "r",
      name: "R",
      workspace: "~/agents/r",
      model: { provider: "openai", model: "gpt" },
    };
    expect(AgentConfigSchema.parse({ ...base, reflect: true }).reflect).toBe(true);
    expect(
      AgentConfigSchema.parse({ ...base, reflect: { cadence: 5 } }).reflect
    ).toMatchObject({ enabled: true, cadence: 5 });
    expect(
      AgentConfigSchema.safeParse({ ...base, reflect: { provider: "x" } }).success
    ).toBe(false);
  });

  it("accepts dream shorthand and validates model overrides", () => {
    expect(
      AgentConfigSchema.parse({
        id: "dreamer",
        name: "Dreamer",
        workspace: "~/agents/dreamer",
        model: { provider: "openai", model: "gpt" },
        dream: true,
      }).dream
    ).toBe(true);
    expect(
      AgentConfigSchema.parse({
        id: "dreamer",
        name: "Dreamer",
        workspace: "~/agents/dreamer",
        model: { provider: "openai", model: "gpt" },
        dream: { provider: "anthropic", model: "claude" },
      }).dream
    ).toMatchObject({ enabled: true, time: "00:00" });
    expect(
      AgentConfigSchema.safeParse({
        id: "dreamer",
        name: "Dreamer",
        workspace: "~/agents/dreamer",
        model: { provider: "openai", model: "gpt" },
        dream: { provider: "anthropic" },
      }).success
    ).toBe(false);
  });

  it("requires model for Pi agents", () => {
    const result = AgentConfigSchema.safeParse({
      id: "pi-agent",
      name: "Pi Agent",
      workspace: "~/agents/pi",
      sdk: "pi",
    });

    expect(result.success).toBe(false);
  });

  it("accepts description and avatar fields", () => {
    const result = AgentConfigSchema.safeParse({
      id: "test-agent",
      name: "Test Agent",
      description: "A helpful assistant",
      avatar: "🤖",
      workspace: "~/agents/test",
      model: { provider: "anthropic", model: "claude-sonnet-4" },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.description).toBe("A helpful assistant");
      expect(result.data.avatar).toBe("🤖");
    }
  });

  it("accepts agent-level webhooks config", () => {
    const result = AgentConfigSchema.parse({
      id: "webhook-agent",
      name: "Webhook Agent",
      workspace: "~/agents/webhook",
      model: { provider: "anthropic", model: "claude-sonnet-4" },
      webhooks: {
        notion: {
          prompt: "./webhooks/notion.md",
        },
      },
    });

    expect(result.webhooks?.notion.langfuseTracing).toBe(true);
    expect(result.webhooks?.notion.prompt).toBe("./webhooks/notion.md");
    expect(result.webhooks?.notion.maxPayloadSize).toBe(1048576);
  });
});

describe("sandbox config schemas", () => {
  it("applies per-agent sandbox defaults", () => {
    const result = AgentConfigSchema.parse({
      id: "sandbox-agent",
      name: "Sandbox Agent",
      workspace: "~/agents/sandbox",
      model: { provider: "anthropic", model: "claude" },
      sandbox: {},
    });

    expect(result.sandbox).toMatchObject({
      enabled: false,
      durable: false,
      image: "mage-agent:latest",
      memory: "2g",
      cpus: 1,
      idleTimeout: 300,
      maxRunTime: 1800,
      workspaceWritable: false,
    });
  });

  it("keeps legacy timeout as the hard runtime when maxRunTime is absent", () => {
    const result = AgentConfigSchema.parse({
      id: "sandbox-agent",
      name: "Sandbox Agent",
      workspace: "~/agents/sandbox",
      model: { provider: "anthropic", model: "claude" },
      sandbox: { timeout: 1200 },
    });

    expect(result.sandbox).toMatchObject({
      timeout: 1200,
      idleTimeout: 300,
      maxRunTime: 1200,
    });
  });

  it("applies global sandbox defaults", () => {
    const result = GatewayConfigSchema.parse({
      agents: [
        {
          id: "sandbox-agent",
          name: "Sandbox Agent",
          workspace: "~/agents/sandbox",
          model: { provider: "anthropic", model: "claude" },
        },
      ],
      sandbox: {
        network: {},
        mountAllowlist: {
          allowedRoots: ["~/agents"],
        },
      },
    });

    expect(result.sandbox?.network).toEqual({
      name: "mage-agents",
      internal: true,
    });
    expect(result.sandbox?.mountAllowlist?.blockedPatterns).toEqual([
      ".ssh",
      ".gnupg",
      ".aws",
      ".env",
    ]);
  });
});

describe("legacy subagent config", () => {
  it("accepts legacy top-level Merger profiles", () => {
    const result = GatewayConfigSchema.safeParse({
      agents: [],
      subagents: [
        {
          name: "Merger",
          cli: "codex",
          model: "gpt-5.5",
          reasoning: "medium",
          type: "merger",
          runMode: "worktree",
        },
      ],
    });

    expect(result.success).toBe(true);
  });
});

describe("container IPC schemas", () => {
  it("validates the complete agent context protocol shape", () => {
    expect(AgentContextSchema.safeParse({ kind: "discord" }).success).toBe(
      false
    );
    expect(
      AgentContextSchema.safeParse({
        kind: "telegram",
        blocks: [
          {
            type: "metadata",
            channel: "telegram",
            place: "direct message / alice",
            conversationType: "direct_message",
            sender: "alice",
          },
        ],
      }).success
    ).toBe(true);
    expect(AgentContextSchema.safeParse({ kind: "unknown" }).success).toBe(
      false
    );
    expect(
      AgentContextSchema.safeParse({
        kind: "mattermost",
        blocks: [
          {
            type: "metadata",
            channel: "mattermost",
            place: "#support / thread root1",
            conversationType: "thread_reply",
            sender: "@alice",
            conversationId: "root1",
          },
          { type: "channel_name", name: "support" },
          { type: "thread_starter", author: "@bob", content: "hi", timestamp: 0 },
        ],
      }).success
    ).toBe(true);
  });

  it("parses container input and output", () => {
    const input = ContainerInputSchema.parse({
      context: { kind: "web", project: { instructions: "Read the files", filesPath: "/project-files", files: "notes.txt\nUseful notes" } },
      agentId: "sandbox-agent",
      sessionId: "session-1",
      message: "hello",
      workspaceDir: "/workspace",
      sessionDir: "/sessions",
      ipcDir: "/workspace/ipc",
      gatewayUrl: "http://gateway:3000",
      agentToken: "token",
      extensionSystemPrompts: ["Use extension tools when needed."],
      extensionTools: [
        {
          extensionId: "board",
          name: "scratchpad.read",
          description: "Read scratchpad",
          parameters: {
            type: "object",
            properties: {},
          },
        },
      ],
      sdkConfig: {
        sdk: "pi",
        model: { provider: "anthropic", model: "claude" },
      },
    });
    const output = ContainerOutputSchema.parse({ text: "hello back" });

    expect(input.context?.project).toEqual({ instructions: "Read the files", filesPath: "/project-files", files: "notes.txt\nUseful notes" });
    expect(input.workspaceDir).toBe("/workspace");
    expect(output.text).toBe("hello back");
  });

  it("keeps raw file output separate from stream downloads and history files", () => {
    expect(
      ContainerFileOutputRequestSchema.parse({
        type: "file_output",
        path: "/workspace/data/report.csv",
      })
    ).toEqual({ type: "file_output", path: "/workspace/data/report.csv" });

    expect(
      StreamEventSchema.parse({
        type: "file_output",
        fileId: "file-1",
        filename: "report.csv",
        mimeType: "text/csv",
        size: 12,
      })
    ).toMatchObject({ fileId: "file-1" });

    expect(
      HistoryEventSchema.safeParse({
        type: "file_output",
        fileId: "file-1",
        filename: "report.csv",
        mimeType: "text/csv",
        size: 12,
        timestamp: 1,
      }).success
    ).toBe(false);
    expect(
      HistoryEventSchema.parse({
        type: "assistant_file",
        fileId: "file-1",
        filename: "report.csv",
        mimeType: "text/csv",
        size: 12,
        direction: "outbound",
        timestamp: 1,
      })
    ).toMatchObject({ type: "assistant_file", fileId: "file-1" });
  });

  it("validates container runner protocol events", () => {
    expect(
      ContainerRunnerProtocolEventSchema.parse({
        type: "file_output",
        path: "/workspace/data/report.csv",
      })
    ).toMatchObject({ type: "file_output" });

    expect(
      ContainerRunnerProtocolEventSchema.parse({
        type: "assistant_text",
        text: "hello",
        timestamp: 1,
      })
    ).toMatchObject({ type: "assistant_text" });

    expect(
      ContainerRunnerProtocolEventSchema.safeParse({
        type: "assistant_text",
        text: "hello",
      }).success
    ).toBe(false);
  });
});

describe("gateway link contracts", () => {
  const challenge = "A".repeat(43);
  const state = "B".repeat(43);
  const capabilities = { version: 2, extensions: {}, agents: [], multiUser: true };

  it("accepts the optional gatewayLink capability and keeps it optional", () => {
    expect(CapabilitiesResponseSchema.parse(capabilities).gatewayLink).toBeUndefined();
    expect(
      CapabilitiesResponseSchema.parse({ ...capabilities, gatewayLink: { version: 1, method: "loopback-pkce" } }).gatewayLink
    ).toEqual({ version: 1, method: "loopback-pkce" });
    expect(CapabilitiesResponseSchema.safeParse({ ...capabilities, gatewayLink: { version: 2, method: "loopback-pkce" } }).success).toBe(false);
    expect(CapabilitiesResponseSchema.safeParse({ ...capabilities, gatewayLink: { version: 1, method: "device" } }).success).toBe(false);
  });

  it("accepts the optional relayLink capability and keeps it optional", () => {
    expect(CapabilitiesResponseSchema.parse(capabilities).relayLink).toBeUndefined();
    expect(CapabilitiesResponseSchema.parse({ ...capabilities, relayLink: { available: false } }).relayLink).toEqual({ available: false });
    expect(CapabilitiesResponseSchema.safeParse({ ...capabilities, relayLink: { available: "yes" } }).success).toBe(false);
  });

  it("accepts a request with fixed-size challenge and state and rejects unknown fields", () => {
    const base = { challenge, state, callbackUri: "http://127.0.0.1:4000/api/relay/link/callback", deviceLabel: "Laptop" };
    expect(GatewayLinkRequestInputSchema.safeParse(base).success).toBe(true);
    expect(GatewayLinkRequestInputSchema.safeParse({ ...base, challenge: "short" }).success).toBe(false);
    expect(GatewayLinkRequestInputSchema.safeParse({ ...base, origin: "https://evil.test" }).success).toBe(false);
  });

  it("limits the verifier to the PKCE alphabet and length", () => {
    const base = { code: "code", callbackUri: "http://127.0.0.1:4000/api/relay/link/callback" };
    expect(GatewayLinkTokenInputSchema.safeParse({ ...base, verifier: "v".repeat(43) }).success).toBe(true);
    expect(GatewayLinkTokenInputSchema.safeParse({ ...base, verifier: "v".repeat(42) }).success).toBe(false);
    expect(GatewayLinkTokenInputSchema.safeParse({ ...base, verifier: `${"v".repeat(42)}!` }).success).toBe(false);
  });
});

it("accepts queue modes without filling in an omitted mode", () => {
  const agent = { id: "orchard", name: "Orchard", workspace: "/orchard", model: { model: "test" } };
  for (const queueMode of ["steer", "queue", "interrupt"]) {
    expect(AgentConfigSchema.parse({ ...agent, queueMode }).queueMode).toBe(queueMode);
  }
  expect(AgentConfigSchema.parse(agent).queueMode).toBeUndefined();
  expect(AgentConfigSchema.safeParse({ ...agent, queueMode: "replace" }).success).toBe(false);
});

describe("Slack group DM config", () => {
  const tokens = { token: "xoxb-test", appToken: "xapp-test" };

  for (const [bot, schema] of [
    ["agent", SlackAgentConfigSchema],
    ["component", SlackExtensionConfigSchema],
  ] as const) {
    it(`${bot} preserves supported group DM policies`, () => {
      for (const groupDm of [undefined, false, {}, { allow: ["G123"], requireMention: false }]) {
        expect(schema.parse({ ...tokens, groupDm }).groupDm).toEqual(groupDm);
      }
    });

    it(`${bot} rejects invalid group DM policies`, () => {
      for (const groupDm of [true, "disabled", [], { unknown: true }]) {
        expect(schema.safeParse({ ...tokens, groupDm }).success).toBe(false);
      }
    });
  }

  it("only lets the component choose a group DM agent", () => {
    const groupDm = { agent: "support" };
    expect(SlackExtensionConfigSchema.parse({ ...tokens, groupDm }).groupDm).toEqual(groupDm);
    expect(SlackAgentConfigSchema.safeParse({ ...tokens, groupDm }).success).toBe(false);
  });
});
