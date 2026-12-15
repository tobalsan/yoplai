import type { CliSubagentProfile, GatewayConfig } from "@yoplai/shared";

function mergeProfiles(
  extension: CliSubagentProfile[],
  legacy: CliSubagentProfile[]
): CliSubagentProfile[] {
  return [
    ...extension,
    ...legacy.filter(
      (legacyProfile) =>
        !extension.some((profile) => profile.name === legacyProfile.name)
    ),
  ];
}

function legacyRuntimeProfiles(
  config: GatewayConfig
): CliSubagentProfile[] {
  return (config.subagents ?? []).map((profile) => ({
    name: profile.name,
    cli: profile.cli,
    model: profile.model,
    reasoningEffort: profile.reasoning,
    type: profile.type,
    labelPrefix: profile.name,
    runMode: profile.runMode,
  }));
}

export function runtimeProfiles(
  config: GatewayConfig
): CliSubagentProfile[] {
  return mergeProfiles(
    config.extensions?.subagents?.profiles?.filter((profile) => profile.runtime !== "pi-sdk") ?? [],
    legacyRuntimeProfiles(config)
  );
}
