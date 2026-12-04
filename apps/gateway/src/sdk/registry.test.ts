import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentConfigSchema, GatewayConfigSchema, type AgentRuntime, type Extension } from "@yoplai/shared";
import { setLoadedConfig } from "../config/index.js";
import { ExtensionRuntime } from "../extensions/runtime.js";
import { getSdkAdapter, listAgentRuntimes } from "./registry.js";
import type { SdkRunParams } from "./types.js";

vi.mock("../extensions/registry.js", () => ({ getExtensionRuntime: () => extensions }));
const extensions = new ExtensionRuntime();

function publish(runtime: AgentRuntime): void {
  const extension: Extension = {
    id: "local-tools", displayName: "Local tools", description: "Test runtime", dependencies: [],
    configSchema: z.object({}), routePrefixes: [],
    validateConfig: () => ({ valid: true, errors: [] }),
    registerRoutes: () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
    capabilities: () => [],
    getSystemPromptContributions: () => "Extension-only marker",
    getRuntimes: () => [runtime],
  };
  extensions.publish([extension]);
}

const echo: AgentRuntime = {
  id: "echo",
  displayName: "Local Echo",
  capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: false, fullHistory: false },
  resolveDisplayModel: (agent) => agent.model,
  run: async ({ message }) => ({ text: message }),
};

it("advertises core and extension runtimes with their declared features and discovery hooks", () => {
  publish({
    ...echo, features: { autoTitle: true, modelRouting: undefined }, singleUserOnly: true,
    status: async () => ({ installed: true }),
    listModels: async () => [{ id: "named-model" }],
  });
  expect(listAgentRuntimes()).toEqual([
    {
      id: "pi", displayName: "Pi Agent",
      features: { modelRouting: true, fallbackModel: true, codemode: true, toolDeferral: true, autoTitle: true },
      singleUserOnly: false, hasStatus: false, hasListModels: false,
    },
    {
      id: "echo", displayName: "Local Echo",
      features: { modelRouting: false, fallbackModel: false, codemode: false, toolDeferral: false, autoTitle: true },
      singleUserOnly: true, hasStatus: true, hasListModels: true,
    },
  ]);
});

it("passes through attributed input and nudge and builds the runtime prompt in host order", async () => {
  const home = await fs.mkdtemp(path.join(process.cwd(), "node_modules/runtime-prompt-"));
  const homeDir = vi.spyOn(os, "homedir").mockReturnValue(home);
  try {
    const workspaceDir = path.join(home, "workspace");
    const writeSkill = async (directory: string, name: string, description: string) => {
      const dir = path.join(directory, name);
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, "SKILL.md");
      await fs.writeFile(file, `---\nname: ${name}\ndescription: ${description}\n---\nSkill body.\n`);
      return file;
    };
    const visible = await writeSkill(path.join(workspaceDir, "skills"), "visible", "Visible fixture skill");
    await writeSkill(path.join(workspaceDir, "skills"), "disabled", "Disabled fixture skill");
    const global = await writeSkill(path.join(home, ".agents", "skills"), "global-skill", "Global fixture skill");
    await fs.writeFile(path.join(workspaceDir, "PERSONA.md"), "Persona from system files.");
    const agent = AgentConfigSchema.parse({
      id: "echo-agent", name: "Scout", role: "Reader", description: "Explains local files.",
      workspace: workspaceDir, sdk: "echo", system_files: ["PERSONA.md"],
      reflect: true, skills: { disabled: ["disabled"] },
    });
    setLoadedConfig(GatewayConfigSchema.parse({ agents: [agent] }));
    vi.stubEnv("YOPLAI_HOME", home);
    const message = "[from Alex via web]\nFirst input\n\n[from Bea via web]\nSecond input";
    const nudge = "Review the draft before sending.";
    const observed: unknown[] = [];
    const prompts: Awaited<ReturnType<Parameters<AgentRuntime["run"]>[0]["host"]["systemPrompt"]>>[] = [];
    publish({
      ...echo,
      async run(params) {
        observed.push([params.message, params.nudge]);
        prompts.push(await params.host.systemPrompt());
        return { text: "ok" };
      },
    });
    const params: SdkRunParams = {
      agentId: agent.id, agent, sessionId: "prompt", workspaceDir, message, nudge, extensionRuntime: extensions,
      context: { kind: "web", name: "Alex" }, abortSignal: new AbortController().signal,
      onEvent() {}, onHistoryEvent() {},
    };
    const adapter = getSdkAdapter("echo");
    await adapter.run(params);
    await adapter.run({ ...params, agent: { ...agent, globalSkills: true } });
    expect(observed).toEqual([[message, nudge], [message, nudge]]);
    const [first, second] = prompts;
    const rendered = "[USER CONTEXT]\ncontext: web UI\nname: Alex\n[END USER CONTEXT]";
    expect(first.renderedContext).toBe(rendered);
    expect(first.text).toMatch(/^You are Scout, a Yoplai agent\.\nRole: Reader\nExplains local files\./);
    expect(first.text).toContain(`Workspace: ${workspaceDir}\nRuntime: Local Echo`);
    const sections = ["Runtime: Local Echo", "Persona from system files.", rendered, "This appears to be your first launch", "Extension-only marker", "## Self-improvement", "Conversation files: ", `- visible: Visible fixture skill (${visible})`];
    const positions = sections.map((section) => first.text.indexOf(section));
    expect(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1]))).toBe(true);
    expect(first.text).not.toContain("Disabled fixture skill");
    expect(first.text).not.toContain("Global fixture skill");
    expect(first.text).toContain(`Conversation files: ${home}${path.sep}conversation-files${path.sep}`);
    expect(first.text).toContain("Download and edit files here; use send_file to share the result with the user.");
    expect(second.text).not.toContain("This appears to be your first launch");
    expect(second.text).toContain(`- global-skill: Global fixture skill (${global})`);
  } finally {
    homeDir.mockRestore();
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  }
});

it.each(["return", "throw", "abort"])("revokes the legacy runtime's MCP endpoint after %s", async (end) => {
  const { closeRuntimeToolServer } = await import("../runtime-tools/server.js");
  const abort = new AbortController();
  let ping: (() => Promise<Response>) | undefined;
  publish({
    ...echo,
    async run({ host }) {
      const mcp = await host.mcp?.();
      if (!mcp) throw new Error("Runtime has no MCP endpoint");
      ping = () => fetch(mcp.url, {
        method: "POST", headers: { authorization: `Bearer ${mcp.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(await ping()).toHaveProperty("status", 200);
      if (end === "throw") throw new Error("fixture failed");
      if (end === "abort") {
        abort.abort();
        expect(await ping()).toHaveProperty("status", 401);
      }
      return { text: "done", aborted: end === "abort" };
    },
  });
  const agent = AgentConfigSchema.parse({ id: "reader", name: "Reader", sdk: "echo", workspace: "." });
  const result = () => getSdkAdapter("echo").run({
    agentId: agent.id, agent, sessionId: "orchard", workspaceDir: process.cwd(), message: "Check tools",
    extensionRuntime: extensions, abortSignal: abort.signal, onEvent() {}, onHistoryEvent() {},
  });
  try {
    if (end === "throw") await expect(result()).rejects.toThrow("fixture failed");
    else await expect(result()).resolves.toEqual({ text: "done", aborted: end === "abort" });
    expect(await ping?.()).toHaveProperty("status", 401);
  } finally {
    await closeRuntimeToolServer();
  }
});
