import type { RuntimeLiveTools } from "./runtime.js";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc, AssistantEntry, CompactionEntry, LiveDoc, ToolResultEntry, type Conversation, type ConversationId, type ConversationView, type Cursor, type EntryId, type EntryQuery, type EntryRecord, type Harness, type LiveState, type RunFailure, type Storage, type SubmissionId, type Tx } from "@earendil-works/pi-durable";
import type { AgentConfig, DeliveryFile, FeedItem, FeedLive, FeedWindow, RoomRunTrace, TurnPlan } from "@mage/shared";
import { activeDurableContextUsage, feedBoundary, feedDetail, answerEndedAt, feedItems, isFeedMessage, projectLive, projectRecords, projectReplyRounds, projectRunRounds, publicText, closedThreadEvent, subagentReportAsUser, type PublicRecord } from "./feed-projection.js";
import { ThreadError } from "./contract.js";
import { AbortedRuns, ChildInputEntry, InputEntry, isPrivateThread, ReviewDoc, RUNTIME_API, RoomInput, ThreadMap, ThreadNoteEntry } from "./state.js";
import type { DeliveryQueue } from "./outbox.js";

export const emptyFeedWindow: FeedWindow = { items: [], hasBefore: false, hasAfter: false, live: null };

function activityExcerpt(text: string) {
  // The web composer supplies this placeholder when it sends only attachments.
  const attachment = /^(?:Attached file\(s\)\.\r?\n\r?\n)?Attachments: ([^\r\n]+)$/.exec(text.trim());
  if (attachment) return ("Sent " + attachment[1]).replace(/\s+/g, " ").slice(0, 120);
  return text.replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^[\]\r\n]+)\]\([^()\r\n]*\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ").trim().slice(0, 120);
}

type MemorySourceLabel = { source: ConversationId; sourceName: string };
export type MemoryTranscript = {
  messages: ({ id: string; role: "user" | "assistant"; text: string } & Partial<MemorySourceLabel>)[];
  toolResults: ({ name: string; text: string } & Partial<MemorySourceLabel>)[];
};

export const transcriptBytes = (transcript: MemoryTranscript) => Buffer.byteLength(JSON.stringify(transcript));

export function entryId(id: string): EntryId | undefined {
  if (!/^m_(?:0|[1-9]\d*)$/.test(id)) return;
  const value = Number(id.slice(2));
  if (Number.isSafeInteger(value)) return value as EntryId;
}

export type FeedSelector = { direction: "before" | "after" | "around"; id: string };

async function stoppedTasksBefore(harness: Harness, conversation: Conversation, run: NonNullable<LiveState["run"]>, tx?: Tx) {
  if (run.first === undefined) return [];
  const stopped = tx ? await tx.doc(AbortedRuns, conversation.id) : await harness.snapshot(AbortedRuns, conversation.id, context);
  return stopped?.byFirst[run.first]?.filter((lastTask) => lastTask < run.taskId) ?? [];
}

export async function runIdFor(harness: Harness, conversation: Conversation, run: NonNullable<LiveState["run"]>, tx?: Tx) {
  if (run.first === undefined) return;
  // An older watch revision can still be projected after an abort. Count only
  // the aborts that preceded this generation, even when the first entry is reused.
  const count = (await stoppedTasksBefore(harness, conversation, run, tx)).length;
  return `${run.first}-${count}`;
}

export async function continueStoppedRun(tx: Tx, conversation: Conversation, next: SubmissionId, failed?: RunFailure) {
  // A continue can reuse the aborted run's first entry. Record the cutoff
  // in the same commit as the submission so the new run has a distinct ID.
  if (failed?.first !== undefined) {
    const stopped = await tx.doc(AbortedRuns, conversation.id);
    stopped.byFirst[failed.first] = [...(stopped.byFirst[failed.first] ?? []), failed.taskId];
  }
  await conversation.admit(tx, { type: "continue", requestId: "stop:keep:" + next });
}

