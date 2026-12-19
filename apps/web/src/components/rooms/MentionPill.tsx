import { Icon } from "../ui/Icon";
import { createEffect, createMemo, createSignal, createUniqueId, on, onCleanup, Show, untrack } from "solid-js";
import { insert } from "solid-js/web";
import { roomMentionId, roomMentionTokens } from "@mage/shared/room-mentions";
import type { FeedItem, FeedWindow, RoomMention, RoomRunStatus, RoomRunTrace } from "@mage/shared/types";
import { cancelRoomMention, fetchRoomFeed, fetchRoomMessage, fetchRoomRun, stopRoomRun, type RoomScope } from "../../api/rooms";
import { registerNova } from "../../lib/nova";
import type { RoomAgentProfile } from "../../lib/room-agents";
import { renderUserMarkdown } from "../chat/ChatBlocks";
import { RoomAgentAvatar } from "./RoomAgentAvatar";
import { argumentSummary } from "./RoomRunTrace";
import "./MentionPill.css";

export type RoomRunSelection = { agentId: string; name: string; messageId: string } &
  ({ runId: string; replyId?: undefined } | { replyId: string; runId?: undefined });

export function watchRoomRun(room: RoomScope, agentId: string, runId: string, callbacks: {
  onTrace: (trace: RoomRunTrace) => void;
  onEnd?: () => void;
  onError?: () => void;
}) {
  const lifetime = new AbortController();
  let pending = false;
  function end() {
    clearInterval(interval);
    callbacks.onEnd?.();
  }
  const refresh = async () => {
    if (pending) return;
    pending = true;
    try {
      const trace = await fetchRoomRun(room, agentId, AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]));
      if (lifetime.signal.aborted) return;
      if (trace.runId === runId) callbacks.onTrace(trace);
      else end();
    } catch (reason) {
      if (lifetime.signal.aborted) return;
      if (typeof reason === "object" && reason !== null && "status" in reason && reason.status === 404) end();
      else callbacks.onError?.();
    } finally { pending = false; }
  };
  const interval = setInterval(() => void refresh(), 3_000);
  onCleanup(() => { lifetime.abort(); clearInterval(interval); });
  void refresh();
}

const statusLabel = { received: "Received", working: "Working", replied: "Replied", ended: "Ended" };
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

export function formatElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** The line under the agent's name: "Working · 0:48", "Replied · 3:05 PM", "Received · waiting to start". */
export function mentionStatusLine(state: RoomMention["state"], detail: { elapsed?: number; repliedAt?: number } = {}) {
  if (state === "working") return detail.elapsed === undefined ? "Working" : `Working · ${formatElapsed(detail.elapsed)}`;
  if (state === "replied") return detail.repliedAt === undefined ? "Replied" : `Replied · ${clock.format(detail.repliedAt)}`;
  return state === "received" ? "Received · waiting to start" : "Ended";
}

