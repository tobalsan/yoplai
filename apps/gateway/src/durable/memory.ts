import { defineDocFamily, type ConversationId, type EntryId } from "@earendil-works/pi-durable";
import { z } from "zod";
import { oneLine } from "../history/condense.js";

const MAX_TOPICS_BY_KIND = { open: 12, decision: 12, digest: 8 };
const MAX_REFS = 8;
const MAX_NOTE_CHARS = 600;
const MAX_TITLE_CHARS = 100;
const MAX_DRIFT = 8;
const MAX_PLAN_ITEMS = 12;
const MAX_PLAN_ITEM_CHARS = 250;

const topicKind = z.enum(["open", "decision", "digest"]);
type Topic = { id: string; kind: z.infer<typeof topicKind>; title: string; note: string; refs: string[] };
type Drift = { note: string; at: number; refs: string[] };
type Plan = { goals: string[]; nextSteps: string[]; updatedAt: number | null };
type MemorySource = { through: EntryId | null; last: EntryId; name: string; qualifiedThrough?: EntryId };
type Memory = { topics: Topic[]; drift: Drift[]; plan: Plan; through: EntryId | null; sources?: Record<number, MemorySource>; teamDigestsThrough?: number };
function keepTopics(topics: Topic[], changed: ReadonlySet<string>): Topic[] {
  return topicKind.options.flatMap((kind) => topics.filter((topic) => topic.kind === kind)
    .sort((a, b) => Number(changed.has(b.id)) - Number(changed.has(a.id)))
    .slice(0, MAX_TOPICS_BY_KIND[kind]));
}

export function emptyMemory(): Memory {
  return { topics: [], drift: [], plan: { goals: [], nextSteps: [], updatedAt: null }, through: null };
}

// Durable stores persist these identifiers across upgrades.
export const MemoryDoc = defineDocFamily<Memory, null>({
  kind: "yoplai.memory",
  family: true,
  scope: "session",
  version: 1,
  initial: emptyMemory,
  migrate(_doc, version) { throw new Error("Unsupported memory document version: " + version); },
  checkpointWhen: (_state, _ops, { deltasSinceBase }) => deltasSinceBase >= 100,
});

export function recordMemorySource(doc: Memory, id: ConversationId, last: EntryId, name: string, forkedAt: EntryId | null = null) {
  const previous = doc.sources?.[id];
  const registered = previous?.last ?? forkedAt;
  if (registered !== null && last <= registered) return false;
  doc.sources ??= {};
  doc.sources[id] = { through: forkedAt, ...previous, last, name };
  return true;
}

const planItems = z.array(z.string().trim().min(1).max(MAX_PLAN_ITEM_CHARS)).max(MAX_PLAN_ITEMS);
const planInput = z.object({ goals: planItems, nextSteps: planItems }).strict();
const planListParameter = {
  type: "array", maxItems: MAX_PLAN_ITEMS, items: { type: "string", minLength: 1, maxLength: MAX_PLAN_ITEM_CHARS },
} as const;
export const planParameters = {
  type: "object",
  properties: { goals: planListParameter, nextSteps: planListParameter },
  required: ["goals", "nextSteps"],
  additionalProperties: false,
} as const;

export function applyPlan(doc: Readonly<Memory>, input: unknown, at: number): Memory {
  return { ...doc, plan: { ...planInput.parse(input), updatedAt: at } };
}

const topicEdit = z.object({ id: z.string().min(1), action: z.enum(["resolve", "drop"]), note: z.string().optional() }).strict();
export const topicEditParameters = {
  type: "object",
  properties: { id: { type: "string", minLength: 1 }, action: { type: "string", enum: ["resolve", "drop"] }, note: { type: "string" } },
  required: ["id", "action"],
  additionalProperties: false,
} as const;

export function editTopic(doc: Memory, input: unknown) {
  const { id, action, note } = topicEdit.parse(input);
  const topic = doc.topics.find((item) => item.id === id);
  if (!topic) throw new Error(`Unknown memory topic: ${id}`);
  if (action === "drop") {
    doc.topics = doc.topics.filter((item) => item.id !== id);
  } else {
    if (topic.kind !== "open") throw new Error(`Memory topic ${id} is not open.`);
    topic.kind = "decision";
    if (note !== undefined) topic.note = note.slice(0, MAX_NOTE_CHARS);
    doc.topics = keepTopics([...doc.topics], new Set([id]));
  }
  return { id, action };
}