export function observeFeed(view: ConversationView) {
  const selected = view.docs[AgentDoc.definition.kind]?.extensions;
  return {
    through: view.entries.at(-1)?.id ?? null,
    live: view.docs[LiveDoc.definition.kind] as LiveState | undefined,
    selected: Array.isArray(selected) ? selected.filter((name): name is string => typeof name === "string") : [],
  };
}

type FeedObservation = ReturnType<typeof observeFeed>;
type LegacyNoteKey = (entry: EntryRecord) => Promise<string | undefined>;

export class DurableFeed {
  constructor(
    private readonly harness: Harness,
    private readonly agent: AgentConfig,
    private readonly invisibleNames: (selected: readonly string[]) => ReadonlySet<string>,
    private readonly viewFor: (conversation: Conversation, id: string) => unknown,
    private readonly deliveries: DeliveryQueue,
    private readonly storage: Pick<Storage, "scanSubmissions">,
    private readonly runtimeToolsFor: (conversation: Conversation) => RuntimeLiveTools | undefined,
  ) {}

  private async scan(conversation: Conversation, query: Omit<EntryQuery, "conversationId">, boundaries?: number) {
    const entries: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await conversation.entries(query, 200, cursor, context);
      for (const entry of page.items) {
        entries.push(entry);
        // A complete boundary closes the adjacent answer and counts as an item.
        if (boundaries !== undefined && feedBoundary(entry) && --boundaries === 0) return entries;
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return entries;
  }

  async observe(conversation: Conversation) {
    const watch = await conversation.watch(context, { min: 1, max: 1 });
    try {
      return observeFeed(watch.value);
    } finally {
      await watch.stop();
    }
  }

  async replyRounds(conversation: Conversation, after: EntryId, through: EntryId) {
    const entries = await this.scan(conversation, { order: "ascending", minEntryId: after, maxEntryId: through });
    const review = await this.harness.snapshot(ReviewDoc, conversation.id, context);
    return projectReplyRounds(entries.filter(({ id }) => id > after), review?.byTask ?? {});
  }

  private async projectionRules(conversation: Conversation, selected?: readonly string[]) {
    const extensions = selected ?? (await this.harness.snapshot(AgentDoc, conversation.id, context))?.extensions;
    const hiddenNames = this.invisibleNames(Array.isArray(extensions) ? extensions : []);
    const review = await this.harness.snapshot(ReviewDoc, conversation.id, context);
    const project = (entries: EntryRecord[], legacy?: ReadonlyMap<EntryId, string>) =>
      projectRecords(entries, review?.byTask ?? {}, hiddenNames, this.agent.language ?? "en", legacy);
    return { project, review, hiddenNames };
  }

  private async project(conversation: Conversation, entries: EntryRecord[], selected?: readonly string[], legacy?: ReadonlyMap<EntryId, string>) {
    const { project, review, hiddenNames } = await this.projectionRules(conversation, selected);
    return { records: project(entries, legacy), review, hiddenNames };
  }

  private async *memoryTurns(conversation: Conversation, min: EntryId | undefined, max: EntryId) {
    const query = { order: "ascending" as const, minEntryId: min, maxEntryId: max };
    let entries: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await conversation.entries(query, 200, cursor, context);
      for (const entry of page.items) {
        // Keep every round and result of a grouped answer in the same projection.
        if (entries.length && feedBoundary(entry)) {
          yield entries;
          entries = [];
        }
        entries.push(entry);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    if (entries.length) yield entries;
  }

  private memoryTranscript(records: ReturnType<typeof projectRecords>, maxBytes: number, label?: MemorySourceLabel): MemoryTranscript {
    const messages = feedItems(records.map(subagentReportAsUser)).flatMap((item) => item.role === "user" || item.role === "assistant"
      ? [{ id: item.id, role: item.role, text: item.text.slice(0, 4_000), ...label }]
      : []);
    const turn: MemoryTranscript = { messages, toolResults: [] };
    // Preserve the grouped messages even when a single turn is large. Tool
    // outputs use the remaining space and are supplementary to the messages.
    while (transcriptBytes(turn) > maxBytes) {
      const longest = messages.reduce((a, b) => a.text.length >= b.text.length ? a : b);
      if (!longest.text.length) {
        messages.pop();
      } else {
        longest.text = longest.text.slice(0, Math.floor(longest.text.length / 2));
      }
    }
    let remaining = maxBytes - transcriptBytes(turn);
    for (const record of records) {
      if (record.kind !== "result") continue;
      const result = { name: record.message.toolName, text: publicText(record.message.content).slice(0, 1_000), ...label };
      const bytes = Buffer.byteLength(JSON.stringify(result)) + 1;
      if (bytes > remaining) break;
      turn.toolResults.push(result);
      remaining -= bytes;
    }
    return turn;
  }

  async *memoryBatches(conversation: Conversation, min: EntryId | undefined, max: EntryId, maxBytes: number, label?: MemorySourceLabel) {
    const { project } = await this.projectionRules(conversation);
    let batch: MemoryTranscript = { messages: [], toolResults: [] };
    let through: EntryId | undefined;
    for await (const entries of this.memoryTurns(conversation, min, max)) {
      // Keep Main's room for a second group. A settled source can use the full
      // budget to retain its grouped messages and their labels.
      const turn = this.memoryTranscript(project(entries), label ? maxBytes : Math.floor(maxBytes / 2), label);
      const combined = {
        messages: [...batch.messages, ...turn.messages],
        toolResults: [...batch.toolResults, ...turn.toolResults],
      };
      if (through !== undefined && transcriptBytes(combined) > maxBytes) {
        yield { ...batch, through };
        batch = turn;
      } else {
        batch = combined;
      }
      through = entries.at(-1)!.id;
    }
    if (through !== undefined) yield { ...batch, through };
  }

  async read(conversation: Conversation, window?: { limit: number; id?: EntryId }, observation?: FeedObservation, legacy?: LegacyNoteKey) {
    // Watch entries supply a high-water mark only. Page the transcript at that
    // revision so a stored answer and its earlier partial cannot coexist.
    const through = observation?.through;
    const upper = through === null ? undefined
      : window?.id === undefined || (through !== undefined && through < window.id) ? through : window.id;
    const older = through === null ? [] : await this.scan(conversation, { order: "descending", maxEntryId: upper },
      window && window.limit + 2);
    const entries = older.reverse();
    if (window?.id !== undefined && through !== null && (through === undefined || through >= window.id)) {
      const newer = await this.scan(conversation, { order: "ascending", minEntryId: window.id, maxEntryId: through }, window.limit + 2);
      for (const entry of newer) {
        if (entry.id !== window.id || entries.at(-1)?.id !== window.id) entries.push(entry);
      }
    }
    const notes = new Map<EntryId, string>();
    if (legacy) {
      for (const entry of entries) {
        if (!ThreadNoteEntry.is(entry) || entry.data) continue;
        const key = await legacy(entry);
        if (key !== undefined) notes.set(entry.id, key);
      }
    }
    return { ...await this.project(conversation, entries, observation?.selected, notes), entries, contextUsage: activeDurableContextUsage(entries) };
  }

  private async answerProjection(conversation: Conversation, answerId: EntryId) {
    const entries = await this.scan(conversation, { order: "descending", maxEntryId: answerId }, 1);
    // Delivery and Room consumers look up the logical answer, including rounds before compaction.
    const { records } = await this.project(conversation, entries.reverse().filter((entry) => !CompactionEntry.is(entry)));
    const round = records.find((record) => record.kind === "assistant" && record.entryId === answerId);
    if (round?.kind !== "assistant") return;
    return { records, id: round.id };
  }

  async answerDetail(conversation: Conversation, answerId: EntryId) {
    const answer = await this.answerProjection(conversation, answerId);
    return answer && feedDetail(answer.records, answer.id);
  }

  /** Room panels interleave only CLI runtime turns; native rounds keep the flat buckets. */
  async roomAnswerDetail(conversation: Conversation, answerId: EntryId) {
    const answer = await this.answerProjection(conversation, answerId);
    const detail = answer && feedDetail(answer.records, answer.id);
    if (!detail) return;
    const runtime = answer.records.some((record) => record.kind === "assistant" && record.id === answer.id && record.message.meta?.api === RUNTIME_API);
    if (runtime) return detail;
    return { ...detail, parts: undefined };
  }

  async roomRun(conversation: Conversation): Promise<RoomRunTrace | undefined> {
    const observed = await this.observe(conversation);
    const run = observed.live?.run;
    if (!run || run.first === undefined || observed.through === null) return;
    let entries = await this.scan(conversation, { order: "ascending", minEntryId: run.first, maxEntryId: observed.through });
    const stopped = await stoppedTasksBefore(this.harness, conversation, run);
    if (stopped.length) {
      const lastStoppedTask = Math.max(...stopped);
      const firstRound = entries.findIndex((entry) => AssistantEntry.is(entry) &&
        entry.byTaskId !== undefined && entry.byTaskId > lastStoppedTask);
      entries = firstRound === -1 ? [] : entries.slice(firstRound);
    }
    const projection = await this.project(conversation, entries, observed.selected);
    const live = await this.live(conversation, observed, projection, false);
    if (!live?.runId) return;
    if (observed.live?.generation?.message?.api !== RUNTIME_API) delete live.parts;
    const current = (await this.harness.snapshot(LiveDoc, conversation.id, context))?.run;
    if (!current || await runIdFor(this.harness, conversation, current) !== live.runId) return;
    const items = projectRunRounds(projection.records);
    const activeRound = observed.live?.tools?.length ? entries.reverse().find(AssistantEntry.is) : undefined;
    if (activeRound && items.at(-1)?.id === "m_" + activeRound.id) {
      const currentRound = items.pop()!;
      live.text ||= currentRound.text;
      if (!live.reasoning.length) live.reasoning = currentRound.reasoning;
    }
    return { runId: live.runId, items, live };
  }

  async answerPlan(conversation: Conversation, answerId: EntryId) {
    const projection = await this.answerProjection(conversation, answerId);
    const answer = projection && feedItems(projection.records).find((item) => item.id === projection.id);
    if (answer?.role === "assistant") return answer.plan;
  }

  async answerFiles(conversation: Conversation, answerId: EntryId): Promise<DeliveryFile[]> {
    const answer = await this.answerDetail(conversation, answerId);
    return answer?.toolCalls.flatMap(({ result, view }) => {
      const file = result?.view?.file ?? view?.file;
      if (!file) return [];
      const { fileId, filename, size, title } = file;
      return [{ fileId, filename, size, ...(title !== undefined && { title }) }];
    }) ?? [];
  }

  async forkPoint(conversation: Conversation, messageId: string) {
    const id = entryId(messageId);
    if (id === undefined) return;
    const observed = await this.observe(conversation);
    const { records, entries } = await this.read(conversation, { id, limit: 1 }, observed);
    const items = feedItems(records);
    const index = items.findIndex((item) => item.id === messageId && isFeedMessage(item));
    if (index < 0) return;
    if (items[index]?.role === "user") return id;

    const { run } = observed.live ?? {};
    if (run && !run.afterRun && run.first !== undefined && id >= run.first) {
      throw new ThreadError(409, "Message is still running");
    }

    let last = id;
    let interrupted = false;
    const seam = items.slice(index + 1).find((item) => item.role === "seam");
    for (const entry of entries) {
      if (entry.id < id) continue;
      if (feedBoundary(entry) || (seam && entry.id === entryId(seam.id))) break;
      if (AssistantEntry.is(entry)) {
        if (interrupted) break;
        last = entry.id;
      } else if (ToolResultEntry.is(entry)) {
        // An interruption splits public answers after the whole tool round.
        interrupted ||= entry.data?.diagnostics?.some(({ code }) => code === "interrupted") ?? false;
        last = entry.id;
      }
    }
    return last;
  }

  async activity(conversation: Conversation | undefined, forkedAt?: EntryId) {
    if (!conversation) return { running: false, lastResponseAt: 0, replyDoneAt: 0, excerpt: "" };
    const observation = await this.observe(conversation);
    const running = Boolean(observation.live?.run);
    let latest: Extract<FeedItem, { role: "user" | "assistant" }> | undefined;
    let reply: Extract<FeedItem, { role: "assistant" }> | undefined;
    let selector: FeedSelector | undefined;
    for (let remaining = 200; remaining > 0;) {
      const page = await this.itemPage(conversation, Math.min(remaining, 20), {
        selector, observed: observation, includePlan: false, includeDeliveries: false,
      });
      if (!page?.items.length) break;
      const newestFirst = page.items.slice().reverse().filter(isFeedMessage);
      const own = forkedAt === undefined ? newestFirst : newestFirst.filter((item) => (entryId(item.id) ?? 0) > forkedAt);
      latest ??= own[0];
      reply = own.find((item) => item.role === "assistant");
      // Once the page reaches inherited history, older pages cannot have an own reply.
      if (reply || !page.hasBefore || own.length < newestFirst.length) break;
      remaining -= newestFirst.length;
      selector = { direction: "before", id: page.items[0].id };
    }
    const excerpt = latest ? activityExcerpt(latest.text) : "";
    return {
      running,
      lastResponseAt: reply?.timestamp ?? 0,
      // A tab's unread dot wants the finished reply: 0 while a run may still be adding to it.
      replyDoneAt: running || !reply ? 0 : answerEndedAt.get(reply) ?? reply.timestamp,
      excerpt,
      ownExcerpt: latest?.role === "user",
      lastMessageAt: latest?.timestamp,
      replyExcerpt: reply && (reply === latest ? excerpt : activityExcerpt(reply.text)),
    };
  }

  private async legacyNoteKeys(conversationId: ConversationId) {
    const keys = new Map<EntryId, string>();
    let cursor: Cursor | undefined;
    do {
      const page = await this.storage.scanSubmissions({ conversationId, status: "done" }, 200, cursor, context);
      for (const submission of page.items) {
        if (submission.type !== "write" || submission.entry === undefined) continue;
        const key = /^(?:thread-note:([^:]+):\d+|thread-note:(dm:\d+:\d+)|group-link:([^:]+):\d+:.+)$/.exec(submission.requestId ?? "");
        const thread = key?.[1] ?? key?.[2] ?? key?.[3];
        if (thread) keys.set(submission.entry, thread);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return keys;
  }

  // Superseded closes stay in `all` so a cursor on one still pages; `hidden` lists the rows results omit.
  private async threadEvents(conversation: Conversation, input: PublicRecord[], last: EntryId | undefined, through: EntryId | null, legacy: LegacyNoteKey, owner?: string) {
    const records = await this.withoutUnusedLegacyCloses(input);
    const hidden = new Set<string>();
    const keys = new Set(records.flatMap((record) => record.kind === "event" && record.item.kind === "thread-closed" && record.item.closeKey ? [record.item.closeKey] : []));
    if (!keys.size) return { records, hidden };
    const newer = new Set<string>();
    // Look past the page so an old close cannot return when the user pages back.
    if (last !== undefined && through !== null && last < through) {
      let cursor: Cursor | undefined;
      do {
        const page = await conversation.entries({ order: "ascending", minEntryId: last, maxEntryId: through }, 200, cursor, context);
        for (const entry of page.items) {
          if (entry.id <= last) continue;
          if (!ThreadNoteEntry.is(entry)) continue;
          const event = closedThreadEvent(entry, entry.data ? undefined : await legacy(entry));
          const key = event?.item.kind === "thread-closed" ? event.item.closeKey : undefined;
          if (key && keys.has(key)) newer.add(key);
        }
        cursor = page.next;
      } while (cursor !== undefined && newer.size < keys.size);
    }
    const map = owner === undefined ? undefined : await this.harness.snapshot(ThreadMap, context);
    const all: PublicRecord[] = [];
    for (let index = records.length - 1; index >= 0; index--) {
      const record = records[index]!;
      if (record.kind !== "event" || record.item.kind !== "thread-closed" || !record.item.closeKey) {
        all.push(record);
        continue;
      }
      const key = record.item.closeKey;
      if (newer.has(key)) {
        hidden.add(record.item.id);
        all.push(record);
        continue;
      }
      newer.add(key);
      const id = record.threadKey;
      const thread = id === undefined ? undefined : map?.threads[id];
      all.push(owner !== undefined && !record.item.group && isPrivateThread(thread, owner)
        ? { ...record, item: { ...record.item, threadId: id } } : record);
    }
    return { records: all.reverse(), hidden };
  }

  private async hasOwnUserTurn(conversation: Conversation, forkedAt?: EntryId) {
    const query = { order: "ascending" as const, minEntryId: forkedAt };
    let cursor: Cursor | undefined;
    do {
      const page = await conversation.entries(query, 200, cursor, context);
      if (page.items.some((entry) => (forkedAt === undefined || entry.id > forkedAt) &&
        (InputEntry.is(entry) || ChildInputEntry.is(entry) || (RoomInput.is(entry) && entry.model?.[0]?.role === "user")))) return true;
      cursor = page.next;
    } while (cursor !== undefined);
    return false;
  }

  // Older gateways wrote a close note even for a thread that never had its own user turn.
  private async withoutUnusedLegacyCloses(records: PublicRecord[]) {
    if (!records.some((record) => record.kind === "event" && record.legacyThread)) return records;
    const threads = (await this.harness.snapshot(ThreadMap, context))?.threads ?? {};
    const unused = new Map<string, boolean>();
    const isUnused = async (id: string) => {
      const thread = threads[id];
      if (!thread) return false;
      let result = unused.get(id);
      if (result === undefined) {
        const conversation = await this.harness.conversation(thread.conversationId, context);
        result = conversation !== undefined &&
          !await this.hasOwnUserTurn(conversation, thread.forkedAt);
        unused.set(id, result);
      }
      return result;
    };
    const kept: PublicRecord[] = [];
    for (const record of records) {
      if (record.kind === "event" && record.legacyThread && await isUnused(record.legacyThread)) continue;
      kept.push(record);
    }
    return kept;
  }

  async window(
    conversation: Conversation,
    limit: number,
    { selector, observation, includePlan = true, includeRuns = false, owner }: {
      selector?: FeedSelector; observation?: FeedObservation; includePlan?: boolean; includeRuns?: boolean; owner?: string;
    } = {},
  ): Promise<FeedWindow | undefined> {
    const observed = observation ?? await this.observe(conversation);
    const page = await this.itemPage(conversation, limit, { selector, observed, includePlan, includeDeliveries: true, includeRuns, owner });
    if (!page) return;
    const { projection, ...window } = page;
    return { ...window, live: await this.live(conversation, observed, selector ? undefined : projection, includePlan) };
  }

  private async itemPage(
    conversation: Conversation,
    limit: number,
    { selector, observed, includePlan, includeDeliveries, includeRuns, owner }: {
      selector?: FeedSelector; observed: FeedObservation; includePlan: boolean; includeDeliveries: boolean; includeRuns?: boolean; owner?: string;
    },
  ) {
    const id = selector && entryId(selector.id);
    if (selector && id === undefined) return;
    const notes = new Map<ConversationId, Promise<Map<EntryId, string>>>();
    const legacy: LegacyNoteKey = async ({ id, conversationId }) => {
      // Inherited entries retain the conversation that wrote their submission.
      let keys = notes.get(conversationId);
      if (!keys) {
        keys = this.legacyNoteKeys(conversationId);
        notes.set(conversationId, keys);
      }
      return (await keys).get(id);
    };
    const projection = await this.read(conversation, { limit, id }, observed, legacy);
    // Forked threads inherit Main entries, but their feed has no turn checklist.
    const records = includePlan ? projection.records : projection.records.filter(({ kind }) => kind !== "plan");
    const { records: shown, hidden } = await this.threadEvents(conversation, records, projection.entries.at(-1)?.id, observed.through, legacy, owner);
    const everything = feedItems(shown, includeDeliveries ? await this.deliveries.forFeed(conversation.id) : undefined, includeRuns);
    const items = everything.filter(({ id }) => !hidden.has(id));
    let start = Math.max(0, items.length - limit);
    let end = items.length;
    if (selector) {
      const found = everything.findIndex(({ id }) => id === selector.id);
      if (found < 0) return undefined;
      // A superseded close is a cursor position for before/after, never a result or an around target.
      const index = items.findIndex(({ id }) => id === selector.id);
      if (index < 0 && selector.direction === "around") return undefined;
      const visibleBefore = everything.slice(0, found).filter(({ id }) => !hidden.has(id)).length;
      switch (selector.direction) {
        case "before":
          end = visibleBefore;
          start = Math.max(0, end - limit);
          break;
        case "after":
          start = visibleBefore + (index < 0 ? 0 : 1);
          end = Math.min(items.length, start + limit);
          break;
        case "around":
          start = Math.max(0, Math.min(items.length - limit, index - Math.floor(limit / 2)));
          end = Math.min(items.length, start + limit);
          break;
      }
    }
    return {
      items: items.slice(start, end), hasBefore: start > 0, hasAfter: end < items.length,
      projection,
    };
  }

  async live(
    conversation: Conversation,
    observed: FeedObservation,
    projection?: Pick<Awaited<ReturnType<DurableFeed["read"]>>, "records" | "review" | "hiddenNames">,
    includePlan = true,
  ): Promise<FeedLive | null> {
    const { live } = observed;
    if (!live?.run) return null;
    const source = projection ?? (live.tools?.length || (includePlan && live.run.turns > 0)
      ? await this.read(conversation, { limit: 1 }, observed) : undefined);
    const first = live.run.first;
    let plan: TurnPlan | undefined;
    if (includePlan && first !== undefined && source) {
      for (let index = source.records.length - 1; index >= 0; index--) {
        const record = source.records[index]!;
        if (record.kind === "user" || record.kind === "failure" ||
          (record.kind === "event" && (record.item.kind === "background" || record.item.kind === "subagent"))) break;
        if (record.kind === "plan" && record.entryId >= first) {
          plan = record.plan;
          break;
        }
      }
    }
    // The task decision carries the CLI catalog's hidden names even without a preloaded projection.
    const review = source ? source.review : await this.harness.snapshot(ReviewDoc, conversation.id, context);
    const runtimeTools = this.runtimeToolsFor(conversation);
    return {
      ...projectLive(live, source?.records ?? [], review?.byTask ?? {}, source?.hiddenNames ?? this.invisibleNames(observed.selected),
        (id) => this.viewFor(conversation, id), runtimeTools?.task === live.run.taskId ? runtimeTools : undefined),
      runId: await runIdFor(this.harness, conversation, live.run),
      ...(plan ? { plan } : {}),
    };
  }
}