function MentionPill(props: {
  room: RoomScope;
  token: string;
  name: string;
  agent?: RoomAgentProfile;
  mention: RoomMention;
  messageId: string;
  /** Timestamp of the request message. */
  requestedAt: number;
  run?: RoomRunStatus;
  canStop: boolean;
  canCancel: boolean;
  preferAbove?: boolean;
  onOpenRun: (selection: RoomRunSelection) => void;
}) {
  let pill!: HTMLButtonElement;
  let group!: HTMLSpanElement;
  let card: HTMLElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing = false;
  let pointerIsTouch = false;
  const id = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [step, setStep] = createSignal("");
  const [stepTool, setStepTool] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [now, setNow] = createSignal(Date.now());
  const [repliedAt, setRepliedAt] = createSignal<number>();
  const state = () => props.mention.state;
  const runId = () => props.run?.runId;

  function show() {
    clearTimeout(timer);
    if (!closing) setOpen(true);
  }

  function hide() {
    clearTimeout(timer);
    setOpen(false);
  }

  function scheduleClose() {
    clearTimeout(timer);
    timer = setTimeout(hide, 150);
  }

  function positionCard() {
    if (!card || !open()) return;
    const rect = pill.getBoundingClientRect();
    const margin = 16;
    const gap = 6;
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - card.offsetWidth - margin));
    const aboveSpace = rect.top - gap;
    const belowSpace = window.innerHeight - rect.bottom - gap;
    const above = props.preferAbove
      ? aboveSpace >= card.offsetHeight || belowSpace < card.offsetHeight && aboveSpace >= belowSpace
      : belowSpace < card.offsetHeight && aboveSpace > belowSpace;
    card.style.left = `${left}px`;
    card.style.top = `${above ? aboveSpace - card.offsetHeight : rect.bottom + gap}px`;
    card.classList.toggle("room-mention-card-above", above);
  }

  createEffect(positionCard);

  createEffect(() => {
    if (!open()) return;
    const reposition = () => positionCard();
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !group.contains(event.target)) hide();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reposition);
    if (card) observer?.observe(card);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      observer?.disconnect();
    });
  });
  createEffect(() => {
    const currentRun = runId();
    setStep("");
    setStepTool("");
    if (!open() || state() !== "working" || !currentRun) return;
    watchRoomRun(props.room, props.mention.agentId, currentRun, {
      onTrace(trace) {
        const last = trace.live ?? trace.items.at(-1);
        const round = last?.toolCalls.length || last?.reasoning.length ? last : trace.items.at(-1);
        const text = round?.reasoning.at(-1)?.trim().split(/\n+/).at(-1);
        const tool = round?.toolCalls.at(-1);
        setStepTool(tool?.name ?? "");
        setStep(tool ? argumentSummary(tool.arguments) : text ?? "");
      },
    });
  });
  // The gateway reports no run start. A run started by this request began at the request's
  // timestamp; a joined request counts from when this client first saw the run working.
  let seenWorking: number | undefined;
  createEffect(() => { if (state() === "working") seenWorking ??= Date.now(); });
  const elapsed = () => now() - (props.run?.messageId === props.messageId ? props.requestedAt : seenWorking ?? now());
  createEffect(() => {
    if (!open() || state() !== "working") return;
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(tick));
  });
  createEffect(() => {
    const reply = props.mention.replyId;
    if (!open() || state() !== "replied" || !reply) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    fetchRoomMessage(props.room, reply, controller.signal)
      .then((item) => { if (!controller.signal.aborted) setRepliedAt(item.timestamp); }, () => {});
  });
  onCleanup(() => clearTimeout(timer));

  async function endRequest() {
    if (busy()) return;
    const currentRun = runId();
    const working = state() === "working";
    if (working ? !props.canStop || !currentRun : state() !== "received" || !props.canCancel) return;
    setError("");
    setBusy(true);
    try {
      if (working && currentRun) await stopRoomRun(props.room, props.mention.agentId, currentRun);
      else await cancelRoomMention(props.room, props.messageId, props.mention.agentId);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not end the request.");
    } finally { setBusy(false); }
  }

  function openRun() {
    const base = { agentId: props.mention.agentId, name: props.name, messageId: props.messageId };
    const active = runId();
    const reply = props.mention.replyId;
    if (state() === "working" && active) props.onOpenRun({ ...base, runId: active });
    if (state() === "replied" && reply) props.onOpenRun({ ...base, replyId: reply });
    hide();
  }

  function enter(event: PointerEvent) {
    if (event.pointerType !== "touch") show();
  }

  function leave(event: PointerEvent) {
    if (event.pointerType !== "touch" && !card?.contains(document.activeElement)) scheduleClose();
  }

  return <span ref={group} class="room-mention" onFocusOut={(event) => {
      if (!(event.relatedTarget instanceof Node) || !group.contains(event.relatedTarget)) scheduleClose();
    }} onKeyDown={(event) => {
      if (event.key !== "Escape" || !open()) return;
      event.stopPropagation();
      event.preventDefault();
      closing = true;
      hide();
      pill.focus();
      closing = false;
    }}>
    <button ref={pill} type="button" class="room-mention-pill" data-state={state()}
      aria-label={`${props.token}, ${statusLabel[state()]}`} aria-expanded={open()} aria-controls={open() ? id : undefined}
      onPointerEnter={enter} onPointerLeave={leave}
      onPointerDown={(event) => { pointerIsTouch = event.pointerType === "touch"; }}
      onFocus={() => { if (!pointerIsTouch) show(); }}
      onClick={() => { if (pointerIsTouch && open()) hide(); else show(); }}>
      <span class="room-mention-at" aria-hidden="true">@</span>{props.name}
      <Show when={state() === "working"}>
        <canvas class="room-mention-nova" role="img" aria-label="Nova"
          ref={(element) => onCleanup(registerNova(element, pill))} />
      </Show>
      <Show when={state() === "replied"}>
        <Icon class="room-mention-check" name="check" role="img" aria-label="Replied" />
      </Show>
    </button>
    <Show when={open()}>
      <span class="room-mention-card" ref={(element) => { card = element; queueMicrotask(positionCard); }}
        id={id} role="group" aria-label={props.name + " request"} onPointerEnter={enter} onPointerLeave={leave}>
        <span class="room-mention-card-head">
          <Show when={props.agent}>{(agent) => <RoomAgentAvatar agent={agent()} size={28} />}</Show>
          <span><strong>{props.name}</strong>
            <span class="room-mention-status">{mentionStatusLine(state(), { elapsed: elapsed(), repliedAt: repliedAt() })}</span></span>
        </span>
        <Show when={state() === "working" && (stepTool() || step())}>
          <span class="room-mention-step"><Show when={stepTool()}><code>{stepTool()}</code>{step() ? " · " : ""}</Show>{step()}</span>
        </Show>
        <span class="room-mention-card-actions">
          <Show when={(state() === "working" && runId()) || (state() === "replied" && props.mention.replyId)}>
            <button type="button" class="room-mention-btn primary" onClick={openRun}>
              <Icon name="maximize-2" aria-hidden="true" />Open run
            </button>
          </Show>
          <Show when={state() === "received" && props.canCancel}>
            <button type="button" class="room-mention-btn" disabled={busy()} onClick={() => void endRequest()}>Cancel request</button>
          </Show>
          <Show when={state() === "working" && props.run}>
            <Show when={props.canStop}>
              <button type="button" class="room-mention-btn stop" disabled={busy()} onClick={() => void endRequest()}>
                <span class="room-mention-stop-square" aria-hidden="true" />Stop
              </button>
            </Show>
          </Show>
          <Show when={state() === "working" && props.run && !props.canStop}>
            <span class="room-mention-lock"><Icon name="lock" aria-hidden="true" />Only {props.run?.startedBy.name} can stop it</span>
          </Show>
        </span>
        <Show when={error()}><span role="alert" class="room-mention-error">{error()}</span></Show>
      </span>
    </Show>
  </span>;
}

