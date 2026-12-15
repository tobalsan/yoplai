import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import { AgentYamlConfigSchema, GatewayRootConfigSchema } from "@yoplai/shared";

async function writeAgent(dir: string, id: string) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "agent.yaml"),
    `id: ${id}\nname: ${id}\nmodel:\n  provider: test\n  model: test\n`
  );
}

describe("config validation", () => {
  let tmpDir: string | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });
  it("ignores retired root and agent extensions before resolving secrets", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-retired-config-"));
    const workspace = path.join(tmpDir, "agents", "legacy");
    await writeAgent(workspace, "legacy");
    const agentPath = path.join(workspace, "agent.yaml");
    await fs.appendFile(agentPath, "extensions:\n  threadit:\n    token: $env:RETIRED_AGENT_TOKEN\n");
    const configPath = path.join(tmpDir, "yoplai.json");
    const original = JSON.stringify({
      version: 3,
      extensions: {
        board: { enabled: true },
        projects: { root: "old-project-root" },
        threadit: { baseUrl: "$env:RETIRED_ROOT_URL" },
        scheduler: { enabled: false },
      },
    });
    await fs.writeFile(configPath, original);
    vi.stubEnv("YOPLAI_HOME", tmpDir);
    vi.stubEnv("RETIRED_AGENT_TOKEN", undefined);
    vi.stubEnv("RETIRED_ROOT_URL", undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { loadConfig } = await import("./index.js");
      const { resolveStartupConfig } = await import("./validate.js");
      const resolved = await resolveStartupConfig(loadConfig());

      expect(resolved.extensions).toEqual({ scheduler: { enabled: false } });
      expect(resolved.agents[0]?.extensions).not.toHaveProperty("threadit");
      expect(warn.mock.calls).toEqual([["[config] Ignoring retired extensions: board, projects, threadit"]]);
      expect(await fs.readFile(configPath, "utf8")).toBe(original);
      expect(await fs.readFile(agentPath, "utf8")).toContain("$env:RETIRED_AGENT_TOKEN");
    } finally {
      warn.mockRestore();
    }
  });

  it("preserves omitted and explicit queue modes when loading agent YAML", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-queue-config-"));
    const omitted = path.join(tmpDir, "agents", "omitted");
    const queued = path.join(tmpDir, "agents", "queued");
    await writeAgent(omitted, "omitted");
    await writeAgent(queued, "queued");
    await fs.appendFile(path.join(queued, "agent.yaml"), "queueMode: queue\n");
    await fs.writeFile(path.join(tmpDir, "yoplai.json"), JSON.stringify({ version: 3, agents: "agents/*" }));
    vi.stubEnv("YOPLAI_HOME", tmpDir);
    const { loadConfig } = await import("./index.js");
    const modes = Object.fromEntries(loadConfig().agents.map(({ id, queueMode }) => [id, queueMode]));
    expect(modes).toStrictEqual({ omitted: undefined, queued: "queue" });
  });

  it("validates a minimal v3 root config with agent globs", () => {
    const result = GatewayRootConfigSchema.safeParse({
      version: 3,
      agents: "./agents/*",
    });
    expect(result.success).toBe(true);
  });

  it("accepts and strips the legacy pool key from the root config", () => {
    const config = GatewayRootConfigSchema.parse({ version: 3, pool: "./pool/*" });
    expect(config).not.toHaveProperty("pool");
  });

  it("allows omitted agents for empty installs", () => {
    const result = GatewayRootConfigSchema.safeParse({ version: 3 });
    expect(result.success).toBe(true);
  });

  it("keeps legacy records out of v3 discovery shape", () => {
    const result = GatewayRootConfigSchema.safeParse({
      version: 3,
      agents: "./agents/*",
    });
    expect(result.success).toBe(true);
  });

  it("validates agent.yaml fields without workspace", () => {
    const result = AgentYamlConfigSchema.safeParse({
      id: "test-agent",
      name: "Test Agent",
      model: { provider: "anthropic", model: "claude" },
      system_files: ["PERSONA.md", { path: "USER.md", required: false }],
    });
    expect(result.success).toBe(true);
  });

  it("rejects invalid thinkLevel in agent.yaml", () => {
    const result = AgentYamlConfigSchema.safeParse({
      id: "test",
      name: "Test",
      model: { provider: "anthropic", model: "test" },
      thinkLevel: "invalid",
    });
    expect(result.success).toBe(false);
  });

  it("discovers agents from nested glob patterns", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-config-"));
    const home = path.join(tmpDir, "home");
    await fs.mkdir(home, { recursive: true });
    await writeAgent(path.join(home, "teams", "alpha", "bot-a"), "bot-a");
    await writeAgent(path.join(home, "teams", "beta", "bot-b"), "bot-b");
    await fs.writeFile(
      path.join(home, "yoplai.json"),
      JSON.stringify({ version: 3, agents: "teams/**/bot-?" })
    );
    vi.stubEnv("YOPLAI_HOME", home);
    const { loadConfig } = await import("./index.js");
    expect(loadConfig().agents.map((agent) => agent.id)).toEqual([
      "bot-a",
      "bot-b",
    ]);
  });

  it("loads legacy embedded-chat settings without disrupting agent discovery", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-legacy-chat-config-"));
    await writeAgent(path.join(tmpDir, "agents", "legacy-agent"), "legacy-agent");
    await fs.writeFile(path.join(tmpDir, "yoplai.json"), `{
      "version": 3,
      "agentFab": true,
      "extensions": {
        "sessions": { "autoTitleModel": "anthropic/claude-haiku" }
      }
    }`);
    vi.stubEnv("YOPLAI_HOME", tmpDir);
    const { loadConfig } = await import("./index.js");

    const config = loadConfig();

    expect(config.agents.map((agent) => agent.id)).toEqual(["legacy-agent"]);
    expect(config).not.toHaveProperty("agentFab");
    expect(config.extensions?.sessions).toEqual({
      autoTitleModel: "anthropic/claude-haiku",
    });
  });

  // ALG-566 Testing Decisions approve the config-loader seam: YAML parsing
  // catches accepted/rejected configuration, not runner enforcement.
  it("preserves the optional codemode flag and limits from agent YAML", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-config-"));
    for (const id of ["enabled", "disabled", "default"]) {
      const dir = path.join(tmpDir, "agents", id);
      await writeAgent(dir, id);
      if (id !== "default") {
        await fs.appendFile(path.join(dir, "agent.yaml"), `codemode: ${id === "enabled"}\n`);
      }
      if (id === "enabled") {
        await fs.appendFile(path.join(dir, "agent.yaml"), "codemodeLimits:\n  maxToolCalls: 12\n  maxConcurrentToolCalls: 2\n");
      }
    }
    await fs.writeFile(path.join(tmpDir, "yoplai.json"), JSON.stringify({ version: 3 }));
    vi.stubEnv("YOPLAI_HOME", tmpDir);
    const { loadConfig } = await import("./index.js");
    expect(loadConfig().agents.map((agent) => [agent.id, agent.codemode, agent.codemodeLimits])).toEqual([
      ["default", undefined, undefined],
      ["disabled", false, undefined],
      ["enabled", true, { maxToolCalls: 12, maxConcurrentToolCalls: 2 }],
    ]);
  });

  it.each([0, -1, 1.5])("rejects codemode limits that are not positive integers (%s)", (limit) => {
    for (const setting of ["maxToolCalls", "maxConcurrentToolCalls"]) {
      expect(AgentYamlConfigSchema.safeParse({
        id: "test", name: "Test", model: { provider: "test", model: "test" },
        codemodeLimits: { [setting]: limit },
      }).success).toBe(false);
    }
  });

  it("preserves tool deferral overrides from agent YAML without inventing absent settings", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-config-"));
    await writeAgent(path.join(tmpDir, "agents", "configured"), "configured");
    await writeAgent(path.join(tmpDir, "agents", "default"), "default");
    await fs.appendFile(path.join(tmpDir, "agents", "configured", "agent.yaml"), [
      "toolDeferral:",
      "  enabled: false",
      "  alwaysOnTools: [pipedrive.search]",
      "  alwaysOnExtensions: [calendar]",
      "",
    ].join("\n"));
    await fs.writeFile(path.join(tmpDir, "yoplai.json"), JSON.stringify({ version: 3 }));
    vi.stubEnv("YOPLAI_HOME", tmpDir);
    const { loadConfig } = await import("./index.js");

    expect(loadConfig().agents.map((agent) => [agent.id, agent.toolDeferral])).toEqual([
      ["configured", { enabled: false, alwaysOnTools: ["pipedrive.search"], alwaysOnExtensions: ["calendar"] }],
      ["default", undefined],
    ]);
  });

  it("discovers agents from exact directories and brace globs", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-config-"));
    const home = path.join(tmpDir, "home");
    await fs.mkdir(home, { recursive: true });
    await writeAgent(path.join(home, "exact"), "exact");
    await writeAgent(path.join(home, "pool", "red"), "red");
    await writeAgent(path.join(home, "pool", "blue"), "blue");
    await fs.writeFile(
      path.join(home, "yoplai.json"),
      JSON.stringify({ version: 3, agents: ["exact", "pool/{red,blue}"] })
    );
    vi.stubEnv("YOPLAI_HOME", home);
    const { loadConfig } = await import("./index.js");
    expect(loadConfig().agents.map((agent) => agent.id)).toEqual([
      "blue",
      "exact",
      "red",
    ]);
  });

  it("ignores legacy pool config, warns once, and discovers agents when available", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-config-"));
    await fs.mkdir(path.join(tmpDir, "agents"));
    await writeAgent(path.join(tmpDir, "pool", "retired"), "retired");
    await fs.writeFile(
      path.join(tmpDir, "yoplai.json"),
      JSON.stringify({ version: 3, pool: "pool/*" })
    );
    vi.stubEnv("YOPLAI_HOME", tmpDir);
    const { loadConfig, reloadConfig } = await import("./index.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(loadConfig().agents).toEqual([]);
      await writeAgent(path.join(tmpDir, "agents", "local"), "local");
      expect(reloadConfig().agents.map((agent) => agent.id)).toEqual(["local"]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/pool.*ignored/i));
    } finally {
      warn.mockRestore();
    }
  });

  it("defaults missing agents config to $YOPLAI_HOME/agents", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-config-"));
    const home = path.join(tmpDir, "home");
    await fs.mkdir(home, { recursive: true });
    await writeAgent(path.join(home, "agents", "local"), "local");
    await fs.writeFile(
      path.join(home, "yoplai.json"),
      JSON.stringify({ version: 3 })
    );
    vi.stubEnv("YOPLAI_HOME", home);
    const { loadConfig } = await import("./index.js");
    const config = loadConfig();
    expect(config.agents.map((agent) => agent.id)).toEqual(["local"]);
  });

  it("fails clearly when default agents folder is missing", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-config-"));
    const home = path.join(tmpDir, "home");
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(
      path.join(home, "yoplai.json"),
      JSON.stringify({ version: 3 })
    );
    vi.stubEnv("YOPLAI_HOME", home);
    const { loadConfig } = await import("./index.js");
    expect(() => loadConfig()).toThrow(/no valid agents found/);
  });
});
