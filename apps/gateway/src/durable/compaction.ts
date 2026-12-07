import type { Context } from "@earendil-works/chord/context";
import { CompactionEntry, LiveDoc, type CompactionHooks, type Cursor, type EntryId, type EntryRecord, type HookApi } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai-durable/models";
import type { AgentConfig } from "@yoplai/shared";
import { messageText, messageToolCalls, oneLine } from "../history/condense.js";
import { projectRecords, subagentReportAsUser } from "./feed-projection.js";
import { ChildDigestEntry, InputEntry, ReviewDoc } from "./state.js";
import { formatModelTurnPlan } from "./turn-plan.js";

const KEEP_RECENT_TOKENS = 20_000;
const SUMMARY_CHARS = 16_000;
const MEMORY_HEADING = "\n\nMemory\n";
export const COMPACTION_MEMORY_CHARS = SUMMARY_CHARS / 4 - MEMORY_HEADING.length;
const FRAME = "Older messages are stored outside this context. Answer the latest request. Return to an older topic only if the user does. Bracketed ids identify older requests. Open any bracketed request with session_history read, around: <id>. Lines marked (context) have no id.";
const CONTEXT_MARK = "(context) ";
const OMITTED_TOOLS = "Earlier tool calls in this run are not listed.";
const PLAN_HEADING = "\nPlan for this turn (continue it, keep the step ids, do not start a new plan):\n";
const PLAN_CHARS = SUMMARY_CHARS / 4 - PLAN_HEADING.length;

/** Input tokens a Durable conversation may carry before it is trimmed or its CLI session renewed. */
export const INPUT_CEILING_TOKENS = 150_000;

export function compactionInputCeiling(contextWindow: number, maxOutputTokens: number): number {
  return Math.min(INPUT_CEILING_TOKENS, Math.floor(0.75 * Math.max(0, contextWindow - maxOutputTokens)));
}

export function createMainCompactionSettings(models: Models) {
  // A run can still use a former model selection while the agent config changes.
  const reserveTokens = models.getModels().reduce((reserve, model) => Math.max(reserve, model.maxTokens), 16_384);
  return (agent: AgentConfig) => {
    const modelOverrides: Record<string, { reserveTokens: number; keepRecentTokens: number }> = {};
    for (const ref of [agent.model, agent.fallback_model]) {
      if (!ref?.provider) continue;
      const model = models.getModel(ref.provider, ref.model);
      if (!model) continue;
      const ceiling = compactionInputCeiling(model.contextWindow, model.maxTokens);
      modelOverrides[`${ref.provider}/${ref.model}`] = {
        reserveTokens: model.contextWindow - ceiling,
        keepRecentTokens: Math.min(KEEP_RECENT_TOKENS, Math.floor(ceiling / 4)),
      };
    }
    return { enabled: true, reserveTokens, keepRecentTokens: KEEP_RECENT_TOKENS, backgroundTokens: 0, modelOverrides };
  };
}

export function keptLoadedTools(add: readonly string[], tailEntries: readonly EntryRecord[]): string[] {
  const called = new Set<string>();
  for (const entry of tailEntries) {
    for (const message of entry.model ?? []) {
      if (message.role !== "assistant") continue;
      for (const call of messageToolCalls(message)) called.add(call.name);
    }
  }
  return [...new Set(add)].filter((name) => called.has(name));
}

