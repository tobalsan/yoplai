import { describe, expect, it } from "vitest";
import { GatewayConfigSchema } from "@yoplai/shared";
import type { GatewayConfig, SubagentRuntimeProfile } from "@yoplai/shared";
import { runtimeProfiles } from "./profiles.js";

function configWithProfiles(
  extension: SubagentRuntimeProfile[],
  legacy: NonNullable<GatewayConfig["subagents"]>
): GatewayConfig {
  return {
    agents: [],
    sessions: { idleMinutes: 360 },
    extensions: { subagents: { profiles: extension } },
    subagents: legacy,
  };
}

describe("SubagentProfileResolver", () => {
  it("keeps Pi-SDK profiles out of CLI profiles", () => {
    const config = GatewayConfigSchema.parse({
      version: 3, agents: [], extensions: { subagents: { profiles: [
        { name: "Researcher", runtime: "pi-sdk", provider: "fixture", model: "small" },
      ] } },
    });
    expect(runtimeProfiles(config)).toEqual([]);
  });

  it("merges legacy and extension profiles with extension precedence", () => {
    const config = configWithProfiles(
      [{ name: "Worker", cli: "codex", model: "gpt-5.4" }],
      [
        {
          name: "Worker",
          cli: "claude",
          model: "sonnet",
          reasoning: "medium",
          type: "worker",
          runMode: "worktree",
        },
        {
          name: "Reviewer",
          cli: "codex",
          model: "gpt-5.3-codex",
          reasoning: "low",
          type: "reviewer",
          runMode: "none",
        },
      ]
    );

    expect(runtimeProfiles(config)).toEqual([
      { name: "Worker", cli: "codex", model: "gpt-5.4" },
      {
        name: "Reviewer",
        cli: "codex",
        model: "gpt-5.3-codex",
        reasoningEffort: "low",
        type: "reviewer",
        labelPrefix: "Reviewer",
        runMode: "none",
      },
    ]);
  });
});
