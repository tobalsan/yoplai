import { DURABLE_MAIN_SESSION_ID, codemodeGuidance, piSystemPrompt, platformName, type AgentConfig, type GatewayConfig } from "@mage/shared";
import { resolveSystemFiles } from "@mage/shared/node/system-files";
import { selfImprovementPrompt } from "../agents/self-improvement.js";
import { ensureWorkspaceFiles, FIRST_RUN_BOOTSTRAP_PROMPT } from "../agents/workspace.js";
import { resolveWorkspaceDir } from "../config/index.js";
import type { ExtensionRuntime } from "../extensions/runtime.js";
import { durableExtensionEnv } from "./env.js";
import type { mainPrincipal } from "./principal.js";

export const activityInstructions = "## Activity labels\n" +
  "Before each tool call, or before a batch of parallel tool calls, write one plain-text line starting with `» ` describing what you are doing in 3 to 7 words using a present-participle phrase (e.g. `» Reading the chat styles`, `» Checking open pull requests`). Put it on its own line with no bold, list marker, code block, or trailing punctuation. Match the user's language. Never write a `» ` line before your final answer.";

const turnPlanInstructions = [
  "## Turn plan",
  "Call `turn_plan` directly before the first action of a multi-step task (edits plus commands, or three or more steps). Use a top-level call outside Code Mode.",
  "Send the full checklist on each update. Keep exactly one step `in_progress` while working and leave none `in_progress` at the end.",
  "Add a short step `note` when a mid-task user message changes that step. If a step may be unfinished, for example after a restart, set it to `attention` with a short note and leave it out of completed steps.",
  "Single-command answers and plain conversation need no plan. Use `plan_update` for long-lived goals and `turn_plan` for this turn's steps.",
].join("\n");

export function durablePromptContributions(
  agent: AgentConfig, config: GatewayConfig, principal: ReturnType<typeof mainPrincipal>, runtime: ExtensionRuntime, shared: boolean,
) {
  return runtime.getPromptContributions(agent, config, principal.userId, { ...principal, env: durableExtensionEnv(agent, config) }, shared ? "deviceTools" : undefined);
}

export async function durableInstructions(
  agent: AgentConfig,
  config: GatewayConfig,
  principal: ReturnType<typeof mainPrincipal>,
  runtime: ExtensionRuntime,
  shared: boolean,
  deferralSummary?: string,
  room?: { files: string; instructions?: string; notes: string },
) {
  const workspaceDir = resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace);
  const firstRun = await ensureWorkspaceFiles(workspaceDir);
  const [files, contributions] = await Promise.all([
    resolveSystemFiles({ workspaceDir, systemFiles: agent.system_files }),
    durablePromptContributions(agent, config, principal, runtime, shared),
  ]);
  return [
    piSystemPrompt(platformName(config.branding)),
    ...files.map(({ content }) => content),
    firstRun && FIRST_RUN_BOOTSTRAP_PROMPT,
    ...contributions,
    selfImprovementPrompt(agent),
    `Conversation files: ${principal.conversationFiles.runtimePath}. Download and edit files here; use send_file to share the result with the user.`,
    room?.instructions && `## Room instructions\n${room.instructions}`,
    room?.notes && `## Room notes\n${room.notes}`,
    room?.files && `## Room files\n${room.files}`,
    agent.codemode && codemodeGuidance(),
    deferralSummary,
    principal.sessionId === DURABLE_MAIN_SESSION_ID && turnPlanInstructions,
    "User messages carry a [from <name> via web] header.",
    activityInstructions,
  ].filter(Boolean).join("\n\n");
}
