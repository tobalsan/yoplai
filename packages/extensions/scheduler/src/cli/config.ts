import fs from "node:fs";
import { getDefaultConfigPath, readEnv } from "@mage/shared";

type UserConfig = {
  apiUrl?: string;
  token?: string;
};

export type CliConfig = {
  apiUrl: string;
  token?: string;
};

function readUserConfig(): UserConfig {
  const filePath = getDefaultConfigPath();
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as UserConfig;
  } catch {
    return {};
  }
}

function trimValue(value: string | undefined): string | undefined {
  const next = value?.trim();
  return next ? next : undefined;
}

export function resolveConfig(): CliConfig {
  const fileConfig = readUserConfig();
  const apiUrl =
    readEnv("MAGE_API_URL") ??
    readEnv("MAGE_URL") ??
    trimValue(fileConfig.apiUrl);

  if (!apiUrl) {
    throw new Error(
      'Missing Mage API URL. Set MAGE_API_URL (or MAGE_URL) or add $MAGE_HOME/mage.json with {"apiUrl":"http://..."}.'
    );
  }

  const token = readEnv("MAGE_TOKEN") ?? trimValue(fileConfig.token);

  return { apiUrl, token };
}
