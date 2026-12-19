import { Icon } from "../ui/Icon";
import { batch, createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { FeedDetail, FeedItem, FeedPart, FeedLive, FeedWindow } from "@mage/shared/types";
import { roomMentionId, roomMentionTokens } from "@mage/shared/room-mentions";
import { fetchRoomMessage, stopRoomRun, type RoomScope } from "../../api/rooms";
import type { RoomAgentProfile } from "../../lib/room-agents";
import { Tooltip } from "../ui/Tooltip";
import { useIsPhone } from "../../lib/viewport";
import { formatElapsed, watchRoomRun, type RoomRunSelection } from "./MentionPill";
import { RoomAgentAvatar } from "./RoomAgentAvatar";
import { RoomRunTrace as RoomRunTraceView, type Round } from "./RoomRunTrace";
import "./RoomRunPanel.css";

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
type UserMessage = Extract<FeedItem, { role: "user" }>;

export function RoomRunPanel(props: {
  room: RoomScope;
  selection: RoomRunSelection;
  agent?: RoomAgentProfile;
  /** Other room agents, to show display names in the request's mentions. */
  agents?: RoomAgentProfile[];
  status: Pick<FeedWindow, "roomRuns" | "roomQueued">;
  viewerId?: string;
  owner: boolean;
  singleUser: boolean;
  onClose: () => void;
  onBack?: () => void;
}) {
  const isPhone = useIsPhone();
  let close!: HTMLButtonElement;
  let back: HTMLButtonElement | undefined;
  onMount(() => { if (isPhone() || props.onBack) (back ?? close).focus({ preventScroll: true }); });
  const [error, setError] = createSignal("");
  const [retry, setRetry] = createSignal(0);
  const [ended, setEnded] = createSignal(false);
  const [replied, setReplied] = createSignal(false);
  const [request, setRequest] = createSignal<UserMessage>();
  const [now, setNow] = createSignal(Date.now());
  const [stopping, setStopping] = createSignal(false);
  const [stopError, setStopError] = createSignal("");
  const run = () => props.selection.runId === undefined ? undefined
    : props.status.roomRuns?.find(({ agentId, runId }) => agentId === props.selection.agentId && runId === props.selection.runId);
  // The feed's run list drops a run as soon as it settles, before the next poll sees it end.
  const working = () => props.selection.runId !== undefined && !ended() && !replied() && (!props.status.roomRuns || !!run());
  const canStop = () => working() && (props.owner || (!!props.viewerId && props.viewerId === run()?.startedBy.id));
  // The gateway reports no run start: use the request's time, or when this panel first saw the run.
  const openedAt = Date.now();
  const elapsed = () => now() - (request()?.timestamp ?? openedAt);
  const name = () => props.agent?.name ?? props.selection.name;
  createEffect(() => {
    if (!working()) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(tick));
  });
  createEffect(() => {
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    fetchRoomMessage(props.room, props.selection.messageId, controller.signal).then((item) => {
      if (!controller.signal.aborted && item.role === "user") setRequest(item);
    }, () => {});
  });
  const asked = () => {
    const item = request();
    if (!item) return [];
    const ids = item.mentions?.map(({ agentId }) => agentId) ?? [];
    const parts: (string | { name: string })[] = [];
    let last = 0;
    for (const { agentId, index } of roomMentionTokens(item.text, ids)) {
      const rawId = roomMentionId(agentId);
      parts.push(item.text.slice(last, index));
      parts.push({ name: [props.agent, ...(props.agents ?? [])].find((agent) => agent?.id === agentId)?.name ?? rawId });
      last = index + rawId.length + 1;
    }
    return [...parts, item.text.slice(last)];
  };
  async function stop() {
    const runId = props.selection.runId;
    if (stopping() || !runId) return;
    setStopError("");
    setStopping(true);
    try {
      await stopRoomRun(props.room, props.selection.agentId, runId);
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 409) setStopError(error.message);
    } finally {
      setStopping(false);
    }
  }
  // Only rounds materialized by the endpoint survive the run. A live sample may contain held thinking.
  const [confirmedRounds, setConfirmedRounds] = createSignal<Round[]>([]);
  const [liveRound, setLiveRound] = createSignal<Round>();
  const [answer, setAnswer] = createSignal("");
  const rounds = () => {
    const live = working() ? liveRound() : undefined;
    return live ? [...confirmedRounds(), live] : confirmedRounds();
  };
  function show(items: Pick<FeedDetail, "reasoning" | "toolCalls" | "parts">[], live: FeedLive | null) {
    batch(() => {
      setError("");
      setConfirmedRounds(items.map(({ reasoning, toolCalls, parts }) => ({ reasoning, toolCalls, live: false, parts })));
      setLiveRound(live ? { reasoning: live.reasoning, toolCalls: live.toolCalls, live: true, parts: live.parts } : undefined);
    });
  }

  createEffect(() => {
    retry();
    const selection = props.selection;
    const controller = new AbortController();
    let settleRetry: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => { controller.abort(); clearTimeout(settleRetry); });
    const signal = () => AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const failed = () => setError("Could not load the run trace.");

    async function readReply(id: string) {
      try {
        const value = await fetchRoomMessage(props.room, id, signal());
        if (controller.signal.aborted) return;
        setEnded(false);
        setReplied(true);
        setAnswer(value.text);
        // The answer block shows the final reply, so the trace drops it as a step.
        const parts: FeedPart[] | undefined = value.parts?.at(-1)?.type === "text" ? value.parts.slice(0, -1) : value.parts;
        show([{ ...value, parts }], null);
      } catch {
        if (!controller.signal.aborted) failed();
      }
    }

    if (selection.replyId !== undefined) {
      void readReply(selection.replyId);
      return;
    }

    async function readSettledRequest(tries: number) {
      try {
        const item = await fetchRoomMessage(props.room, selection.messageId, signal());
        if (controller.signal.aborted || item.role !== "user") return;
        const mention = item.mentions?.find(({ agentId }) => agentId === selection.agentId);
        if (mention?.replyId) void readReply(mention.replyId);
        else if (tries > 1 && (mention?.state === "working" || mention?.state === "received")) {
          settleRetry = setTimeout(() => void readSettledRequest(tries - 1), 300);
        }
      } catch { /* The confirmed rounds remain visible. */ }
    }

    watchRoomRun(props.room, selection.agentId, selection.runId, {
      onTrace(trace) { show(trace.items, trace.live); },
      onEnd() {
        batch(() => {
          setEnded(true);
          setLiveRound(undefined);
          setError("");
        });
        // A selected request can outlive the room feed's tail.
        void readSettledRequest(3);
      },
      onError() { if (!confirmedRounds().length && !liveRound()) failed(); },
    });
  });

  return <div class="room-run">
    <header class="panel-surface-header room-run-head">
      <Show when={props.onBack}>
        <Tooltip label="Back to room">
          <button ref={back} type="button" class="chat-toolbar-button room-panel-icon-btn" aria-label="Back to room" onClick={() => props.onBack?.()}>
            <Icon name="arrow-left" aria-hidden="true" />
          </button>
        </Tooltip>
      </Show>
      <Show when={props.agent}>{(agent) => <RoomAgentAvatar agent={agent()} size={24} />}</Show>
      <h2>{name()}</h2>
      <span class="room-run-status" classList={{ live: working() }} role="status">
        {working() ? `Working · ${formatElapsed(elapsed())}` : replied() ? "Replied" : ended() ? "Ended" : ""}
      </span>
      <Show when={canStop()}>
        <button type="button" class="room-run-stop" disabled={stopping()} onClick={() => void stop()}>
          <Icon name="square" aria-hidden="true" />Stop
        </button>
      </Show>
      <button ref={close} type="button" class="chat-toolbar-button room-panel-icon-btn" aria-label="Close run panel" onClick={props.onClose}>
        <Icon name="x" aria-hidden="true" />
      </button>
    </header>
    <div class="room-run-body">
      <Show when={request()}>{(item) =>
        <div class="room-run-ask">
          <span class="room-run-by">Asked by {item().sender} · {clock.format(item().timestamp)}</span>
          <For each={asked()}>{(part) => typeof part === "string" ? part : <span class="mention"><span>@</span>{part.name}</span>}</For>
        </div>
      }</Show>
      <Show when={stopError()}><p role="alert" class="room-error">{stopError()}</p></Show>
      <Show when={ended() && !replied()}><p class="room-ended-trace" role="status">Run ended.</p></Show>
      <Show when={error()} fallback={<RoomRunTraceView rounds={rounds()} answer={answer()} />}>
        <p role="alert" class="room-error">{error()} <button type="button" class="room-run-retry" onClick={() => { setError(""); setRetry((value) => value + 1); }}>Retry</button></p>
      </Show>
    </div>
    <Show when={!props.singleUser}><footer class="room-run-foot"><Icon name="users-round" aria-hidden="true" />Everyone in this room can see this run.</footer></Show>
  </div>;
}