type UserMessage = Extract<FeedItem, { role: "user" }>;

export function RoomMessageContent(props: {
  room: RoomScope;
  item: UserMessage;
  text?: string;
  agents: RoomAgentProfile[];
  status: Pick<FeedWindow, "roomRuns" | "roomQueued">;
  viewerId?: string;
  owner: boolean;
  preferAbove?: boolean;
  onOpenRun: (selection: RoomRunSelection) => void;
}) {
  const [refreshed, setRefreshed] = createSignal<{ source: UserMessage; message: UserMessage; verified: Map<string, string> }>();
  const currentRefresh = () => {
    const current = refreshed();
    return current?.source === props.item ? current : undefined;
  };
  const message = () => currentRefresh()?.message ?? props.item;
  const mentions = createMemo(() => new Map(message().mentions?.map((mention) => [mention.agentId, mention])));
  const activeRuns = createMemo(() => new Map(props.status.roomRuns?.map((run) => [run.agentId, run])));
  const runIds = createMemo<Map<string, string>>((prior) => {
    const next = new Map<string, string>();
    for (const [agentId, mention] of mentions()) {
      if (mention.state !== "working") continue;
      const active = activeRuns().get(agentId);
      // A joined request can be working on a run started by a different message.
      // Keep that association until the mention changes state. A later run for
      // the same agent is unrelated to an older row outside the live tail.
      const starterRun = active?.messageId === props.item.id ? active?.runId : undefined;
      const runId = prior.get(agentId) ?? currentRefresh()?.verified.get(agentId) ?? starterRun;
      if (runId) next.set(agentId, runId);
    }
    return next;
  }, new Map());
  const runFor = (id: string) => {
    const run = activeRuns().get(id);
    return run?.runId === runIds().get(id) ? run : undefined;
  };
  const stale = createMemo(() => [...mentions().values()].filter((mention) =>
    (mention.state === "working" && props.status.roomRuns && !runFor(mention.agentId)) ||
    (mention.state === "received" && props.status.roomQueued &&
      !props.status.roomQueued.some(({ messageId, agentId }) => messageId === props.item.id && agentId === mention.agentId)),
  ).map(({ agentId, state }) => [agentId, state, activeRuns().get(agentId)?.runId].join(":")).join(","));
  createEffect(() => {
    const source = props.item;
    if (!stale()) return;
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => { controller.abort(); clearTimeout(retry); });
    const candidates = untrack(() => [...mentions().values()].flatMap(({ agentId, state }) => {
      const active = activeRuns().get(agentId);
      const starterIsEarlier = active && Number(active.messageId.slice(2)) < Number(source.id.slice(2));
      return state === "working" && starterIsEarlier && !runIds().get(agentId) ? [active] : [];
    }));
    async function reconcile(tries: number) {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      try {
        // A joined request must still be Working in the same read as its candidate
        // run. History pages may have been produced before the socket's latest run.
        const page = candidates.length ? await fetchRoomFeed(props.room, { around: source.id }, 1, signal) : undefined;
        const item = page ? page.items.find(({ id }) => id === source.id) : await fetchRoomMessage(props.room, source.id, signal);
        if (controller.signal.aborted || item?.role !== "user") return;
        const verified = new Map(candidates.flatMap(({ agentId, runId }) =>
          item.mentions?.some((mention) => mention.agentId === agentId && mention.state === "working") &&
          page?.roomRuns?.some((run) => run.agentId === agentId && run.runId === runId) &&
          activeRuns().get(agentId)?.runId === runId ? [[agentId, runId] as const] : [],
        ));
        const before = mentions();
        const changed = item.mentions?.some((mention) => {
          const previous = before.get(mention.agentId);
          return previous?.state !== mention.state || previous.replyId !== mention.replyId;
        });
        if (changed || verified.size) setRefreshed({ source, message: item, verified });
        else if (tries > 1) retry = setTimeout(() => void reconcile(tries - 1), 300);
      } catch { /* A later authoritative frame can still update the mention. */ }
    }
    void reconcile(3);
  });
  const agentOf = (id: string) => props.agents.find((agent) => agent.id === id);
  const text = createMemo(() => props.text ?? props.item.text);
  const agentIds = createMemo(() => [...mentions().keys()], undefined, {
    equals: (previous, next) => previous.length === next.length && previous.every((id, index) => id === next[index]),
  });
  const body = createMemo(on([text, agentIds], ([source, ids]) => {
    const markdown = document.createElement("div");
    markdown.className = "markdown-content";
    markdown.innerHTML = renderUserMarkdown(source);
    const remaining = new Set(ids);
    const pill = (agentId: string, literal: string) => {
      const run = () => runFor(agentId);
      const mention = () => {
        const current = mentions().get(agentId)!;
        return current.state === "working" && runIds().get(agentId) && !run()
          ? { ...current, state: "ended" as const } : current;
      };
      const mount = document.createElement("span");
      insert(mount, <MentionPill room={props.room} token={literal}
        agent={agentOf(agentId)} name={agentOf(agentId)?.name ?? roomMentionId(agentId)}
        requestedAt={props.item.timestamp} mention={mention()} messageId={props.item.id} run={run()}
        canStop={props.owner || (!!props.viewerId && props.viewerId === run()?.startedBy.id)}
        canCancel={props.owner || (!!props.viewerId && props.viewerId === props.item.senderId)}
        preferAbove={props.preferAbove}
        onOpenRun={props.onOpenRun} />);
      return mount;
    };
    if (!remaining.size) return markdown;

    // Collect the original text nodes before inserting any live pill content.
    const walker = document.createTreeWalker(markdown, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => node.parentElement?.closest("code, pre, a")
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const textNodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) textNodes.push(node as Text);
    for (const node of textNodes) {
      if (!remaining.size) break;
      const replacement = document.createDocumentFragment();
      let end = 0;
      for (const { agentId, index } of roomMentionTokens(node.data, ids)) {
        if (!remaining.delete(agentId)) continue;
        const literal = node.data.slice(index, index + roomMentionId(agentId).length + 1);
        replacement.append(node.data.slice(end, index), pill(agentId, literal));
        end = index + literal.length;
      }
      if (!end) continue;
      replacement.append(node.data.slice(end));
      node.replaceWith(replacement);
    }
    for (const agentId of remaining) {
      const line = document.createElement("p");
      line.append(pill(agentId, "@" + roomMentionId(agentId)));
      markdown.append(line);
    }
    return markdown;
  }));
  return <>{body()}</>;
}
