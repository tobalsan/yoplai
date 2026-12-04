import { realpathSync } from "node:fs";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { AgentConfig, GatewayConfig } from "@yoplai/shared";
import { createContainerName } from "../../agents/container.js";
import { onAgentEnvChanged } from "../../config/agent-env-changes.js";
import { onLoadedConfig, resolveWorkspaceDir } from "../../config/index.js";
import { ContainerExecutionEnv } from "./container-env.js";
import { buildDurableSandboxArgs, buildDurableSandboxMounts, prepareDurableSandboxMounts, snapshotDurableSandboxConfig, type SandboxScope } from "./launch.js";
import { dockerEnvPipes } from "./transport.js";

function launchSettings(agent: AgentConfig | undefined, config: GatewayConfig) {
  return JSON.stringify([agent?.workspace, agent?.sandbox, agent?.onecliToken, config.sandbox, config.onecli, config.env]);
}

type SandboxEntry = {
  env: ContainerExecutionEnv;
  scope: string;
  timer?: NodeJS.Timeout;
};

export class DurableSandboxPool {
  private readonly entries = new Map<ConversationId, SandboxEntry>();
  private readonly closing = new Map<ConversationId, Promise<void>>();
  private settings?: string;
  private workspace?: string;
  private stopped = false;
  private readonly unsubscribeConfig: () => void;
  private readonly unsubscribeAgentEnv: () => void;

  constructor(
    private readonly home: string, agentId: string,
    private readonly launch = dockerEnvPipes,
  ) {
    this.unsubscribeConfig = onLoadedConfig((config) => {
      if (this.entries.size === 0) return;
      this.configure(config.agents.find((agent) => agent.id === agentId), config);
    });
    this.unsubscribeAgentEnv = onAgentEnvChanged((workspaceDir) => {
      if (this.entries.size === 0 || !this.workspace) return;
      try {
        if (realpathSync(this.workspace) !== realpathSync(workspaceDir)) return;
      } catch {
        // A workspace can disappear while config reload and sandbox cleanup are pending.
        return;
      }
      this.reapAll();
    });
  }

  environment(id: ConversationId, agent: AgentConfig, config: GatewayConfig, scope: SandboxScope) {
    if (this.stopped) throw new Error("Sandbox container pool is closed.");
    this.configure(agent, config);
    this.workspace = resolveWorkspaceDir(agent.workspace);
    const key = JSON.stringify(scope);
    const existing = this.entries.get(id);
    if (existing?.scope === key) return existing.env;
    if (existing) this.reap(id, existing);

    const name = createContainerName(agent.id);
    const previous = this.closing.get(id);
    const activity = () => {
      clearTimeout(entry.timer);
      if (this.entries.get(id) === entry && !env.busy) {
        entry.timer = setTimeout(() => {
          if (!env.busy) this.reap(id, entry);
        }, (agent.sandbox?.idleTimeout ?? 300) * 1000).unref();
      }
    };
    const env: ContainerExecutionEnv = new ContainerExecutionEnv(name, async () => {
      await previous;
      if (this.entries.get(id) !== entry) throw new Error("Sandbox container scope changed.");
      const mounts = buildDurableSandboxMounts(agent, config, this.home, scope);
      prepareDurableSandboxMounts(mounts.directories);
      const snapshot = snapshotDurableSandboxConfig(this.home, mounts.mounts);
      try {
        const args = buildDurableSandboxArgs(agent, config, this.home, snapshot.mounts, name);
        const pipes = this.launch(args, name);
        return { ...pipes, close: () => pipes.close().finally(snapshot.cleanup) };
      } catch (error) {
        snapshot.cleanup();
        throw error;
      }
    }, activity);
    const entry: SandboxEntry = { env, scope: key };
    this.entries.set(id, entry);
    activity();
    return env;
  }

  private configure(agent: AgentConfig | undefined, config: GatewayConfig) {
    const next = launchSettings(agent, config);
    if (this.settings === next) return;
    this.settings = next;
    this.reapAll();
  }

  private reapAll() {
    for (const [id, entry] of this.entries) this.reap(id, entry);
  }

  private reap(id: ConversationId, entry: SandboxEntry) {
    this.entries.delete(id);
    clearTimeout(entry.timer);
    const previous = this.closing.get(id);
    const closed = Promise.allSettled([previous, entry.env.cleanup()]).then(() => {
      if (this.closing.get(id) === closed) this.closing.delete(id);
    });
    this.closing.set(id, closed);
  }

  async close() {
    this.stopped = true;
    this.unsubscribeConfig();
    this.unsubscribeAgentEnv();
    this.reapAll();
    await Promise.all(this.closing.values());
  }
}
