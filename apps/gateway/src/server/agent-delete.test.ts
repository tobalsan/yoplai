import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { writeTestAgent } from "../test-utils/v3-config.js";

const jsonWrite = (method: string, body: unknown): RequestInit => ({
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

it("protects the main and last active agents, then trashes an eligible agent", async () => {
  const gateway = await startDurableTestGateway({
    additionalAgents: [{ id: "scout" }], extraConfig: { agentManagement: false },
  });
  const list = async () => (await gateway.request("local", "/api/agents")).json();
  const remove = () => gateway.request("local", "/api/agents/pilot", { method: "DELETE" });
  try {
    expect(await list()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "pilot", canDelete: true }),
    ]));
    const main = "/api/me/main-agent";
    expect((await gateway.request("local", main, jsonWrite("PUT", { mainAgentId: "pilot" }))).status).toBe(200);
    const protectedAgent = await remove();
    expect(protectedAgent.status).toBe(409);
    expect(await protectedAgent.json()).toMatchObject({ error: "main_agent" });
    expect((await gateway.request("local", main, jsonWrite("PUT", { mainAgentId: "scout" }))).status).toBe(200);
    gateway.setSingleAgentMode("pilot");
    const last = await remove();
    expect(last.status).toBe(409);
    expect(await last.json()).toMatchObject({ error: "last_agent" });
    gateway.setSingleAgentMode(null);
    await expect(fs.stat(path.join(gateway.home, "agents", "pilot", "agent.yaml"))).resolves.toBeDefined();

    expect((await remove()).status).toBe(200);
    expect(await list()).toEqual([expect.objectContaining({ id: "scout" })]);
    expect((await remove()).status).toBe(404);
    const root = path.join(gateway.home, "trash", "agents");
    const entries = await fs.readdir(root);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/^pilot-/);
    await expect(fs.stat(path.join(root, entries[0], "workspace", "agent.yaml.trashed"))).resolves.toBeDefined();
    await expect(fs.stat(path.join(gateway.home, "agents", "pilot"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("protects nested workspaces and keeps restored agents out of recursive discovery while trashed", async () => {
  const gateway = await startDurableTestGateway({ additionalAgents: [{ id: "scout" }, { id: "nested" }] });
  const config = path.join(gateway.home, "yoplai.json");
  const workspace = path.join(gateway.home, "agents", "pilot");
  const nested = path.join(workspace, "nested");
  try {
    await fs.rename(path.join(gateway.home, "agents", "nested"), nested);
    const raw = JSON.parse(await fs.readFile(config, "utf8"));
    await fs.writeFile(config, JSON.stringify({ ...raw, agents: "**" }));
    const { loadConfig, reloadConfig } = await import("../config/index.js");
    reloadConfig();
    const remove = () => gateway.request("local", "/api/agents/pilot", { method: "DELETE" });
    const guarded = await remove();
    expect(guarded.status).toBe(409);
    expect(await guarded.json()).toMatchObject({ error: "contains_agent" });
    expect((await (await gateway.request("local", "/api/agents")).json()).map(({ id }: { id: string }) => id).sort())
      .toEqual(["nested", "pilot", "scout"]);
    await expect(fs.stat(path.join(nested, "agent.yaml"))).resolves.toBeDefined();

    await fs.rename(nested, path.join(gateway.home, "agents", "nested"));
    reloadConfig();
    const result = await remove();
    expect(result.status).toBe(200);
    const { entry } = await result.json();
    expect(loadConfig(config).agents.map(({ id }) => id).sort()).toEqual(["nested", "scout"]);
    const { restoreTrashedAgent } = await import("../agent-management/trash.js");
    await writeTestAgent(gateway.home, { id: "pilot" });
    await expect(restoreTrashedAgent(gateway.home, entry)).rejects.toThrow('Agent ID "pilot" is already in use.');
    await fs.rm(workspace, { recursive: true });
    await restoreTrashedAgent(gateway.home, entry);
    expect(loadConfig(config).agents.map(({ id }) => id).sort()).toEqual(["nested", "pilot", "scout"]);
  } finally {
    await gateway.close();
  }
}, 15_000);

it("aborts a running Durable tool before archiving the agent", async () => {
  let enter!: () => void;
  let abort!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const aborted = new Promise<void>((resolve) => { abort = resolve; });
  const gateway = await startDurableTestGateway({
    additionalAgents: [{ id: "scout" }],
    extraYaml: "toolDeferral: { enabled: false }",
    fixture: { extension: defineExtension({
      name: "agent-trash-test",
      tools: [defineTool({
        name: "wait_for_cancellation", description: "Wait for cancellation.", parameters: { type: "object" },
        async execute(_args, _api, context) {
          context.abortSignal?.addEventListener("abort", abort, { once: true });
          enter();
          await aborted;
          return { output: [] };
        },
      })],
    }) },
  });
  try {
    gateway.script({ tool: "wait_for_cancellation", id: "held" });
    expect((await gateway.postMessage("local", "Wait here.", { clientSendId: "waiting" })).status).toBe(202);
    await entered;
    const deletion = gateway.request("local", "/api/agents/pilot", {
      method: "DELETE", signal: AbortSignal.timeout(6_000),
    });
    await Promise.race([aborted, deletion.then(() => {
      throw new Error("Delete completed without aborting the running tool.");
    })]);
    expect((await deletion).status).toBe(200);
    expect((await gateway.request("local", "/api/agents/pilot/history")).status).toBe(404);
  } finally {
    abort();
    await gateway.close();
  }
}, 15_000);

it("puts the agent back when reference cleanup fails, then allows deletion to be retried", async () => {
  const gateway = await startDurableTestGateway({ additionalAgents: [{ id: "scout" }] });
  const order = "/api/me/sidebar-order";
  const layout = { agentIds: ["pilot", "scout"], pinned: ["pilot"], groups: [] };
  const remove = () => gateway.request("local", "/api/agents/pilot", { method: "DELETE" });
  try {
    expect((await gateway.request("local", order, jsonWrite("PUT", layout))).status).toBe(200);
    const rename = fs.rename.bind(fs);
    const diskFault = vi.spyOn(fs, "rename").mockImplementation((from, to) => {
      if (to === path.join(gateway.home, "sidebar-order.json")) {
        return Promise.reject(Object.assign(new Error("sidebar write failed"), { code: "EIO" }));
      }
      return rename(from, to);
    });
    try {
      expect((await remove()).status).toBe(500);
    } finally {
      diskFault.mockRestore();
    }
    expect((await gateway.request("local", "/api/agents/pilot")).status).toBe(200);
    await expect(fs.stat(path.join(gateway.home, "agents", "pilot", "agent.yaml"))).resolves.toBeDefined();
    expect(await (await gateway.request("local", order)).json()).toMatchObject(layout);
    expect((await remove()).status).toBe(200);
    expect(await (await gateway.request("local", order)).json()).toMatchObject({
      agentIds: ["scout"], pinned: [], groups: [],
    });
  } finally {
    await gateway.close();
  }
}, 15_000);

it("restores a custom workspace with its discovery rule, conversations and memory through the CLI", async () => {
  const gateway = await startDurableTestGateway({
    additionalAgents: [{ id: "scout" }], keeper: { idleMs: 60_000, turns: 1 },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue(JSON.stringify({
    topics: [{ kind: "open", title: "Garden inspection", note: "Inspect the east gate." }],
  }));
  const workspace = path.join(gateway.home, "custom", "pilot");
  const config = path.join(gateway.home, "yoplai.json");
  const rule = "custom/pilot";
  const readConfig = async () => JSON.parse(await fs.readFile(config, "utf8"));
  const order = "/api/me/sidebar-order";
  const log = vi.spyOn(console, "log");
  try {
    await fs.mkdir(path.dirname(workspace));
    await fs.rename(path.join(gateway.home, "agents", "pilot"), workspace);
    await fs.writeFile(config, JSON.stringify({ ...await readConfig(), agents: ["agents/scout", rule] }));
    const configTarget = path.join(gateway.home, "config", "gateway.json");
    await fs.mkdir(path.dirname(configTarget));
    await fs.rename(config, configTarget);
    await fs.symlink(configTarget, config);
    const { reloadConfig } = await import("../config/index.js");
    reloadConfig();
    gateway.script("The east gate inspection is on the list.");
    expect((await gateway.send("local", "Inspect the east gate.", { clientSendId: "gate" })).status).toBe(202);
    const memory = async () => (await gateway.request("local", "/api/agents/pilot/memory")).json();
    await vi.waitFor(async () => expect(await memory()).toMatchObject({
      topics: [{ title: "Garden inspection", note: "Inspect the east gate." }],
    }));
    const durable = path.join(gateway.home, "agents", "pilot", "durable", "agent.sqlite");
    await expect(fs.stat(durable)).resolves.toBeDefined();
    expect((await gateway.request("local", order, jsonWrite("PUT", {
      agentIds: ["pilot", "scout"], pinned: ["pilot"],
      groups: [{ id: "garden", name: "Garden", agentIds: ["pilot", "scout"] }],
    }))).status).toBe(200);

    const rename = fs.rename.bind(fs);
    const crossVolume = vi.spyOn(fs, "rename").mockImplementation((from, to) => {
      if (from === workspace && String(to).endsWith("/workspace")) {
        return Promise.reject(Object.assign(new Error("cross-device link"), { code: "EXDEV" }));
      }
      return rename(from, to);
    });
    try {
      const deleted = await gateway.request("local", "/api/agents/pilot", { method: "DELETE" });
      expect(deleted.status, await deleted.text()).toBe(200);
    } finally {
      crossVolume.mockRestore();
    }

    const trash = path.join(gateway.home, "trash", "agents");
    const [entry] = await fs.readdir(trash);
    const archived = path.join(trash, entry);
    expect(JSON.parse(await fs.readFile(path.join(archived, "manifest.json"), "utf8"))).toMatchObject({
      id: "pilot", name: "pilot", originalWorkspace: workspace, discoveryRule: rule, externalDurable: true,
      sidebarUsers: ["local"], mainAgentUsers: [], deletedBy: "local",
    });
    await expect(fs.stat(path.join(archived, "data", "durable", "agent.sqlite"))).resolves.toBeDefined();
    await expect(fs.stat(durable)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readConfig()).agents).toEqual(["agents/scout"]);

    const { Command } = await import("commander");
    const { registerAgentsMigrateCommands } = await import("../cli/agents-migrate.js");
    async function cli(...args: string[]) {
      const program = new Command().exitOverride();
      registerAgentsMigrateCommands(program);
      await program.parseAsync(["agents", ...args], { from: "user" });
    }
    await cli("trash");
    expect(log).toHaveBeenCalledWith(expect.stringContaining(entry));
    const { restoreTrashedAgent } = await import("../agent-management/trash.js");
    await fs.mkdir(workspace);
    await expect(restoreTrashedAgent(gateway.home, entry)).rejects.toThrow("original workspace is already in use");
    await fs.rmdir(workspace);
    await cli("restore", entry);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("config reload or restart"));

    reloadConfig();
    await gateway.restart();
    expect((await readConfig()).agents).toEqual(["agents/scout", rule]);
    expect(await fs.readlink(config)).toBe(configTarget);
    const agents: { id: string }[] = await (await gateway.request("local", "/api/agents")).json();
    expect(agents.map(({ id }) => id).sort()).toEqual(["pilot", "scout"]);
    expect(JSON.stringify(await gateway.history("local"))).toContain("The east gate inspection is on the list.");
    expect(await memory()).toMatchObject({ topics: [{ title: "Garden inspection", note: "Inspect the east gate." }] });
    expect(await (await gateway.request("local", order)).json()).toMatchObject({
      agentIds: ["scout"], pinned: [], groups: [{ id: "garden", name: "Garden", agentIds: ["scout"] }],
    });
  } finally {
    log.mockRestore();
    complete.mockRestore();
    await gateway.close();
  }
}, 20_000);
