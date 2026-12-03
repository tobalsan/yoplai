import { readRestoreOutcome } from "../durable-mode/restore.js";
import { logWarn } from "../logging.js";

export class OpsMetrics {
  private readonly counters = new Map<string, Map<string, number>>();
  readonly restoreOutcome?: ReturnType<typeof readRestoreOutcome>;

  constructor(home?: string) {
    if (home) this.restoreOutcome = readRestoreOutcome(home).catch((error: unknown) => {
      logWarn("Could not read the Durable restore report", { error: String(error) });
      return undefined;
    });
  }

  increment(id: string, agentId: string): void {
    let agents = this.counters.get(id);
    if (!agents) {
      agents = new Map();
      this.counters.set(id, agents);
    }
    agents.set(agentId, (agents.get(agentId) ?? 0) + 1);
  }

  snapshot() {
    return Array.from(this.counters, ([id, agents]) =>
      Array.from(agents, ([agentId, value]) => ({ id, agentId, value }))
    ).flat();
  }
}
