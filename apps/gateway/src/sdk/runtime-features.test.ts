import { describe, expect, it } from "vitest";
import { AgentConfigSchema, type AgentRuntime } from "@yoplai/shared";
import { validateAgentRuntime } from "./runtime-features.js";

const agent = AgentConfigSchema.parse({ id: "local", name: "Local Echo", workspace: "/echo", sdk: "echo" });
const runtime: AgentRuntime = {
  id: "echo",
  displayName: "Echo",
  capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: false, fullHistory: false },
  resolveDisplayModel: (agent) => agent.model,
  run: async ({ message }) => ({ text: message }),
};
const entry = { extensionId: "local-tools", runtime };

describe("runtime agent validation", () => {
  it.each([
    [undefined, agent],
    [entry, { ...agent, extensions: { "local-tools": { enabled: false } } }],
  ] as const)("refuses an unavailable SDK, including an agent-disabled provider", (provider, config) => {
    expect(validateAgentRuntime(config, provider, false)).toEqual({
      valid: false,
      errors: ["sdk: echo is not available: install the extension that provides it"],
    });
  });

  it("names the agent and runtime when a single-user runtime is selected on a multi-user gateway", () => {
    const singleUser = { ...entry, runtime: { ...runtime, singleUserOnly: true } };
    expect(validateAgentRuntime(agent, singleUser, true)).toEqual({
      valid: false,
      errors: ['Agent "Local Echo" cannot use single-user-only runtime "echo" on a multi-user gateway'],
    });
    expect(validateAgentRuntime(agent, singleUser, false)).toEqual({ valid: true, errors: [] });
  });

  it("accepts a single-user runtime on a multi-user gateway once the operator allows it, and still applies the other checks", () => {
    const singleUser = { ...entry, runtime: { ...runtime, singleUserOnly: true } };
    expect(validateAgentRuntime(agent, singleUser, true, true)).toEqual({ valid: true, errors: [] });
    expect(validateAgentRuntime({ ...agent, sandbox: { enabled: true } } as typeof agent, singleUser, true, true)).toEqual({
      valid: false,
      errors: ["sandbox is not supported with sdk: echo"],
    });
  });

  it.each([
    ["modelRouting", { modelRouting: { enabled: true } }],
    ["fallback_model", { fallback_model: { provider: "faux", model: "standby" } }],
    ["codemode", { codemode: true }],
    ["codemodeLimits", { codemodeLimits: { maxConcurrentToolCalls: 2 } }],
    ["toolDeferral", { toolDeferral: {} }],
    ["sandbox", { sandbox: { enabled: true } }],
  ] as const)("refuses the unsupported %s setting", (field, values) => {
    expect(validateAgentRuntime(AgentConfigSchema.parse({ ...agent, ...values }), entry, false)).toEqual({
      valid: false,
      errors: [`${field} is not supported with sdk: echo`],
    });
  });

  it("accepts opted-in features and passes through runtime-specific validation", () => {
    const config = AgentConfigSchema.parse({
      ...agent, modelRouting: { enabled: true }, fallback_model: { provider: "faux", model: "standby" },
      codemode: true, codemodeLimits: { maxConcurrentToolCalls: 2 }, toolDeferral: { enabled: true },
    });
    const withFeatures = {
      ...entry,
      runtime: { ...runtime, features: { modelRouting: true, fallbackModel: true, codemode: true, toolDeferral: true } },
    };
    expect(validateAgentRuntime(config, withFeatures, false)).toEqual({ valid: true, errors: [] });
    expect(validateAgentRuntime(AgentConfigSchema.parse({
      ...agent, codemode: false, modelRouting: { enabled: false }, sandbox: { enabled: false }, toolDeferral: { enabled: false },
    }), entry, false)).toEqual({ valid: true, errors: [] });
    expect(validateAgentRuntime(config, {
      ...withFeatures, runtime: {
        ...withFeatures.runtime,
        validateAgentConfig: (candidate) => candidate.model.model === "default"
          ? { valid: false, errors: ["Echo requires a named model"] }
          : { valid: true, errors: [] },
      },
    }, false)).toEqual({ valid: false, errors: ["Echo requires a named model"] });
  });
});
