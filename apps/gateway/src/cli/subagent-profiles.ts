import type { GatewayConfig } from "@yoplai/shared";
import { loadConfig } from "../config/index.js";

type SubagentProfileRow = {
  name?: string;
  cli?: string;
  model?: string;
  type?: string;
  runMode?: string;
};

function profileCell(value: string | undefined): string {
  return value?.trim() ? value : "-";
}

function formatProfileRows(profiles: SubagentProfileRow[]): string[] {
  const rows = profiles.map((profile) => [
    profileCell(profile.name),
    profileCell(profile.cli),
    profileCell(profile.model),
    profileCell(profile.type),
    profileCell(profile.runMode),
  ]);
  const widths = [0, 1, 2, 3, 4].map((index) =>
    Math.max(...rows.map((row) => row[index].length))
  );
  return rows.map((row) =>
    row
      .map((cell, index) => cell.padEnd(widths[index]))
      .join("  ")
      .trimEnd()
  );
}

function toProfileRows(value: unknown): SubagentProfileRow[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null
    )
    .map((profile) => ({
      name: typeof profile.name === "string" ? profile.name : undefined,
      cli: typeof profile.cli === "string" ? profile.cli : undefined,
      model: typeof profile.model === "string" ? profile.model : undefined,
      type: typeof profile.type === "string" ? profile.type : undefined,
      runMode:
        typeof profile.runMode === "string" ? profile.runMode : undefined,
    }));
}

function runtimeProfiles(config: GatewayConfig): SubagentProfileRow[] {
  const record = config as Record<string, unknown>;
  const extensions = record.extensions as Record<string, unknown> | undefined;
  const extensionSubagents = extensions?.subagents as
    | Record<string, unknown>
    | undefined;
  const topLevelSubagents = record.subagents as
    | Record<string, unknown>
    | unknown[]
    | undefined;

  const extensionProfiles = toProfileRows(extensionSubagents?.profiles);
  if (extensionProfiles.length > 0) return extensionProfiles;

  if (Array.isArray(topLevelSubagents)) return toProfileRows(topLevelSubagents);
  return toProfileRows(topLevelSubagents?.profiles);
}

export function printSubagentProfiles(json: boolean): void {
  const config = loadConfig();
  const profiles = runtimeProfiles(config);

  if (json) {
    console.log(JSON.stringify(profiles));
    return;
  }

  if (profiles.length === 0) {
    console.log("No profiles configured");
    return;
  }

  for (const row of formatProfileRows(profiles)) {
    console.log(row);
  }
}
