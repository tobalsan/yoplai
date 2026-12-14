import type { CliSubagentProfile, SubagentRuntimeProfile } from "@yoplai/shared";
import type { WorkflowFrontmatter } from "../types.js";

export type ProfileResolution =
  | { profile: CliSubagentProfile }
  | { park: { reason: string } };

export function resolveProfile(input: {
  workflow: WorkflowFrontmatter;
  profilesConfig: SubagentRuntimeProfile[];
}): ProfileResolution {
  const runner = input.workflow.agent?.runner ?? input.workflow.agent?.kind ?? "pi";
  const name = input.workflow.agent?.profile ?? runner;
  const profiles = input.profilesConfig.filter((item) => item.runtime !== "pi-sdk");
  const profile = new Map(profiles.map((item) => [item.name, item])).get(name);
  if (!profile) {
    if (input.workflow.agent?.profile && (profiles.length > 0 || input.profilesConfig.some((item) => item.name === name))) {
      return { park: { reason: `Configured orchestrator profile not found: ${name}` } };
    }
    if (runner === "codex" || runner === "claude" || runner === "pi") return { profile: { name, cli: runner, provider: input.workflow.agent?.provider, model: input.workflow.agent?.model } };
    return { profile: { name, cli: "codex", provider: input.workflow.agent?.provider, model: input.workflow.agent?.model } };
  }
  return { profile };
}