export async function summarizeCompaction(
  { entries, firstKept }: Pick<Parameters<CompactionHooks["beforeCompact"]>[0], "entries" | "firstKept">,
  api: Pick<HookApi, "conversationId" | "entries" | "entry" | "snapshot">,
  context: Context,
  hiddenTools: () => Promise<ReadonlySet<string>>,
  readMemory?: () => Promise<string | undefined>,
): Promise<{ summary: string }> {
  try {
    const live = await api.snapshot(LiveDoc, api.conversationId, context);
    const runFirst = live?.run?.first;
    let running = "";
    if (runFirst !== undefined && runFirst < firstKept) {
      const review = await api.snapshot(ReviewDoc, api.conversationId, context);
      const slice = entries.filter(({ id }) => id >= runFirst && id < firstKept);
      const oldestInSlice = slice.find((entry) => !CompactionEntry.is(entry))?.id ?? firstKept;
      const older: EntryRecord[] = [];
      if (runFirst < oldestInSlice) {
        // A previous cut in this run can already have removed its opening input and completed rounds.
        const query = { order: "ascending" as const, minEntryId: runFirst, maxEntryId: (oldestInSlice - 1) as EntryId };
        let cursor: Cursor | undefined;
        do {
          const page = await api.entries(query, 100, cursor, context);
          older.push(...page.items);
          cursor = page.next;
        } while (cursor !== undefined);
      }
      const records = projectRecords([...older, ...slice.filter((entry) => !CompactionEntry.is(entry))],
        review?.byTask ?? {}, await hiddenTools(), "en");
      const inputs = records.map(subagentReportAsUser).flatMap((record) => record.kind === "user"
        ? [oneLine(messageText(record.message)).slice(0, 500)] : []);
      const results = new Map(records.flatMap((record) => record.kind === "result" ? [[record.message.toolCallId, record.message]] : []));
      const calls = records.flatMap((record) => record.kind === "assistant" ? messageToolCalls(record.message) : []).reverse();
      const limit = SUMMARY_CHARS / 2;
      const heading = "\n\nRunning turn";
      running = heading;
      for (let index = records.length - 1; index >= 0; index--) {
        const record = records[index];
        if (record.kind !== "plan") continue;
        running += PLAN_HEADING + formatModelTurnPlan(record.plan, PLAN_CHARS);
        break;
      }
      for (const input of inputs) {
        if (running.length + input.length + 3 > limit - OMITTED_TOOLS.length - 1) break;
        running += "\n- " + input;
      }
      for (const [index, call] of calls.entries()) {
        const result = results.get(call.id);
        if (!result) continue;
        const args = oneLine(JSON.stringify(call.arguments) ?? "").slice(0, 100);
        const line = `\n    → ${call.name} ${args} (${result.isError ? "error" : "ok"})`;
        const reserve = index < calls.length - 1 ? OMITTED_TOOLS.length + 1 : 0;
        if (running.length + line.length + reserve > limit) {
          running += "\n" + OMITTED_TOOLS;
          break;
        }
        running += line;
      }
    }

    let memory = "";
    try {
      const text = await readMemory?.();
      if (text && text.trim()) {
        const bounded = text.length <= COMPACTION_MEMORY_CHARS
          ? text
          : text.slice(0, Math.max(0, text.lastIndexOf("\n", COMPACTION_MEMORY_CHARS)));
        if (bounded) memory = MEMORY_HEADING + bounded;
      }
    } catch {
      // Memory is optional. Still build the index from the stored inputs.
    }
    const heading = FRAME + running + memory + "\n\nOlder requests";
    const lines: { text: string; digest: boolean }[] = [];
    let cursor: Cursor | undefined;
    const previous = entries[0];
    const previousCut = CompactionEntry.is(previous) ? previous : undefined;
    const query = { order: "descending" as const, minEntryId: previousCut?.head, maxEntryId: (firstKept - 1) as EntryId };
    do {
      const page = await api.entries(query, 100, cursor, context);
      for (const entry of page.items) {
        if (ChildDigestEntry.is(entry)) {
          const { timestamp, name, surface, text } = entry.data;
          const date = new Date(timestamp).toISOString().slice(0, 10);
          const sender = oneLine(name).replaceAll(" · ", " / ");
          lines.push({ text: `${CONTEXT_MARK}${date} · ${sender} · ${surface} · ${oneLine(text).slice(0, 100)}`, digest: true });
          continue;
        }
        if (!InputEntry.is(entry)) continue;
        const [record] = projectRecords([entry], {}, new Set(), "en").map(subagentReportAsUser);
        if (record?.kind !== "user") continue;
        const date = new Date(record.message.timestamp).toISOString().slice(0, 10);
        const sender = oneLine(record.sender).replaceAll(" · ", " / ");
        const excerpt = oneLine(messageText(record.message)).slice(0, 200);
        lines.push({ text: `[${record.id}] ${date} · ${sender} · ${record.surface} · ${excerpt}`, digest: false });
      }
      cursor = page.next;
    } while (cursor !== undefined);
    if (previousCut) {
      // The previous checkpoint already indexed the prefix before its retained tail.
      for (const line of carriedIndexLines(previousCut)) {
        const id = /^\[m_(\d+)\] /.exec(line)?.[1];
        let digest = line.startsWith(CONTEXT_MARK);
        if (id !== undefined) {
          // The stored entry kind, not the line text, says whether this id is a user request.
          const entryId = Number(id) as EntryId;
          digest = await api.entry(ChildDigestEntry, entryId, context) !== undefined;
        }
        lines.push({ text: digest ? CONTEXT_MARK + line.replace(/^(?:\[m_\d+\] |\(context\) )/, "") : line, digest });
      }
    }
    let remaining = SUMMARY_CHARS - heading.length;
    const kept = new Set<(typeof lines)[number]>();
    for (const digest of [false, true]) {
      for (const line of lines) {
        if (line.digest !== digest) continue;
        if (line.text.length + 1 > remaining) {
          if (digest) break;
          continue;
        }
        remaining -= line.text.length + 1;
        kept.add(line);
      }
    }
    return { summary: heading + lines.filter((line) => kept.has(line)).map(({ text }) => "\n" + text).join("") };
  } catch {
    return { summary: FRAME };
  }
}

function carriedIndexLines(cut: EntryRecord): string[] {
  const summary = cut.model?.[0];
  if (summary?.role !== "user") return [];
  const text = typeof summary.content === "string" ? summary.content
    : summary.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
  return text.match(/^(?:\[m_\d+\]|\(context\)) .+$/gm) ?? [];
}
