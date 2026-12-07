import { describe, expect, it } from "vitest";
import { AgentConfigSchema, type AgentRuntime } from "@yoplai/shared";
import { inactiveAgentSettings, validateAgentRuntime } from "./runtime-features.js";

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
    ["fallback_model", { fallback_model: { provider: "faux", model: "standby" } }],
    ["sandbox", { sandbox: { enabled: true } }],
  ] as const)("refuses the unsupported %s setting", (field, values) => {
    expect(validateAgentRuntime(AgentConfigSchema.parse({ ...agent, ...values }), entry, false)).toEqual({
      valid: false,
      errors: [`${field} is not supported with sdk: echo`],
    });
  });

  it("keeps Pi-only settings valid but inactive on a runtime without features", () => {
    const config = AgentConfigSchema.parse({
      ...agent, modelRouting: { enabled: true }, codemode: true,
      codemodeLimits: { maxConcurrentToolCalls: 2 }, toolDeferral: {},
    });
    expect(validateAgentRuntime(config, entry, false)).toEqual({ valid: true, errors: [] });
    expect(inactiveAgentSettings(config, undefined)).toEqual(["modelRouting", "codemode", "codemodeLimits", "toolDeferral"]);
  });

  it("lists only settings that are set, and none for declared features or Pi agents", () => {
    const off = AgentConfigSchema.parse({ ...agent, codemode: false, modelRouting: { enabled: false }, toolDeferral: { enabled: false } });
    expect(inactiveAgentSettings(off, undefined)).toEqual([]);
    const some = AgentConfigSchema.parse({ ...agent, codemode: true, toolDeferral: { enabled: true } });
    expect(inactiveAgentSettings(some, { toolDeferral: true })).toEqual(["codemode"]);
    expect(inactiveAgentSettings(some, { codemode: true, toolDeferral: true })).toEqual([]);
    const pi = AgentConfigSchema.parse({ id: "pi", name: "Pi", workspace: "/pi", model: { provider: "faux", model: "m" }, codemode: true });
    expect(inactiveAgentSettings(pi, undefined)).toEqual([]);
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
