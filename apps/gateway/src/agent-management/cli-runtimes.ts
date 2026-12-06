import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPiSdk, UserFacingError, type AgentConfig, type GatewayConfig } from "@yoplai/shared";
import { z } from "zod";
import { CONFIG_DIR, loadConfig } from "../config/index.js";
import { getExtensionRuntime } from "../extensions/registry.js";
import { resolveSkillActor } from "../skills/context.js";

export type CliRuntimesLevel = "off" | "superadmin" | "admin" | "anyone";
const levels = ["off", "superadmin", "admin", "anyone"] as const;
const rank: Record<CliRuntimesLevel, number> = { off: 0, superadmin: 1, admin: 2, anyone: 3 };

export const cliRuntimesBody = z.object({
  level: z.enum(levels),
  warningAccepted: z.boolean().optional(),
}).strict();

const savedFile = z.object({
  level: z.enum(levels),
  acceptances: z.array(z.object({ level: z.enum(levels), userId: z.string(), at: z.string() })).default([]),
});
type Saved = z.infer<typeof savedFile>;

const file = () => path.join(CONFIG_DIR, "cli-runtimes.json");

function readSaved(): Saved | undefined {
  try {
    return savedFile.parse(JSON.parse(fs.readFileSync(file(), "utf8")));
  } catch {
    return undefined;
  }
}

/** Config wins and locks; else the saved file (read on every call, so a save applies at once); else off. */
export function readCliRuntimesMode(config: GatewayConfig = loadConfig()): { mode: CliRuntimesLevel; source: "default" | "ui" | "config"; locked: boolean } {
  const fromConfig = config.cliRuntimes?.multiUser;
  if (fromConfig !== undefined) return { mode: fromConfig === false ? "off" : fromConfig, source: "config", locked: true };
  const saved = readSaved();
  return saved ? { mode: saved.level, source: "ui", locked: false } : { mode: "off", source: "default", locked: false };
}

/** True when saving `next` lets more people in than the saved level does. */
export function widensCliRuntimes(next: CliRuntimesLevel, current: CliRuntimesLevel): boolean {
  return rank[next] > rank[current];
}

export function writeCliRuntimesMode(level: CliRuntimesLevel, acceptance?: { userId: string; at: string }): void {
  const acceptances = [...(readSaved()?.acceptances ?? []), ...(acceptance ? [{ level, ...acceptance }] : [])];
  const target = file();
  const temp = `${target}.${randomUUID()}.tmp`;
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  try {
    fs.writeFileSync(temp, `${JSON.stringify({ level, acceptances })}\n`, { mode: 0o600 });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Whether an account role is at or above the level. Nobody is, while the mode is off. */
export function cliRuntimeAllowed(mode: CliRuntimesLevel, role: string | undefined): boolean {
  if (mode === "off" || !role) return false;
  if (mode === "anyone") return true;
  return role === "superadmin" || (mode === "admin" && role === "admin");
}

/** An agent on a loaded extension runtime that is single-user-only (the CLI runtimes). */
export function isCliRuntimeAgent(agent: Pick<AgentConfig, "sdk">): boolean {
  return !isPiSdk(agent.sdk) && getExtensionRuntime().getAgentRuntimes().get(agent.sdk)?.runtime.singleUserOnly === true;
}

export const CLI_RUNTIME_DENIED = "Your account can't use local CLI runtimes on this gateway. Ask a superadmin.";

/**
 * The input gate. On a multi-user gateway, new input for a CLI runtime agent is refused unless the
 * account is at the level. With the mode off the existing runtime message is used. Throws a
 * `UserFacingError` so the text reaches the chat. `role` is the account role; undefined means no account.
 */
export function assertCliRuntimeInput(agent: AgentConfig, role: string | undefined, config: GatewayConfig = loadConfig(), levelExempt = false): void {
  if (config.extensions?.multiUser?.enabled !== true || !isCliRuntimeAgent(agent)) return;
  const { mode } = readCliRuntimesMode(config);
  if (mode === "off") {
    throw new UserFacingError(`Agent "${agent.name}" cannot use single-user-only runtime "${agent.sdk}" on a multi-user gateway`);
  }
  if (!levelExempt && !cliRuntimeAllowed(mode, role)) throw new UserFacingError(CLI_RUNTIME_DENIED);
}

/** An interactive channel or DM author with no Yoplai account gets no CLI turn on a multi-user gateway. */
export function cliRuntimeNeedsAccount(agent: AgentConfig | undefined, config: GatewayConfig = loadConfig()): boolean {
  return !!agent && config.extensions?.multiUser?.enabled === true && isCliRuntimeAgent(agent);
}

const nonInteractiveSources = new Set(["web", "scheduler", "cli", "heartbeat", "webhook"]);

/**
 * `assertCliRuntimeInput` for a run's actor. A user actor is checked by account role. A service actor
 * on an interactive channel or DM has no verified account, so it gets no CLI turn while the mode is on.
 * Team jobs and webhooks are not interactive surfaces and are not gated by level.
 */
export async function assertCliRuntimeRun(
  agent: AgentConfig,
  run: { actorKind?: string; actorUserId?: string; source?: string },
  config: GatewayConfig = loadConfig(),
): Promise<void> {
  if (config.extensions?.multiUser?.enabled !== true || !isCliRuntimeAgent(agent)) return;
  if (run.actorKind === "user" && run.actorUserId) {
    return assertCliRuntimeInput(agent, (await resolveSkillActor(run.actorUserId))?.role, config);
  }
  const interactive = run.actorKind === "service" && run.source !== undefined && !nonInteractiveSources.has(run.source);
  assertCliRuntimeInput(agent, undefined, config, !interactive);
}
