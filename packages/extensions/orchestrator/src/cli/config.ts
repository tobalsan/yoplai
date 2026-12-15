import fs from "node:fs";
import { getDefaultConfigPath, readEnv } from "@mage/shared";

export type CliConfig = { apiUrl: string; token?: string };

type UserConfig = { apiUrl?: string; token?: string };

function trim(value: string | undefined): string | undefined {
  const next = value?.trim();
  return next ? next : undefined;
}

function readUserConfig(): UserConfig {
  try {
    return JSON.parse(fs.readFileSync(getDefaultConfigPath(), "utf8")) as UserConfig;
  } catch {
    return {};
  }
}

export function resolveConfig(): CliConfig {
  const fileConfig = readUserConfig();
  const apiUrl = trim(readEnv("API_URL")) ?? trim(readEnv("URL")) ?? trim(fileConfig.apiUrl);
  if (!apiUrl) {
    throw new Error('Missing Mage API URL. Set MAGE_API_URL (or MAGE_URL) or add $MAGE_HOME/mage.json with {"apiUrl":"http://..."}.');
  }
  return { apiUrl, token: trim(readEnv("TOKEN")) ?? trim(fileConfig.token) };
}
