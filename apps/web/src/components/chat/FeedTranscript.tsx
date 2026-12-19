import { channelSurface, SurfaceLogo } from "./SurfaceLogo";
import { Icon, type IconName } from "../ui/Icon";
import { UserImageThumbnails, createUserImages, type UserAttachmentUrl } from "./UserImageThumbnails";
import { createEffect, createMemo, createSignal, For, Index, onCleanup, Show, type Accessor, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { isNoReply } from "@mage/shared/no-reply";
import type { FeedDetail, FeedItem, FeedLive, FeedPart, FeedToolCall, InTurnMode, TurnPlan } from "@mage/shared/types";
import type { FullToolResultMessage, HistoryViewMode } from "../../api/types";
import { writeReplyClipboard } from "../../lib/clipboard";
import { formatReplyClipboard } from "../../lib/reply-clipboard";
import { CopyButton, createCopyFeedback } from "../CopyButton";
import { ActivityGroup, AssistantText, McpAppToolRow, UserText, type ActivityItem } from "./ChatBlocks";
import type { AppViewCall, AppViews } from "./appViews";
import type { createFeedWindow } from "./feed-window";
import { subagentGist } from "./subagent-gist";
import { SubagentDispatchRow, subagentDispatchArgs, subagentStatuses } from "./SubagentDispatchRow";
import { subagentElapsed, type ChatSubagents } from "./chat-subagents";
import type { SubagentRun } from "@mage/shared/types";

type Assistant = Extract<FeedItem, { role: "assistant" }>;

export function createFeedDetails(loadDetail: (id: string, signal: AbortSignal) => Promise<FeedDetail>, beforeChange: () => void) {
  type Cached = { text: string; count: number; activity?: string; detail?: FeedDetail; loaded?: true; controller: AbortController };
  const cache = new Map<string, Cached>();
  const [revision, setRevision] = createSignal(0);
  onCleanup(() => cache.forEach(({ controller }) => controller.abort()));

  const matches = (entry: Cached | undefined, item: Assistant) =>
    entry?.text === item.text && entry.count === item.toolCallCount;

  return {
    get(item: FeedItem, freshness?: "settled") {
      if (item.role !== "assistant" || !item.toolCallCount) return undefined;
      revision();
      const entry = cache.get(item.id);
      if (freshness === "settled" && (!entry?.loaded || entry.activity || !matches(entry, item))) return undefined;
      return entry?.detail;
    },
    load(item: FeedItem, activity?: string) {
      if (item.role !== "assistant" || !item.toolCallCount) return;
      const previous = cache.get(item.id);
      const matching = matches(previous, item);
      if (matching && previous?.activity === activity) return;
      previous?.controller.abort();
      cache.delete(item.id);
      const oldest = cache.size >= 200 ? cache.keys().next().value : undefined;
      if (oldest) {
        cache.get(oldest)?.controller.abort();
        cache.delete(oldest);
      }
      const detail = previous?.detail;
      const controller = new AbortController();
      const entry = { text: item.text, count: item.toolCallCount, activity, controller, detail };
      cache.set(item.id, entry);
      void loadDetail(item.id, controller.signal).then((detail) => {
        if (controller.signal.aborted) return;
        beforeChange();
        cache.set(item.id, { ...entry, detail, loaded: true });
        setRevision((value) => value + 1);
      }, () => {
        if (controller.signal.aborted) return;
        if (previous?.detail) cache.set(item.id, previous);
        else cache.delete(item.id);
      });
    },
  };
}

function toolResult(call: FeedToolCall, timestamp: number): FullToolResultMessage | undefined {
  const view = call.result?.view ?? call.view;
  if (!call.result && !view) return undefined;
  return {
    role: "toolResult",
    toolCallId: call.id,
    parentToolCallId: call.parentToolCallId,
    toolName: call.name,
    content: call.result?.text ? [{ type: "text", text: call.result.text }] : [],
    isError: call.isError,
    details: call.result?.diff ? { diff: call.result.diff } : undefined,
    view,
    timestamp,
  };
}

export function feedAppViewCalls(
  feed: ReturnType<typeof createFeedWindow>,
  details: ReturnType<typeof createFeedDetails>,
): AppViewCall[] {
  const forCalls = (calls: FeedToolCall[], timestamp: number, history: boolean) =>
    calls.flatMap((call) => {
      const result = toolResult(call, timestamp);
      return result?.view ? [{ id: call.id, timestamp, view: call.view, result, text: call.result?.text, history }] : [];
    });
  const live = feed.detached() ? null : feed.live();
  return [
    ...feed.items().flatMap((item) => forCalls(details.get(item)?.toolCalls ?? [], item.timestamp, true)),
    ...forCalls(live?.toolCalls ?? [], Date.now(), false),
  ];
}

type TranscriptProps = {
  agentId: string;
  gateway?: string;
  gatewayPending?: boolean;
  sessionId?: string;
  mode: HistoryViewMode;
  appViews: AppViews;
  agentName?: string;
  subagents?: ChatSubagents;
  flashingSubagent?: string;
  subagentModelName?: (run: SubagentRun) => string | undefined;
  onUserMessage: (viewKey: string, text: string) => Promise<void>;
};
type ToolRow = Extract<ActivityItem, { type: "tool" }> & { id: string };
type TraceEntry = Extract<ActivityItem, { type: "thinking" }> | { type: "tool"; call: FeedToolCall };

function feedToolRow(call: FeedToolCall, timestamp: number): ToolRow {
  return {
    type: "tool", id: call.id, name: call.name, arguments: call.arguments,
    parentToolCallId: call.parentToolCallId, status: call.status,
    result: toolResult(call, call.endedAt ?? timestamp), at: call.startedAt ?? timestamp,
  };
}

function FeedAppRow(props: TranscriptProps & { row: ToolRow }) {
  return <McpAppToolRow agentId={props.agentId} gateway={props.gateway} gatewayPending={props.gatewayPending}
    sessionId={props.sessionId} appViews={props.appViews} onUserMessage={props.onUserMessage}
    toolCallId={props.row.id} name={props.row.name} arguments={props.row.arguments} result={props.row.result} />;
}

function mergeToolCall(stored: FeedToolCall, live: FeedToolCall): FeedToolCall {
  const state = live.status === "running" && stored.status !== "running" ? stored : live;
  return {
    ...stored, ...live, status: state.status, isError: state.isError,
    result: live.result ?? stored.result, view: live.view ?? stored.view,
    startedAt: live.startedAt ?? stored.startedAt, endedAt: live.endedAt ?? stored.endedAt,
  };
}

function WorkingIndicator() {
  return <div class="message assistant thinking no-anim" role="status" aria-label="Working">
    <div class="thinking-dots" aria-hidden="true"><span /><span /><span /></div>
  </div>;
}

function FeedDispatchRows(props: TranscriptProps & { items: ActivityItem[] }) {
  const calls = createMemo(() => new Map(props.items.flatMap((item) =>
    item.type === "tool" && item.id && subagentDispatchArgs(item)
      ? [[item.id, {
        id: item.id, name: item.name, arguments: item.arguments,
        status: item.status ?? "done", isError: item.result?.isError ?? false,
      } satisfies FeedToolCall] as const] : []
  )));
  return <Show when={props.subagents} keyed>{(chat) =>
    <div class="subagent-dispatch-list">
      <For each={[...calls().keys()]}>{(id) =>
        <SubagentDispatchRow chat={chat} call={calls().get(id)!} agentName={props.agentName}
          flashing={props.flashingSubagent} modelName={props.subagentModelName} />
      }</For>
    </div>
  }</Show>;
}

function FeedActivity(props: TranscriptProps & {
  detail?: FeedDetail;
  settled?: FeedDetail;
  live?: FeedLive;
  timestamp: number;
  waiting: boolean;
}) {
  const running = createMemo(() => !!props.live);
  // The live projection contains only one round. Keep earlier entries in place until
  // detail catches up, and update the overlapping call without losing its result.
  const entries = createMemo<TraceEntry[]>((previous) => {
    const settled = props.settled;
    if (settled) return [
      ...settled.reasoning.map((content): TraceEntry => ({ type: "thinking", content })),
      ...settled.toolCalls.map((call): TraceEntry => ({ type: "tool", call })),
    ];
    const next = previous.slice();
    const toolIndices = new Map(next.flatMap((entry, index) => entry.type === "tool" ? [[entry.call.id, index] as const] : []));
    for (const source of [props.detail, props.live]) {
      if (!source) continue;
      for (const content of source.reasoning) {
        const index = next.findIndex((entry) => entry.type === "thinking" &&
          (entry.content.startsWith(content) || content.startsWith(entry.content)));
        const earlier = next[index];
        if (!earlier) next.push({ type: "thinking", content });
        else if (earlier.type === "thinking" && content.length > earlier.content.length) {
          next[index] = { type: "thinking", content };
        }
      }
      for (const call of source.toolCalls) {
        const index = toolIndices.get(call.id);
        if (index === undefined) {
          toolIndices.set(call.id, next.length);
          next.push({ type: "tool", call });
          continue;
        }
        const existing = next[index] as Extract<TraceEntry, { type: "tool" }>;
        next[index] = { type: "tool", call: mergeToolCall(existing.call, call) };
      }
    }
    return next;
  }, []);
  const rows = createMemo(() => {
    const activity: ActivityItem[] = [];
    const apps: ToolRow[] = [];
    for (const entry of entries()) {
      if (entry.type === "thinking") {
        activity.push(entry);
        continue;
      }
      const row = feedToolRow(entry.call, props.timestamp);
      if (row.result?.view) apps.push(row);
      else activity.push(row);
    }
    return { activity, apps };
  });
  return <>
    <Show when={props.waiting && entries().length === 0}><WorkingIndicator /></Show>
    <Show when={rows().activity.length}>
      <ActivityGroup items={rows().activity} simple={props.mode === "simple"} streaming={running()} working={running()} />
      <FeedDispatchRows {...props} items={rows().activity} />
    </Show>
    <Index each={rows().apps}>{(row) => <FeedAppRow {...props} row={row()} />}</Index>
  </>;
}

type TextPart = { type: "text"; text: string; timestamp?: number };
type AnswerPart = Exclude<FeedPart, { type: "text" }> | TextPart;
type AnswerRow = TextPart | { type: "app"; row: ToolRow } | { type: "activity"; items: ActivityItem[] };

function orderedAnswerParts(item: Assistant, detail: FeedDetail, live: FeedLive | undefined, previous?: AnswerPart[]): AnswerPart[] | undefined {
  if (!detail.parts?.length) return;
  const sameText = detail.text === item.text;
  const fresh = sameText && detail.toolCalls.length === item.toolCallCount;
  // The HTTP detail can read a later revision than the current live frame.
  const ahead = sameText ? detail.toolCalls.length > item.toolCallCount
    : detail.text.startsWith(item.text ? item.text + "\n" : "");
  const currentLive = ahead ? undefined : live;
  const liveCalls = new Map(currentLive?.toolCalls.map((call) => [call.id, call]));
  const previousCalls = new Map(previous?.flatMap((part) => part.type === "tool" ? [[part.call.id, part.call] as const] : []));
  const storedIds = new Set(detail.toolCalls.map(({ id }) => id));
  const unmatched = fresh ? [...liveCalls.values()].filter(({ id }) => !storedIds.has(id)) : [];
  const children = new Map<string, FeedToolCall[]>();
  const topLevel = new Set<string>();
  for (const call of unmatched) {
    const parent = call.parentToolCallId;
    if (!parent) topLevel.add(call.id);
    else {
      const siblings = children.get(parent) ?? [];
      siblings.push(call);
      children.set(parent, siblings);
    }
  }
  const parts: AnswerPart[] = [];
  const appendCall = (call: FeedToolCall) => {
    parts.push({ type: "tool", call });
    children.get(call.id)?.forEach(appendCall);
  };
  for (const part of detail.parts) {
    if (part.type !== "tool") parts.push(part);
    else {
      // The next generation can clear the live tool list before detail refreshes.
      const earlier = previousCalls.get(part.call.id);
      const stored = earlier ? mergeToolCall(earlier, part.call) : part.call;
      const update = liveCalls.get(part.call.id);
      appendCall(update ? mergeToolCall(stored, update) : stored);
    }
  }
  // The frame can contain more stored text while its detail is in flight.
  const prefix = detail.text ? detail.text + "\n" : "";
  const extraText = !sameText && item.text.startsWith(prefix) ? item.text.slice(prefix.length) : undefined;
  if (currentLive?.parts) {
    if (extraText) parts.push({ type: "text", text: extraText });
    const storedText = new Set(detail.parts.flatMap((part) => part.type === "text" ? [part.text] : []));
    const storedThinking = new Set(detail.parts.flatMap((part) => part.type === "thinking" ? [part.thinking] : []));
    // The live round continues in the order it happened.
    for (const part of currentLive.parts) {
      if (part.type === "tool") {
        if (topLevel.delete(part.call.id)) appendCall(liveCalls.get(part.call.id)!);
      } else if (part.type === "thinking") {
        if (!storedThinking.has(part.thinking)) parts.push(part);
      } else if (!storedText.has(part.text)) parts.push({ type: "text", text: part.text });
    }
    liveCalls.forEach((call, id) => { if (topLevel.delete(id)) appendCall(call); });
    return parts;
  }
  for (const id of topLevel) appendCall(liveCalls.get(id)!);
  if (extraText) parts.push({ type: "text", text: extraText });
  const lastText = parts.findLast((part) => part.type === "text")?.text;
  for (const thinking of currentLive?.reasoning ?? []) parts.push({ type: "thinking", thinking });
  if (currentLive?.text && currentLive.text !== lastText) parts.push({ type: "text", text: currentLive.text });
  return parts;
}

/** Live text has no stored time yet. */
function liveAnswerParts(parts: FeedPart[]): AnswerPart[] {
  return parts.map((part) => part.type === "text" ? { type: "text", text: part.text } : part);
}

/** Adds the settled final reply to held live parts: it replaces a trailing draft, or follows a trailing tool call. */
function settledFinal(parts: AnswerPart[], stored: string): AnswerPart[] {
  // An empty final reply drops all narration, as the settled message does.
  if (!stored) return parts.filter((part) => part.type !== "text");
  const endsOnText = parts.at(-1)?.type === "text";
  const narration = parts.filter((part) => part.type === "text");
  let rest = stored;
  for (const part of endsOnText ? narration.slice(0, -1) : narration) {
    if (!rest.startsWith(part.text)) return parts;
    rest = rest.slice(part.text.length).replace(/^\n/, "");
  }
  if (!endsOnText) return rest ? [...parts, { type: "text", text: rest }] : parts;
  return parts.map((part, index) => index === parts.length - 1 ? { type: "text", text: rest } : part);
}

function FeedAnswerParts(props: TranscriptProps & {
  parts: AnswerPart[];
  timestamp: number;
  running: boolean;
  renderText: (part: Accessor<TextPart>, last: Accessor<boolean>) => JSX.Element;
  renderFooter: () => JSX.Element;
}) {
  const rows = createMemo(() => {
    const rows: AnswerRow[] = [];
    for (const part of props.parts) {
      if (part.type === "text") {
        if (part.text) rows.push(part);
        continue;
      }
      const item = part.type === "thinking" ? { type: "thinking" as const, content: part.thinking }
        : feedToolRow(part.call, props.timestamp);
      if (item.type === "tool" && item.result?.view) {
        rows.push({ type: "app", row: item });
      } else {
        const last = rows.at(-1);
        if (last?.type === "activity") last.items.push(item);
        else rows.push({ type: "activity", items: [item] });
      }
    }
    return rows;
  });
  const lastText = createMemo(() => rows().findLastIndex((row) => row.type === "text"));
  return <>
    <Index each={rows()}>{(row, index) => {
      const current = <T extends AnswerRow["type"],>(type: T) => {
        const answerRow = row();
        return answerRow.type === type ? answerRow as Extract<AnswerRow, { type: T }> : undefined;
      };
      const streaming = () => props.running && index === rows().length - 1;
      return <>
        <Show when={current("activity")}>
          {(group) => <>
            <ActivityGroup items={group().items} simple={props.mode === "simple"} streaming={streaming()} working={streaming()} />
            <FeedDispatchRows {...props} items={group().items} />
          </>}
        </Show>
        <Show when={current("app")}>
          {(app) => <FeedAppRow {...props} row={app().row} />}
        </Show>
        <Show when={current("text")}>
          {(part) => props.renderText(part, () => lastText() === index)}
        </Show>
      </>;
    }}</Index>
    <Show when={lastText() === -1}>{props.renderFooter()}</Show>
  </>;
}

const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const fullFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" });
const weekdayFormatter = new Intl.DateTimeFormat(undefined, { weekday: "long" });
const dayFormatter = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric" });
const yearDayFormatter = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric", year: "numeric" });

/** Rows show the time only; the day lives in the separator above them. */
function FeedTime(props: { timestamp: number; sender?: string }) {
  return <time datetime={new Date(props.timestamp).toISOString()} title={[props.sender, fullFormatter.format(props.timestamp)].filter(Boolean).join(" · ")}>
    {timeFormatter.format(props.timestamp)}
  </time>;
}

const submissionLabels = {
  steer: { icon: "corner-down-right", live: "Steering", history: "Steered" },
  queue: { icon: "clock", live: "Queued", history: "" },
  interrupt: { icon: "hand", live: "Interrupting", history: "Interrupted" },
} as const;

function SubmissionLabel(props: { mode?: InTurnMode; live: boolean; agentName?: string; standalone?: boolean }) {
  const agent = () => props.agentName || "the agent";
  const subject = () => props.agentName || "The agent";
  const tooltip = (mode: InTurnMode) => {
    switch (mode) {
      case "steer": return `Sent into ${agent()}'s current turn. ${subject()} reads it before the next step.`;
      case "queue": return `${subject()} answers this after finishing the current turn.`;
      case "interrupt": return `Stopped ${agent()}'s current turn. It starts again from this message.`;
    }
  };

  return <Show when={props.mode}>{(mode) => <>
    {!props.standalone && " · "}<span class="feed-submission-mode" classList={{ "is-live": props.live }} title={tooltip(mode())}>
      <Icon name={submissionLabels[mode()].icon} aria-hidden="true" />
      {props.live ? submissionLabels[mode()].live
        : mode() === "interrupt" ? `Interrupted ${agent()}` : submissionLabels[mode()].history}
    </span>
  </>}</Show>;
}

function startOfDay(timestamp: number) {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** The current local day, kept fresh across midnight and when a sleeping tab wakes up. */
function createToday() {
  const [today, setToday] = createSignal(startOfDay(Date.now()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => {
    setToday(startOfDay(Date.now()));
    clearTimeout(timer);
    const next = new Date(today());
    next.setDate(next.getDate() + 1);
    timer = setTimeout(refresh, Math.max(1000, next.getTime() - Date.now() + 1000));
  };
  refresh();
  const wake = () => { if (document.visibilityState === "visible") refresh(); };
  document.addEventListener("visibilitychange", wake);
  onCleanup(() => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", wake);
  });
  return today;
}

export function formatFeedDay(timestamp: number, now = Date.now(), options?: { recentWeekdays?: boolean }) {
  const day = startOfDay(timestamp);
  const today = startOfDay(now);
  if (day === today) return "Today";
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === yesterday.getTime()) return "Yesterday";
  if (options?.recentWeekdays && day < yesterday.getTime()) {
    const earliest = new Date(today);
    earliest.setDate(earliest.getDate() - 6);
    if (day >= earliest.getTime()) return weekdayFormatter.format(day);
  }
  const sameYear = new Date(day).getFullYear() === new Date(today).getFullYear();
  return (sameYear ? dayFormatter : yearDayFormatter).format(day);
}

function MemoryRefreshed(props: { seam: Extract<FeedItem, { role: "seam" }> }) {
  const [open, setOpen] = createSignal(false);
  const [below, setBelow] = createSignal(false);
  let root!: HTMLDivElement;
  let pointer = "";
  const show = () => {
    const scroller = root.closest(".messages") ?? document.documentElement;
    setBelow(root.getBoundingClientRect().top - scroller.getBoundingClientRect().top < 200);
    setOpen(true);
  };
  const indexed = () => props.seam.carried.indexed;
  const tip = () => `${props.seam.id}-tip`;
  return <div ref={root} class="feed-refresh" classList={{ open: open() }}
    onPointerEnter={(event) => { if (event.pointerType === "mouse") show(); }}
    onPointerLeave={(event) => { if (event.pointerType === "mouse") setOpen(false); }}
    onFocusOut={(event) => { if (!root.contains(event.relatedTarget as Node | null)) setOpen(false); }}
    onKeyDown={(event) => { if (event.key === "Escape" && open()) { event.stopPropagation(); setOpen(false); } }}>
    <button type="button" class="feed-refresh-label" aria-describedby={tip()} aria-expanded={open()}
      onPointerDown={(event) => { pointer = event.pointerType; }}
      // A press focuses the button just before its click: let the click decide, so a tap is not undone.
      onFocus={() => { if (!pointer) show(); }}
      // A mouse already opened it on hover; taps and keyboard toggle it.
      onClick={() => { if (pointer !== "mouse" && open()) setOpen(false); else show(); pointer = ""; }}>
      <Icon name="refresh-cw" aria-hidden="true" /><span>Memory refreshed · <FeedTime timestamp={props.seam.timestamp} /></span>
    </button>
    <div class="feed-refresh-tip" id={tip()} role="tooltip" classList={{ below: below() }}>
      <b>Working memory tidied up</b>
      Carried over:
      <ul role="list">
        <li><Icon name="check" aria-hidden="true" />Notes: open loops, decisions and the plan</li>
        <li><Icon name="check" aria-hidden="true" />Recent messages, word for word</li>
        <Show when={indexed() > 0}>
          <li><Icon name="check" aria-hidden="true" />{indexed()} older request{indexed() === 1 ? "" : "s"} indexed to look up</li>
        </Show>
      </ul>
      Nothing was deleted. Everything above is still here and can be looked up.
    </div>
  </div>;
}

type FeedEvent = Extract<FeedItem, { role: "event" }>;

const surfaceNames = { slack: "Slack", mattermost: "Mattermost", discord: "Discord" } as const;

function threadIcon(item: Extract<FeedEvent, { kind: "thread-closed" }>) {
  return item.surface === "slack" ? "hash" : item.surface === "discord" ? "gamepad-2" : "messages-square";
}

function SubagentReportRow(props: { item: Extract<FeedEvent, { kind: "subagent" }> }) {
  const [expanded, setExpanded] = createSignal(false);
  const status = () => subagentStatuses[props.item.status];
  const gist = createMemo(() => subagentGist(props.item));
  const { feedback, copy } = createCopyFeedback(async () => {
    await navigator.clipboard.writeText(props.item.run);
    return true;
  });
  return <div class="feed-subagent" data-status={props.item.status}>
    <button class="feed-subagent-toggle" type="button" aria-expanded={expanded()} onClick={() => setExpanded(!expanded())}>
      <Icon name="chevron-right" class="feed-subagent-chevron" aria-hidden="true" />
      <Icon name={status().icon} class="feed-subagent-status" role="img" aria-label={status().label} />
      <span class="feed-subagent-summary">
        Subagent <b>{props.item.label}</b> {status().verb}
        <Show when={!expanded() && gist()}><span class="feed-subagent-gist"> · {gist()}</span></Show>
      </span>
      <FeedTime timestamp={props.item.timestamp} />
    </button>
    <Show when={expanded()}>
      <div class="feed-subagent-details">
        <div class="feed-subagent-body">
          <Show when={props.item.error}><p class="feed-subagent-error">{props.item.error}</p></Show>
          <Show when={props.item.text}>
            <AssistantText class="feed-subagent-markdown markdown-content" text={props.item.text} />
          </Show>
          <Show when={props.item.instruction}><p class="feed-subagent-instruction">{props.item.instruction}</p></Show>
        </div>
        <div class="feed-subagent-footer">
          <button type="button" class="subagent-link" aria-label="Copy run ID" title={props.item.run}
            data-feedback={feedback() || undefined} onClick={copy}>
            <span role="status">{feedback() || "Copy run ID"}</span>
          </button>
        </div>
      </div>
    </Show>
  </div>;
}

function FeedEventRow(props: {
  agentId: string; item: FeedEvent; onReopenThread?: (id: string) => void; reopenable?: (id: string) => boolean; busy?: boolean;
}) {
  if (props.item.kind === "subagent") return <SubagentReportRow item={props.item} />;
  if (props.item.kind === "subagent-completion") {
    const { label, status, durationMs, timestamp } = props.item;
    const appearance = subagentStatuses[status];
    return <div class="feed-subagent" data-status={status}>
      <div class="feed-subagent-completion">
        <Icon name={appearance.icon} class="feed-subagent-status" role="img" aria-label={appearance.label} />
        <span class="feed-subagent-summary">Subagent <b>{label}</b> {appearance.verb}</span>
        <span class="subagent-elapsed">{subagentElapsed(0, durationMs)}</span>
        <FeedTime timestamp={timestamp} />
      </div>
    </div>;
  }
  const thread = () => props.item.kind === "thread-closed" ? props.item : undefined;
  const run = () => props.item.kind === "background" ? props.item : undefined;
  const outcome = () => props.item.text.trim();
  return <div class="feed-event" data-kind={props.item.kind}
    classList={{ warn: run()?.status === "unanswered" }}>
    <Show when={thread()}>{(item) => <>
      <Icon name={threadIcon(item())} aria-hidden="true" />
      <span class="feed-event-text">
        {item().group ? "Group DM thread " : item().surface && item().surface !== "web" ? `${surfaceNames[item().surface as keyof typeof surfaceNames]} thread ` : "Thread "}
        <b>{item().title}</b> closed{outcome() ? ": " + outcome() : ""}
      </span>
      <FeedTime timestamp={item().timestamp} />
      {/* Only threads the live thread list still holds as closed can be reopened; cached rows may be stale. */}
      <Show when={item().threadId && props.onReopenThread && props.reopenable?.(item().threadId!)}>
        <button type="button" class="feed-event-link" disabled={props.busy}
          onClick={() => props.onReopenThread?.(item().threadId!)}>Reopen</button>
      </Show>
    </>}</Show>
    <Show when={run()}>{(item) => <>
      <Icon name={item().surface === "webhook" ? "zap" : "clock"}
        role="img" aria-label={item().surface === "webhook" ? "Webhook" : "Scheduled job"} />
      <span class="feed-event-text">
        <b>{item().name}</b>
        {item().status === "done" ? (outcome() ? ": " + outcome() : " finished")
          : (item().status === "aborted" ? " stopped" : " failed") + (outcome() ? ": " + outcome() : "")}
      </span>
      <FeedTime timestamp={item().timestamp} />
      <A class="feed-event-link" href={`/chat/${encodeURIComponent(props.agentId)}?run=${encodeURIComponent(item().run)}`}>Open run</A>
    </>}</Show>
  </div>;
}

const stepLabels = { pending: "Pending", in_progress: "In progress", stopped: "Not finished", completed: "Completed", attention: "Needs attention" };

// Once the turn is over nothing is in progress any more: a step the agent left
// running is shown as not finished instead of spinning forever. A lost feed is
// not a settled turn: the run may still be going, so the step stays in progress.
function TurnChecklist(props: { plan: TurnPlan; settled: boolean }) {
  const status = (step: TurnPlan["steps"][number]) => props.settled && step.status === "in_progress" ? "stopped" : step.status;
  return <div class="feed-plan">
    <div class="feed-plan-header">
      <span>Plan for this task</span>
      <span>{props.plan.steps.filter((step) => step.status === "completed").length} of {props.plan.steps.length} done</span>
    </div>
    <Show when={props.plan.explanation}>
      {(caption) => <div class="feed-plan-caption" title={caption()}>{caption()}</div>}
    </Show>
    <ul role="list" aria-label="Turn plan">
      <Index each={props.plan.steps}>{(step) => <li data-status={status(step())}>
        <span class="feed-plan-box" role="img" aria-label={stepLabels[status(step())]} data-status={status(step())}>
          <Show when={step().status === "completed"}><Icon name="check" aria-hidden="true" /></Show>
          <Show when={step().status === "attention"}><Icon name="exclamation-mark" aria-hidden="true" /></Show>
        </span>
        <div>
          <span>{step().text}</span>
          <Show when={step().note}>{(note) => <div class="feed-plan-note">{note()}</div>}</Show>
        </div>
      </li>}</Index>
    </ul>
  </div>;
}

export function FeedTranscript(props: TranscriptProps & {
  feed: ReturnType<typeof createFeedWindow>;
  details: ReturnType<typeof createFeedDetails>;
  sending: boolean;
  flashing?: string;
  /** Skip a repeated first day label when a thread's source already shows that day. */
  precedingTimestamp?: number;
  showUserActions?: boolean;
  onStartThread?: (messageId: string) => void;
  /** Label and tooltip of the thread button. Agent chat: "Start a thread from here". */
  threadLabel?: string;
  /** Icon for the thread button. Agent chat uses the Git branch icon. */
  threadIcon?: IconName;
  /** Per-row eligibility for the thread button. A message that already has a thread offers none. */
  canStartThread?: (messageId: string) => boolean;
  /** Rendered under a message, after its actions: the room's link to the thread that started there. */
  threadLink?: (messageId: string) => JSX.Element;
  onReopenThread?: (threadId: string) => void;
  reopenable?: (threadId: string) => boolean;
  threadActionBusy?: boolean;
  resolveUserAttachmentUrl?: UserAttachmentUrl;
  showAttachmentCards?: boolean;
  userContent?: (item: Accessor<Extract<FeedItem, { role: "user" }>>,
    images: ReturnType<typeof createUserImages> & { resolveUrl?: UserAttachmentUrl }) => JSX.Element;
  roomReplyFiles?: (detail: FeedDetail) => JSX.Element;
  /** Room feeds: a sender head (avatar, name, time) above each message instead of the chat footer. */
  userAvatar?: (item: Extract<FeedItem, { role: "user" }>) => JSX.Element;
  isViewer?: (item: Extract<FeedItem, { role: "user" }>) => boolean;
  showAssistantSender?: boolean;
  assistantAvatar?: (item: Extract<FeedItem, { role: "assistant" }>) => JSX.Element;
  /** Room reply action, immediately after Copy. */
  assistantReplyAction?: (item: Extract<FeedItem, { role: "assistant" }>) => JSX.Element;
  /** Extra buttons in a reply's action row, after Copy and the thread button. */
  assistantActions?: (item: Extract<FeedItem, { role: "assistant" }>) => JSX.Element;
}) {
  const live = createMemo(() => props.feed.detached() ? null : props.feed.live());
  const running = createMemo(() => !!live());
  const lastUserId = createMemo(() => props.feed.items().findLast((item) => item.role === "user")?.id);
  const livePlan = createMemo(() => live()?.plan);
  const today = createToday();
  const direct = () => !props.userAvatar && !props.showAssistantSender;
  type Turn = { key: string; plan?: TurnPlan; previousSegment?: string };
  type Transcript = { rows: Map<string, FeedItem | undefined>; days: Map<string, string>; active?: Turn; interrupted?: Turn };
  const transcript = createMemo((prior: Transcript | undefined): Transcript => {
    const rows = new Map<string, FeedItem | undefined>();
    let turn = "answer:";
    let previousSegment: string | undefined;
    for (const item of props.feed.items()) {
      if (item.role === "assistant") {
        // Two stored answers in one turn keep their own rows.
        const held = rows.get(turn);
        if (held && held.id !== item.id) turn = "answer:" + item.id;
        rows.set(turn, item);
      } else {
        rows.set(item.id, item);
        if (item.role === "seam") {
          // Keep the earlier answer in place when the run continues below the divider.
          if (rows.get(turn)?.role === "assistant") previousSegment = turn;
          turn = "answer:" + item.id;
        } else if (item.role === "user" || item.role === "failure" || (item.role === "event" && item.kind === "subagent")) {
          previousSegment = undefined;
          turn = "answer:" + item.id;
        }
      }
    }
    const active = running() ? { key: turn, plan: livePlan(), previousSegment } : undefined;
    // Only feed_end preserves the last live turn; normal settlement uses storage.
    const interrupted = props.feed.lost() ? prior?.interrupted ?? prior?.active : undefined;
    // Keep the same answer slot even if it has no stored message yet.
    const answerKey = (active ?? interrupted)?.key;
    if (answerKey && !rows.has(answerKey)) rows.set(answerKey, undefined);
    // A day label sits above the first row of each local day, pending sends included.
    const now = today();
    const days = new Map<string, string>();
    let previous = props.precedingTimestamp === undefined ? undefined : startOfDay(props.precedingTimestamp);
    const label = (key: string, timestamp: number) => {
      const day = startOfDay(timestamp);
      if (day !== previous) days.set(key, formatFeedDay(timestamp, now, { recentWeekdays: direct() }));
      previous = day;
    };
    for (const [key, item] of rows) label(key, item?.timestamp ?? Math.max(now, previous ?? 0));
    if (!props.feed.detached()) props.feed.pendingSends().forEach((send, index) => label(`pending:${index}`, send.timestamp));
    return { rows, days, active, interrupted };
  });
  const visible = new Map<Element, (visible: boolean) => void>();
  const observer = typeof IntersectionObserver === "function"
    ? new IntersectionObserver((entries) => {
      for (const entry of entries) visible.get(entry.target)?.(entry.isIntersecting);
    }, { rootMargin: "400px 0px" })
    : undefined;
  onCleanup(() => observer?.disconnect());
  // A result may settle without changing the answer text or tool count.
  const liveActivity = createMemo(() => {
    const current = props.feed.live();
    return current && JSON.stringify([current.runId, current.toolCalls.map(({ id, status }) => [id, status])]);
  });
  const showWorking = () => {
    if (live()) return false;
    const last = props.feed.items().at(-1);
    return !!props.feed.pendingSends().length || (props.sending && (!last || last.role === "user"));
  };

  // Without hover, a tap on a message shows its action row. One row is open at a time.
  const [actionsOpen, setActionsOpen] = createSignal<string>();
  const toggleActions = (key: string, event: MouseEvent) => {
    if ((event.target as Element).closest("button, a, input, textarea, select, summary, [role=button]")) return;
    setActionsOpen((open) => open === key ? undefined : key);
  };

  const threadLabel = () => props.threadLabel ?? "Start a thread from here";
  const StartThreadButton = (button: { id: string }) => (
    <Show when={props.onStartThread && (props.canStartThread?.(button.id) ?? true)}>
      <button type="button" class="copy-button feed-branch-button icon-tip" disabled={props.threadActionBusy}
        data-tip={threadLabel()} aria-label={threadLabel()}
        onClick={() => props.onStartThread?.(button.id)}>
        <Icon name={props.threadIcon ?? "git-branch"} aria-hidden="true" />
      </button>
    </Show>
  );

  return <>
    <Show when={props.feed.status() === "loading" && !props.feed.items().length}>
      <div class="feed-notice" role="status">Loading messages…</div>
    </Show>
    <Show when={props.feed.status() === "not-found"}><div class="feed-notice" role="status">Message not found.</div></Show>
    <Show when={props.feed.status() === "error"}><div class="feed-notice" role="alert">Could not load messages.</div></Show>
    <For each={[...transcript().rows.keys()]}>{(key) => {
      const item = createMemo(() => transcript().rows.get(key));
      const isRunning = createMemo(() => transcript().active?.key === key);
      const activity = () => isRunning() ? live() ?? undefined : undefined;
      const [near, setNear] = createSignal(false);
      const observe = (row: HTMLElement) => {
        visible.set(row, setNear);
        observer?.observe(row);
        onCleanup(() => {
          observer?.unobserve(row);
          visible.delete(row);
        });
      };
      createEffect(() => {
        const message = item();
        if (near() && message) props.details.load(message, isRunning() ? liveActivity() ?? undefined : undefined);
      });
      const assistant = () => {
        const current = item();
        return current?.role === "assistant" ? current : undefined;
      };
      const assistantSender = () => props.showAssistantSender ? assistant()?.sender : undefined;
      const detail = createMemo(() => {
        const message = assistant();
        return message && props.details.get(message);
      });
      const settledDetail = createMemo(() => {
        const message = assistant();
        return !isRunning() && message ? props.details.get(message, "settled") : undefined;
      });
      const timedAssistant = () => {
        const message = assistant();
        return message && (!isRunning() || message.text || message.deliveries?.length) ? message : undefined;
      };
      const interrupted = () => transcript().interrupted?.key === key ? transcript().interrupted : undefined;
      const settled = () => !isRunning() && !interrupted();
      const plan = () => {
        const current = transcript().active ?? transcript().interrupted;
        if (current?.plan && current.previousSegment === key) return undefined;
        return (current?.key === key ? current.plan : undefined) ?? assistant()?.plan;
      };
      const user = () => {
        const current = item();
        return current?.role === "user" ? current : undefined;
      };
      const seam = () => {
        const current = item();
        return current?.role === "seam" ? current : undefined;
      };
      const failure = () => {
        const current = item();
        return current?.role === "failure" ? current : undefined;
      };
      const event = () => {
        const current = item();
        return current?.role === "event" ? current : undefined;
      };
      const text = () => {
        const stored = assistant()?.text;
        const partial = activity()?.text;
        return stored && partial && stored !== partial ? stored + "\n" + partial : partial || stored;
      };
      // The settled final reply decides silence; narration before it does not.
      // Before detail loads (a reload), the item's `reply` is the final reply at the end of the joined text.
      const joined = () => {
        const all = text() ?? "";
        const reply = assistant()?.reply;
        return reply !== undefined && !activity()?.text && all.length > reply.length && all.endsWith(reply)
          ? { head: all.slice(0, all.length - reply.length).replace(/\n$/, ""), tail: reply }
          : { head: "", tail: all };
      };
      const finalText = () => orderedAnswer()?.parts.findLast((part) => part.type === "text")?.text ?? joined().tail;
      const silent = () => settled() && !assistant()?.stopped && isNoReply(finalText() ?? "");
      const timestamp = Date.now();
      // The last ordered live parts of this answer, kept for the window before its detail loads.
      const lastLive = createMemo((previous: FeedPart[] | undefined) => {
        const parts = activity()?.parts;
        return parts?.length ? parts : previous;
      });
      const orderedAnswer = createMemo((previous: { id: string; parts: AnswerPart[] } | undefined) => {
        const message = assistant();
        const loaded = detail();
        if (message && loaded) {
          const earlier = previous?.id === message.id && !settledDetail() ? previous.parts : undefined;
          const parts = orderedAnswerParts(message, loaded, activity(), earlier);
          return parts ? { id: message.id, parts } : undefined;
        }
        const frame = activity();
        if (!message && frame?.parts?.length) return { id: "live", parts: liveAnswerParts(frame.parts) };
        const held = lastLive();
        if (message && !frame && held && message.toolCallCount > 0 &&
          held.filter((part) => part.type === "tool").length === message.toolCallCount) {
          return { id: message.id, parts: settledFinal(liveAnswerParts(held), message.text) };
        }
      });
      const flatLive = () => {
        const current = activity();
        const saved = assistant();
        // The live frame cannot locate a stored round before its detail arrives.
        return current && saved && !detail()
          ? { ...current, toolCalls: [], reasoning: saved.toolCallCount && saved.text ? [] : current.reasoning }
          : current;
      };
      // Only the final reply can be silent; narration before it never is.
      const quiet = (bubble: { footer: boolean }) => silent() && bubble.footer;
      const ReplyButtons = (reply: { message: Assistant }) => <>
        <CopyButton label="Copy reply" copy={() => writeReplyClipboard(formatReplyClipboard([reply.message.text]))} />
        {props.assistantReplyAction?.(reply.message)}
        <StartThreadButton id={reply.message.id} />
        {props.assistantActions?.(reply.message)}
      </>;
      const AnswerMessage = (bubble: { text?: string; timestamp?: number; footer: boolean; streaming?: boolean }) => {
        const replyTime = () => bubble.timestamp ?? (direct() && bubble.footer ? timedAssistant()?.timestamp : undefined);
        const Time = () => <Show when={!quiet(bubble) && !assistantSender() && replyTime() !== undefined}>
          <FeedTime timestamp={replyTime()!} sender={direct() ? assistant()?.sender || props.agentName : undefined} />
        </Show>;
        return <div class="message assistant no-anim" classList={{ "full-message": props.mode === "full", streaming: bubble.streaming }}>
          <Show when={quiet(bubble)} fallback={
            <Show when={bubble.text}>{(content) =>
              <AssistantText class="content markdown-content" text={content()} options={{ copyCode: true }} />
            }</Show>
          }>
            <div class="feed-silent-reply" title="The agent decided this message needed no answer.">
              {assistantSender() || props.agentName || "The agent"} chose not to reply anything.
              <Show when={!assistantSender() && bubble.timestamp !== undefined}>
                {" "}<FeedTime timestamp={bubble.timestamp!} sender={direct() ? assistant()?.sender || props.agentName : undefined} />
              </Show>
            </div>
          </Show>
          <Show when={bubble.footer && plan()}>{(current) => <TurnChecklist plan={current()} settled={settled()} />}</Show>
          <Show when={(!quiet(bubble) && replyTime() !== undefined && !assistantSender())
            || (bubble.footer && timedAssistant() && (direct() && !quiet(bubble) || assistant()?.stopped || assistant()?.deliveries?.length))}>
            <div class="message-time" classList={{ "feed-reply-foot": direct() && bubble.footer, "feed-narration-time": direct() && !bubble.footer }}>
              <Show when={!direct()}><Time /></Show>
              <Show when={bubble.footer && timedAssistant()}>{(message) => <>
                <Show when={message().stopped}>{" "}<span>Stopped</span></Show>
                <For each={message().deliveries}>{(delivery) => <span>{delivery.surface} · {delivery.state}</span>}</For>
                <Show when={direct()}><Time /></Show>
                <Show when={direct() && !quiet(bubble) && message().text && settled()}>
                  <span class="feed-reply-actions">
                    <ReplyButtons message={message()} />
                  </span>
                </Show>
              </>}</Show>
              <Show when={direct() && (!bubble.footer || !timedAssistant())}><Time /></Show>
            </div>
          </Show>
        </div>;
      };
      const Day = () => <Show when={transcript().days.get(key)}>{(day) =>
        <div class="feed-day" role="separator" aria-label={day()}>{day()}</div>
      }</Show>;
      const row = <div ref={observe} class="feed-row" data-feed-message={item()?.id} onClick={(event) => toggleActions(key, event)}
        classList={{ "direct-feed-row": direct(), "feed-user-row": direct() && !!user(), "feed-flash": !!item() && props.flashing === item()?.id, "feed-row-actions-open": actionsOpen() === key }}>
        <Show when={direct()}><Day /></Show>
        <Show when={user()}>
          {(message) => {
            const images = createUserImages(() => message().attachments, () => message().text, props.showAttachmentCards);
            return <>
              <Show when={direct() && channelSurface(message().surface)}>{(source) => <div class="feed-user-source">
                <SurfaceLogo surface={message().surface} /><span>via {source().name} · DM</span>
              </div>}</Show>
              <Show when={!props.userContent}><UserImageThumbnails images={images.thumbs()} onError={images.fail} resolveUrl={props.resolveUserAttachmentUrl} /></Show>
              <div class="message user no-anim" classList={{ "image-only": !props.userContent && images.thumbs().length > 0 && !images.text() }}>
                <Show when={!direct()}>
                  <div class="message-time">
                    <Show when={props.userAvatar} fallback={<>
                      {message().sender}{message().surface && message().surface !== "web" ? ` · ${message().surface}` : ""} · <FeedTime timestamp={message().timestamp} />
                      <SubmissionLabel mode={message().inTurn} agentName={props.agentName}
                        live={message().inTurn === "steer" && running() && message().id === lastUserId()} />
                    </>}>{(avatar) => <>
                      {avatar()(message())}
                      <strong class="feed-sender">{message().sender}</strong>
                      <Show when={props.isViewer?.(message())}><span class="feed-sender-tag">(you)</span></Show>
                      <Show when={message().surface && message().surface !== "web"}><span class="feed-sender-tag">{message().surface}</span></Show>
                      <FeedTime timestamp={message().timestamp} />
                    </>}</Show>
                  </div>
                </Show>
                <Show when={props.userContent || images.text()}>
                  {props.userContent ? <div class="content">{props.userContent(message, { ...images, resolveUrl: props.resolveUserAttachmentUrl })}</div> : <UserText text={images.text()} />}
                </Show>
              </div>
              <Show when={direct() && message().inTurn}>
                <div class="feed-user-submission">
                  <SubmissionLabel mode={message().inTurn} agentName={props.agentName} standalone
                    live={message().inTurn === "steer" && running() && message().id === lastUserId()} />
                </div>
              </Show>
              <Show when={direct() || props.showUserActions}>
                <div class="feed-user-actions" role={direct() ? undefined : "group"}
                  aria-label={direct() ? undefined : "Message actions"}>
                  <Show when={direct()}><FeedTime timestamp={message().timestamp} sender={message().sender} /></Show>
                  <Show when={props.showUserActions}>
                    <CopyButton label="Copy message" copy={() => writeReplyClipboard(formatReplyClipboard([message().text]))} />
                    <StartThreadButton id={message().id} />
                  </Show>
                </div>
              </Show>
              {props.threadLink?.(message().id)}
            </>;
          }}
        </Show>
        <Show when={key.startsWith("answer:")}>
          <Show when={assistantSender()}>{(name) =>
            <div class="room-assistant-attribution">
              {props.assistantAvatar?.(assistant()!)}
              <strong class="feed-sender">{name()}</strong><span class="feed-sender-tag">agent</span>
              <FeedTime timestamp={assistant()!.timestamp} />
            </div>
          }</Show>
          <Show when={orderedAnswer()?.parts} fallback={<>
            <FeedActivity {...props} live={flatLive()} detail={detail()} settled={settledDetail()}
              timestamp={assistant()?.timestamp ?? timestamp} waiting={!!activity() && !text() && !assistant()?.toolCallCount} />
            <Show when={!orderedAnswer() && joined().head}>
              <AnswerMessage text={joined().head} footer={false} />
            </Show>
            <Show when={text() || assistant()?.deliveries?.length || plan()}>
              <AnswerMessage text={joined().tail} timestamp={timedAssistant()?.timestamp} footer streaming={isRunning()} />
            </Show>
          </>}>{(parts) =>
            <FeedAnswerParts {...props} parts={parts()} timestamp={assistant()?.timestamp ?? timestamp} running={isRunning()}
              renderText={(part, last) => <AnswerMessage text={part().text} timestamp={part().timestamp} footer={last()}
                streaming={isRunning() && last() && (!!activity()?.parts || part().text === activity()?.text) && part().timestamp === undefined} />}
              renderFooter={() => <Show when={assistant()?.deliveries?.length || plan()}><AnswerMessage footer /></Show>} />
          }</Show>
        </Show>
        <Show when={props.roomReplyFiles && settledDetail()}>{(detail) => props.roomReplyFiles?.(detail())}</Show>
        <Show when={!direct() && settled() && !silent() && !!assistant()?.text && assistant()}>{(message) =>
          <div class="feed-reply-actions" role="group" aria-label="Message actions"><ReplyButtons message={message()} /></div>
        }</Show>
        <Show when={key.startsWith("answer:") && assistant() && !isRunning()}>{props.threadLink?.(assistant()!.id)}</Show>
        <Show when={seam()}>{(marker) => <MemoryRefreshed seam={marker()} />}</Show>
        <Show when={event()}>
          {(current) => <FeedEventRow agentId={props.agentId} item={current()}
            onReopenThread={props.onReopenThread} reopenable={props.reopenable} busy={props.threadActionBusy} />}
        </Show>
        <Show when={failure()}>
          {(notice) => <div class="message assistant system-message no-anim" role="status"
            classList={{ "tool-interrupted": notice().kind === "tool_interrupted" }}>{notice().text}</div>}
        </Show>
      </div>;
      return <><Show when={!direct()}><Day /></Show>{row}</>;
    }}</For>
    <Show when={!props.feed.detached()}>
      <For each={props.feed.pendingSends()}>{(send, index) => <>
        <Show when={transcript().days.get(`pending:${index()}`)}>{(day) => <div class="feed-day" role="separator" aria-label={day()}>{day()}</div>}</Show>
        <Show when={direct()} fallback={
          <div class="message user no-anim">
            <UserText text={send.text} />
            <div class="message-time">
              <FeedTime timestamp={send.timestamp} />
              <Show when={!props.userAvatar}><SubmissionLabel mode={send.inTurn} agentName={props.agentName} live /></Show>
            </div>
          </div>
        }>
          <div class="feed-row direct-feed-row feed-user-row">
            <div class="message user no-anim"><UserText text={send.text} /></div>
            <Show when={send.inTurn}><div class="feed-user-submission">
              <SubmissionLabel mode={send.inTurn} agentName={props.agentName} live standalone />
            </div></Show>
          </div>
        </Show>
      </>}</For>
      <Show when={showWorking()}><WorkingIndicator /></Show>
    </Show>
  </>;
}
