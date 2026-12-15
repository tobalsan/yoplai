import { platformName } from "@yoplai/shared/branding";
import fs from "node:fs/promises";
import path from "node:path";
import { Hono, type Context } from "hono";
import { getActiveAgents, getAgent, getAgents, loadConfig } from "../config/index.js";
import { pauseAgentRuns } from "../agents/runner.js";
import { SidebarOrderStore, sidebarReferencesAgent } from "../durable-mode/sidebar-order-store.js";
import type { DurableWeb } from "../durable/web.js";
import { reloadAfterExtensionWrite } from "../extensions/reload.js";
import { logError } from "../logging.js";
import { MainAgentPreferenceStore } from "../main-agent/store.js";
import { AgentManagementError, readAgentOwner, withAgentsLock } from "./files.js";
import type { agentManagementRequest } from "./request.js";
import { containsPath, moveAgentToTrash } from "./trash.js";

async function referenceUsers(home: string, id: string) {
  const folders = await fs.readdir(path.join(home, "sessions", "users"), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const userIds = [undefined, ...folders.filter((dir) => dir.isDirectory() && /^[\w-]{1,100}$/.test(dir.name)).map((dir) => dir.name)];
  const references = await Promise.all(userIds.map(async (userId) => {
    const sidebar = new SidebarOrderStore(home, userId);
    const main = new MainAgentPreferenceStore(home, userId);
    const [layout, preference] = await Promise.all([sidebar.read(), main.get()]);
    return { userId, sidebar, main, inLayout: sidebarReferencesAgent(layout, id), isMain: preference?.mainAgentId === id };
  }));
  return {
    sidebarUsers: references.filter((item) => item.inLayout).map(({ userId }) => userId ?? "local"),
    mainAgentUsers: references.filter((item) => item.isMain).map(({ userId }) => userId ?? "local"),
    async clear(onRollback: (restore: () => Promise<void>) => void) {
      for (const item of references) {
        const restoreSidebar = await item.sidebar.removeAgent(id);
        if (restoreSidebar) onRollback(restoreSidebar);
        const restoreMain = await item.main.removeAgent(id);
        if (restoreMain) onRollback(restoreMain);
      }
    },
  };
}

export function createAgentDeleteRoutes(deps: {
  home: string;
  requester(c: Context): ReturnType<typeof agentManagementRequest>;
}) {
  const routes = new Hono();
  routes.delete("/agents/:id", async (c) => {
    const id = c.req.param("id");
    try {
      const result = await withAgentsLock(path.join(deps.home, "agents"), async () => {
        const agent = getAgent(id);
        if (!agent) throw new AgentManagementError("agent_not_found", 404, "Agent not found.");
        const requester = await deps.requester(c);
        if (!requester.canDeleteAgent(readAgentOwner(agent.workspace))) {
          throw new AgentManagementError("forbidden", 403, "You do not have permission to delete this agent.");
        }
        const deletedBy = requester.actor?.userId ?? "local";
        const userId = requester.multiUser ? deletedBy : undefined;
        const main = await new MainAgentPreferenceStore(deps.home, userId).get();
        if (main?.mainAgentId === id) {
          throw new AgentManagementError("main_agent", 409, `${agent.name} is your main agent. Choose another main agent first.`);
        }
        if (!getActiveAgents().some((other) => other.id !== id)) {
          throw new AgentManagementError("last_agent", 409, "This gateway needs at least one active agent.");
        }
        const workspace = await fs.realpath(agent.workspace);
        for (const other of getAgents()) {
          if (other.id === id) continue;
          const otherWorkspace = await fs.realpath(other.workspace).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
          if (otherWorkspace && containsPath(workspace, otherWorkspace)) {
            throw new AgentManagementError("contains_agent", 409, `Its workspace contains the agent ${other.name}.`);
          }
        }

        const { sidebarUsers, mainAgentUsers, clear } = await referenceUsers(deps.home, id);
        const durable = (c.env as { durableWeb?: DurableWeb } | undefined)?.durableWeb;
        const resumeLegacy = await pauseAgentRuns(id);
        let resumeDurable: (() => void) | undefined;
        try {
          resumeDurable = await durable?.closeAgent(id);
          const entry = await moveAgentToTrash(deps.home, {
            id, name: agent.name, originalWorkspace: agent.workspace, sidebarUsers, mainAgentUsers, deletedBy,
          }, async (onRollback) => {
            await reloadAfterExtensionWrite(async () => {
              if (getAgent(id)) throw new Error("The agent is still discoverable after moving it to trash.");
              await clear(onRollback);
            });
          });
          return { ok: true, entry };
        } finally {
          resumeDurable?.();
          resumeLegacy();
        }
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof AgentManagementError) return c.json({ error: error.code, message: error.message }, error.status);
      logError("Could not delete agent", error, { agentId: id });
      return c.json({ error: "delete_failed", message: `${platformName(loadConfig().branding)} could not finish moving the agent to trash.` }, 500);
    }
  });
  return routes;
}