const note = z.string().transform(oneLine).pipe(z.string().min(1));
const change = z.object({ note, refs: z.array(z.string()).default([]) });
const keeperResult = z.object({
  topics: z.array(z.union([
    change.extend({ id: z.string().min(1), kind: topicKind.optional(), title: note.optional(), resolved: z.boolean().optional(), dropped: z.boolean().optional() }),
    change.extend({ id: z.undefined(), kind: topicKind, title: note, resolved: z.boolean().optional(), dropped: z.boolean().optional() }),
  ])),
  drift: z.array(change).default([]),
});

export function parseKeeperResult(result: unknown) {
  return keeperResult.parse(result);
}

function sameTopic(live: Topic, previous: Topic | undefined) {
  return previous !== undefined && live.kind === previous.kind && live.title === previous.title
    && live.note === previous.note && live.refs.length === previous.refs.length
    && live.refs.every((ref, index) => ref === previous.refs[index]);
}

export function applyKeeperResult(
  doc: Readonly<Memory>, update: ReturnType<typeof parseKeeperResult>, mainRefs: ReadonlySet<string> | undefined, at: number,
  shownTopics?: ReadonlyMap<string, Topic>,
): Memory {
  const topics = new Map(doc.topics.map((topic) => [topic.id, topic]));
  const editable = new Set(doc.topics.filter((topic) => !isThreadDigest(topic)
    && (shownTopics === undefined || sameTopic(topic, shownTopics.get(topic.id)))).map(({ id }) => id));
  const publicRefs = (refs: string[], existing: string[] = []) => mainRefs
    ? [...new Set([...existing, ...refs.filter((ref) => mainRefs.has(ref))])].slice(-MAX_REFS)
    : [];
  const changed = new Set<string>();
  let sequence = 1;
  for (const change of update.topics) {
    if (change.id !== undefined) {
      const existing = topics.get(change.id);
      if (!existing || !editable.has(existing.id)) continue;
      if (change.dropped) {
        topics.delete(existing.id);
        editable.delete(existing.id);
        continue;
      }
      topics.set(existing.id, {
        id: existing.id,
        kind: existing.kind === "open" && change.resolved ? "decision" : change.kind ?? existing.kind,
        title: change.title?.slice(0, MAX_TITLE_CHARS) ?? existing.title,
        note: change.note.slice(0, MAX_NOTE_CHARS),
        refs: publicRefs(change.refs, existing.refs),
      });
      changed.add(existing.id);
    } else {
      while (topics.has("t_" + sequence)) sequence++;
      const id = "t_" + sequence++;
      topics.set(id, {
        id, kind: change.kind, title: change.title.slice(0, MAX_TITLE_CHARS),
        note: change.note.slice(0, MAX_NOTE_CHARS), refs: publicRefs(change.refs),
      });
      changed.add(id);
    }
  }
  const drift = [...doc.drift, ...update.drift.map(({ note, refs }) => ({
    note: note.slice(0, MAX_NOTE_CHARS), at, refs: publicRefs(refs),
  }))].slice(-MAX_DRIFT);
  return { ...doc, topics: keepTopics([...topics.values()], changed), drift };
}

export function renderMemory(doc: Readonly<Memory>, maxChars: number): string | undefined {
  const cite = (refs: string[]) => refs.length ? " (refs: " + refs.join(", ") + ")" : "";
  const labels = { open: "Open", decision: "Decision", digest: "Digest" };
  const topicLine = ({ kind, title, note, refs }: Topic) =>
    "- " + labels[kind] + ": " + oneLine(title) + ": " + oneLine(note) + cite(refs);
  const lines = [
    ...doc.topics.filter(({ kind }) => kind !== "digest").map(topicLine),
    ...doc.plan.goals.map((goal) => "- Goal: " + oneLine(goal)),
    ...doc.plan.nextSteps.map((step) => "- Next step: " + oneLine(step)),
    ...doc.drift.map(({ note, refs }) => "- Drift: " + oneLine(note) + cite(refs)),
    ...doc.topics.filter(({ kind }) => kind === "digest").map(topicLine),
  ];
  let text = "";
  for (const line of lines) {
    const next = text ? text + "\n" + line : line;
    if (next.length > maxChars) break;
    text = next;
  }
  return text || undefined;
}

export function threadDigest(id: string, title: string, note: string): Topic {
  return { id: "th_" + id, kind: "digest", title: oneLine(title).slice(0, MAX_TITLE_CHARS), note: note.slice(0, MAX_NOTE_CHARS), refs: [] };
}

export function putThreadDigest(topics: readonly Topic[], digest: Topic) {
  return keepTopics([...topics.filter(({ id }) => id !== digest.id), digest], new Set([digest.id]));
}

function isThreadDigest({ id }: Topic) {
  return id.startsWith("th_");
}
