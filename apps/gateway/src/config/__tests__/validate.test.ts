import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineToolExtension, GatewayConfigSchema, GatewayRootConfigSchema, type Extension } from "@yoplai/shared";
import { loadExtensions } from "../../extensions/registry.js";
import {
  logComponentSummary,
  prepareStartupConfig,
  resolveStartupConfig,
  validateStartupConfig,
} from "../validate.js";

vi.mock("../../model-routing/validate.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../model-routing/validate.js")>(),
  createModelRoutingCatalog: async () => ({ hasChatModel: () => true, hasClassifierModel: () => true, supportedEfforts: () => ["medium", "high"] }),
}));

describe("startup validation", () => {
  describe("Pi-only settings on a CLI runtime", () => {
    const runtime = {
      id: "cli", displayName: "CLI",
      capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: false, fullHistory: false },
      resolveDisplayModel: (agent: { model: unknown }) => agent.model,
      run: async () => ({ text: "ok" }),
    };
    const extension = { ...defineToolExtension({ id: "cli-fixture", displayName: "CLI", description: "fixture", requiredSecrets: [], configSchema: z.object({}), createTools: () => [] }), getRuntimes: () => [runtime] } as unknown as Extension;
    const configWith = (agent: Record<string, unknown>) => GatewayConfigSchema.parse({
      version: 2,
      modelRouting: {
        mode: "enforce", version: "v1", floor: [],
        table: [{ id: "work", definition: "Real work", examples: ["Build a report"], pool: "prefer_chatgpt",
          claude: { provider: "anthropic", model: "claude", effort: "medium" },
          chatgpt: { provider: "openai", model: "gpt", effort: "high" } }],
      },
      agents: [{ id: "lode", name: "Lode", workspace: "~/agents/lode", sdk: "cli", ...agent }],
    });
    const capture = async (config: ReturnType<typeof configWith>) => {
      const lines: string[] = [];
      const spies = (["error", "log", "info"] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); }));
      try { const prepared = await prepareStartupConfig(config, [extension]); return { prepared, lines }; }
      finally { spies.forEach((spy) => spy.mockRestore()); }
    };

    it("keeps the agent routable and logs one info line naming the inactive settings", async () => {
      const { prepared, lines } = await capture(configWith({ codemode: true }));
      expect(prepared.resolvedConfig.agents.map((agent) => agent.id)).toEqual(["lode"]);
      expect(lines.some((line) => line.includes("Runtime config invalid"))).toBe(false);
      const info = lines.filter((line) => line.includes("inactive"));
      expect(info).toHaveLength(1);
      expect(info[0]).toContain("codemode");
    });

    it("does not abort startup over a stale model routing category on a CLI agent", async () => {
      const { lines } = await capture(configWith({ modelRouting: { enabled: true, categories: ["gone"] } }));
      expect(lines.some((line) => line.includes("Runtime config invalid"))).toBe(false);
    });
  });

  it("ignores the removed externalLogins setting, including on a multi-user gateway", async () => {
    const root = GatewayRootConfigSchema.parse({ version: 3, externalLogins: ["pi"] });
    const singleUser = GatewayConfigSchema.parse({ ...root, agents: [] });
    const multiUser = GatewayConfigSchema.parse({
      ...singleUser,
      extensions: { multiUser: { enabled: true, sessionSecret: "fixture-session-secret-at-least-32-characters", emailAndPassword: { enabled: true } } },
    });

    await expect(prepareStartupConfig(singleUser, [])).resolves.not.toHaveProperty("resolvedConfig.externalLogins");
    await expect(prepareStartupConfig(multiUser, [])).resolves.not.toHaveProperty("resolvedConfig.externalLogins");
  });

  it("keeps a personal-only token extension enabled while checking shared settings", async () => {
    const extension = defineToolExtension({ id: "personal", displayName: "Personal", description: "fixture", requiredSecrets: ["apiKey"], configSchema: z.object({ apiKey: z.string().min(1), baseUrl: z.string().url() }), createTools: () => [] });
    const config = GatewayConfigSchema.parse({ version: 2, agents: [{ id: "main", name: "Main", workspace: "~/agents/main", model: { provider: "anthropic", model: "claude" }, extensions: { personal: { enabled: true, baseUrl: "https://fixture.test" } } }] });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const prepared = await prepareStartupConfig(config, [extension]);
      expect(prepared.summary.loaded).toEqual(["personal"]);
      expect(prepared.resolvedConfig.agents[0].extensions?.personal).toEqual({ enabled: true, baseUrl: "https://fixture.test" });
      expect(logged).not.toHaveBeenCalled();
      config.agents[0].extensions!.personal = { enabled: true, baseUrl: "invalid" };
      await prepareStartupConfig(config, [extension]);
      expect(logged).toHaveBeenCalledOnce();
    } finally { logged.mockRestore(); }
  });
  it("warns for missing agent extensions without failing startup", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.join(" "));
    };

    try {
      const config = GatewayConfigSchema.parse({
        version: 2,
        extensionsPath: await mkdtemp(path.join(tmpdir(), "yoplai-empty-extensions-")),
        agents: [
          {
            id: "main",
            name: "Main",
            workspace: "~/agents/main",
            model: { provider: "anthropic", model: "claude" },
            extensions: {
              missing: {
                enabled: true,
              },
            },
          },
        ],
      });

      const extensions = await loadExtensions(config);
      // Canvas is a core extension; optional extensions must be opted in.
      await expect(validateStartupConfig(config, extensions)).resolves.toEqual({
        loaded: ["canvas", "sessionHistory", "deviceTools", "webhooks", "subagents", "human-chat"],
        skipped: [],
      });
      expect(
        warnings.flatMap((warning) => {
          try {
            const entry: unknown = JSON.parse(warning);
            return entry !== null && typeof entry === "object" &&
              "msg" in entry && typeof entry.msg === "string" &&
              entry.msg.startsWith("[extensions]") ? [entry] : [];
          } catch {
            return [];
          }
        })
      ).toEqual([
        expect.objectContaining({
          level: "warn",
          msg: '[extensions] agent "main" references unknown extension "missing"',
          agentId: "main",
          extensionId: "missing",
        }),
      ]);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("rejects duplicate agent ids", async () => {
    const config = GatewayConfigSchema.parse({
      version: 2,
      agents: [
        {
          id: "main",
          name: "Main",
          workspace: "~/agents/main",
          model: { provider: "anthropic", model: "claude" },
        },
        {
          id: "main",
          name: "Main 2",
          workspace: "~/agents/main-2",
          model: { provider: "anthropic", model: "claude" },
        },
      ],
      extensions: {
        scheduler: { enabled: true },
      },
    });

    const extensions = await loadExtensions(config);
    await expect(validateStartupConfig(config, extensions)).rejects.toThrow(
      'Duplicate agent id "main"'
    );
  });

  it("rejects unknown component agent references", async () => {
    const config = GatewayConfigSchema.parse({
      version: 2,
      agents: [
        {
          id: "main",
          name: "Main",
          workspace: "~/agents/main",
          model: { provider: "anthropic", model: "claude" },
        },
      ],
      extensions: {
        discord: {
          enabled: true,
          token: "discord-token",
          channels: {
            "123": { agent: "missing" },
          },
        },
      },
    });

    const extensions = await loadExtensions(config);
    await expect(validateStartupConfig(config, extensions)).rejects.toThrow(
      'references unknown agent "missing"'
    );
  });

  it("rejects unknown agents in mattermost channel and dm routes", async () => {
    const config = GatewayConfigSchema.parse({
      version: 2,
      agents: [
        {
          id: "main",
          name: "Main",
          workspace: "~/agents/main",
          model: { provider: "anthropic", model: "claude" },
        },
      ],
      extensions: {
        mattermost: {
          url: "https://chat.example.test",
          token: "mattermost-token",
          channels: { chan1: { agent: "main" } },
          dm: { agent: "ghost" },
        },
      },
    });

    const extensions = await loadExtensions(config);
    await expect(validateStartupConfig(config, extensions)).rejects.toThrow(
      'Component "mattermost" dm references unknown agent "ghost"'
    );
  });

  it("resolves the mattermost bot token from $env:", async () => {
    process.env.TEST_MATTERMOST_BOT_TOKEN = "mm-resolved";
    const config = GatewayConfigSchema.parse({
      version: 2,
      agents: [
        {
          id: "main",
          name: "Main",
          workspace: "~/agents/main",
          model: { provider: "anthropic", model: "claude" },
          extensions: {
            mattermost: {
              url: "https://chat.example.test",
              token: "$env:TEST_MATTERMOST_BOT_TOKEN",
            },
          },
        },
      ],
      extensions: {
        mattermost: {
          url: "https://chat.example.test",
          token: "$env:TEST_MATTERMOST_BOT_TOKEN",
        },
      },
    });

    try {
      await expect(resolveStartupConfig(config)).resolves.toMatchObject({
        agents: [
          expect.objectContaining({
            extensions: { mattermost: expect.objectContaining({ token: "mm-resolved" }) },
          }),
        ],
        extensions: {
          mattermost: expect.objectContaining({ token: "mm-resolved" }),
        },
      });
    } finally {
      delete process.env.TEST_MATTERMOST_BOT_TOKEN;
    }
  });

  it("returns loaded and skipped component summary", async () => {
    const config = GatewayConfigSchema.parse({
      version: 2,
      extensionsPath: await mkdtemp(path.join(tmpdir(), "yoplai-empty-extensions-")),
      agents: [
        {
          id: "main",
          name: "Main",
          workspace: "~/agents/main",
          model: { provider: "anthropic", model: "claude" },
        },
      ],
      extensions: {
        scheduler: { enabled: true },
        heartbeat: { enabled: true },
      },
    });

    const extensions = await loadExtensions(config);
    await expect(validateStartupConfig(config, extensions)).resolves.toEqual({
      loaded: ["canvas", "sessionHistory", "deviceTools", "webhooks", "subagents", "human-chat", "scheduler", "heartbeat"],
      skipped: [],
    });
  });

  it("logs component summary", () => {
    const info: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      info.push(args.join(" "));
    };

    try {
      logComponentSummary({ loaded: ["scheduler"], skipped: ["discord"] });
    } finally {
      console.log = original;
    }

    expect(info).toHaveLength(2);
  });

  it("resolves agent $env: references from agent-local .env", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "yoplai-agent-env-"));
    await writeFile(
      path.join(dir, ".env"),
      "ONECLI_TOKEN=agent-onecli\nSLACK_BOT_TOKEN=agent-slack\nSLACK_APP_TOKEN=agent-app\nIRC_PASSWORD=agent-irc\nIRC_NICKSERV_PASSWORD=agent-nickserv\n"
    );

    const config = GatewayConfigSchema.parse({
      version: 2,
      agents: [
        {
          id: "main",
          name: "Main",
          workspace: dir,
          model: { provider: "anthropic", model: "claude" },
          onecliToken: "$env:ONECLI_TOKEN",
          extensions: {
            slack: {
              token: "$env:SLACK_BOT_TOKEN",
              appToken: "$env:SLACK_APP_TOKEN",
            },
            irc: {
              host: "irc.example.com",
              nick: "main-bot",
              password: "$env:IRC_PASSWORD",
              nickservPassword: "$env:IRC_NICKSERV_PASSWORD",
            },
          },
        },
      ],
      extensions: {},
    });

    await expect(resolveStartupConfig(config)).resolves.toMatchObject({
      agents: [
        expect.objectContaining({
          onecliToken: "agent-onecli",
          extensions: { slack: expect.objectContaining({
            token: "agent-slack",
            appToken: "agent-app",
          }),
          irc: expect.objectContaining({
            password: "agent-irc",
            nickservPassword: "agent-nickserv",
          }) },
        }),
      ],
    });
  });

  it("returns a resolved runtime config", async () => {
    process.env.TEST_RUNTIME_SECRET = "resolved-value";

    const config = GatewayConfigSchema.parse({
      version: 2,
      agents: [
        {
          id: "main",
          name: "Main",
          workspace: "~/agents/main",
          model: { provider: "anthropic", model: "claude" },
        },
      ],
      extensions: {
        discord: {
          enabled: true,
          token: "$env:TEST_RUNTIME_SECRET",
          channels: {
            "123": { agent: "main" },
          },
        },
      },
    });

    await expect(resolveStartupConfig(config)).resolves.toMatchObject({
      extensions: {
        discord: expect.objectContaining({
          token: "resolved-value",
        }),
      },
    });

    delete process.env.TEST_RUNTIME_SECRET;
  });

  it("logs an error but starts when an extension rejects agent config", async () => {
    const config = GatewayConfigSchema.parse({
      version: 2,
      agents: [
        {
          id: "main",
          name: "Main",
          workspace: "~/agents/main",
          model: { provider: "anthropic", model: "claude" },
          extensions: {
            sample: {
              enabled: true,
            },
          },
        },
      ],
      extensions: {},
    });
    const extension: Extension = {
      id: "sample",
      displayName: "Sample",
      description: "Sample extension",
      dependencies: [],
      configSchema: GatewayConfigSchema,
      routePrefixes: [],
      validateConfig: () => ({ valid: true, errors: [] }),
      validateAgentConfigs: () => ({
        valid: false,
        errors: ['Extension "sample" for agent "main" missing required secret "apiKey"'],
      }),
      registerRoutes: () => undefined,
      start: async () => undefined,
      stop: async () => undefined,
      capabilities: () => [],
    };

    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.join(" "));
    };
    try {
      await expect(prepareStartupConfig(config, [extension])).resolves.toBeDefined();
    } finally {
      console.error = originalError;
    }
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!)).toMatchObject({
      level: "error",
      msg: "Extension config invalid; disabled for agent",
      extensionId: "sample",
      message: 'Extension "sample" for agent "main" missing required secret "apiKey"',
    });
  });
});
