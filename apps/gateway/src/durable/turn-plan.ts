import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, LiveDoc, ToolResultEntry, type Cursor, type HookApi, type ToolDiagnostic } from "@earendil-works/pi-durable";
import type { TurnPlan } from "@yoplai/shared";
import { z } from "zod";

export const TURN_PLAN = "turn_plan";
const NUDGE_CODE = "turn_plan_nudge";
const NUDGE_INTERVAL = 5;

const statuses = ["pending", "in_progress", "completed", "attention"] as const;
const singleLinePattern = "^[^\\r\\n\\u2028\\u2029]*$";

export const turnPlanSchema = z.object({
  steps: z.array(z.object({
    id: z.string(),
    text: z.string().min(1).max(200),
    status: z.enum(statuses),
    note: z.string().min(1).max(200).regex(new RegExp(singleLinePattern, "u")).optional(),
  }).strict()).min(1).max(20),
  explanation: z.string().max(200).regex(new RegExp(singleLinePattern, "u")).optional(),
}).strict();

export const turnPlanTools = defineExtension({
  name: "yoplai-turn-plan",
  tools: [defineTool({
    name: TURN_PLAN,
    description: "Replace the visible checklist for this turn with the full current list of steps. Call directly.",
    parameters: {
      type: "object",
      properties: {
        steps: {
          type: "array", minItems: 1, maxItems: 20,
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              text: { type: "string", minLength: 1, maxLength: 200 },
              status: { type: "string", enum: [...statuses] },
              note: { type: "string", minLength: 1, maxLength: 200, pattern: singleLinePattern },
            },
            required: ["id", "text", "status"],
            additionalProperties: false,
          },
        },
        explanation: { type: "string", maxLength: 200, pattern: singleLinePattern },
      },
      required: ["steps"],
      additionalProperties: false,
    },
    async execute(input) {
      const plan = turnPlanSchema.parse(input);
      return {
        output: [{ type: "text" as const, text: "Turn plan updated." }],
        details: { hidden: true, plan },
      };
    },
  })],
});

export function formatTurnPlan({ steps, explanation }: TurnPlan) {
  const singleLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/gu, " ");
  const rows = steps.map(({ text, status, note }) => {
    const box = status === "completed" ? "[x]" : "[ ]";
    const suffix = status === "in_progress" ? " (in progress)" : status === "attention" ? " (needs attention)" : "";
    const step = `- ${box} ${singleLine(text)}${suffix}`;
    return note ? `${step}\n  ${singleLine(note)}` : step;
  });
  return explanation ? [explanation, ...rows].join("\n") : rows.join("\n");
}

export function formatModelTurnPlan({ steps, explanation }: TurnPlan, limit = Infinity) {
  const labeled = steps.map(({ id, ...step }) => ({
    ...step,
    id: /^[^\s:"]+$/u.test(id) ? id : JSON.stringify(id).replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029"),
  }));
  const render = (showNotes: boolean, textLimit = Infinity) => formatTurnPlan({
    explanation,
    steps: labeled.map((step) => ({
      ...step,
      note: showNotes ? step.note : undefined,
      text: `${step.id}: ${step.text.length > textLimit ? step.text.slice(0, textLimit) + "…" : step.text}`,
    })),
  });
  const full = render(true);
  if (full.length <= limit) return full;
  const withoutNotes = render(false);
  if (withoutNotes.length <= limit) return withoutNotes;
  const shortened = render(false, 80);
  if (shortened.length <= limit) return shortened;
  const rows = labeled.map((step) => formatTurnPlan({ steps: [{ ...step, text: step.id, note: undefined }] }));
  const ids = rows.join("\n");
  if (ids.length <= limit) return ids;
  for (let kept = rows.length - 1; kept >= 0; kept--) {
    const text = [...rows.slice(0, kept), `(${rows.length - kept} more steps omitted)`].join("\n");
    if (text.length <= limit) return text;
  }
  return "";
}

function formatTurnPlanNudge(plan: TurnPlan, calls: number) {
  return `You made ${calls} tool calls without a turn_plan update. Call turn_plan now with the full list and the same step ids. Mark finished steps completed and the current step in_progress.\n${formatModelTurnPlan(plan)}`;
}

export async function turnPlanNudge(api: HookApi, context: Context): Promise<ToolDiagnostic | undefined> {
  const first = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.first;
  if (first === undefined) return;

  // The result being produced is not committed yet. Scan backwards so a recent
  // successful update or reminder bounds the count even after compaction.
  let calls = 1;
  let reminded = false;
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries({ minEntryId: first, order: "descending" }, 100, cursor, context);
    for (const entry of page.items) {
      if (!ToolResultEntry.is(entry)) continue;
      const message = entry.model?.[0];
      if (message?.role !== "toolResult") continue;
      if (message.toolName === TURN_PLAN) {
        if (message.isError || !message.details || typeof message.details !== "object" || !("plan" in message.details)) continue;
        const plan = turnPlanSchema.safeParse(message.details.plan).data;
        if (!plan) continue;
        if (calls >= NUDGE_INTERVAL && plan.steps.some(({ status }) => status !== "completed")) {
          return { severity: "info", code: NUDGE_CODE, message: formatTurnPlanNudge(plan, calls) };
        }
        return;
      }
      if (reminded) continue;
      if (entry.data?.diagnostics?.some(({ code }) => code === NUDGE_CODE)) {
        if (calls < NUDGE_INTERVAL) return;
        reminded = true;
      } else {
        calls++;
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
}
