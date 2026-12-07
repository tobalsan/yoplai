import type { AgentRuntime, Extension } from "@yoplai/shared";
import { z } from "zod";

export function runtimeFixture(run: AgentRuntime["run"], overrides: Partial<AgentRuntime> = {}): Extension {
  const runtime: AgentRuntime = {
    id: "echo",
    displayName: "Echo fixture",
    capabilities: { queueWhileStreaming: false, interrupt: true, toolEvents: true, fullHistory: false },
    resolveDisplayModel: () => ({ provider: "echo", model: "fixture" }),
    run,
    ...overrides,
  };
  return {
    id: runtime.id === "echo" ? "echo-fixture" : runtime.id + "-fixture", displayName: runtime.displayName, description: "", dependencies: [], routePrefixes: [],
    configSchema: z.object({}), validateConfig: () => ({ valid: true, errors: [] }), registerRoutes() {},
    async start() {}, async stop() {}, capabilities: () => [],
    getRuntimes: () => [runtime],
  };
}
