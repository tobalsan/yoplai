import { batch, createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { FeedDetail, FeedItem, FeedWindow, RoomRunTrace } from "@yoplai/shared/types";
import { fetchRoomMessage, type RoomRef } from "../../api/rooms";
import { ChatSidePanel } from "../chat/ChatSidePanel";
import { createFeedWindow } from "../chat/feed-window";
import { RunTranscript } from "../chat/RunTranscript";
import { Button } from "../ui/Button";
import { watchRoomRun, type RoomRunSelection } from "./MentionPill";

export function RoomRunPanel(props: { room: RoomRef; selection: RoomRunSelection; onClose: () => void }) {
  const [detail, setDetail] = createSignal(new Map<string, FeedDetail>());
  const [error, setError] = createSignal("");
  const [retry, setRetry] = createSignal(0);
  const [ended, setEnded] = createSignal(false);
  // A run has its own transcript. Intermediate rounds are already materialized by the run endpoint.
  const feed = createFeedWindow(async () => ({ items: [], hasBefore: false, hasAfter: false, live: null }));
  const details = {
    get: (item: FeedItem) => detail().get(item.id),
    load() {},
  };
  let frame = 0;
  function show(items: (FeedDetail & Extract<FeedItem, { role: "assistant" }>)[], live: FeedWindow["live"]) {
    const stripViews = (calls: FeedDetail["toolCalls"]) => calls.map((call) => ({
      ...call, view: undefined, result: call.result && { ...call.result, view: undefined },
    }));
    batch(() => {
      setError("");
      setDetail(new Map(items.map((item) => [item.id, { ...item, toolCalls: stripViews(item.toolCalls) }])));
      // FeedTranscript associates live activity with the last assistant row. Give the
      // current round a separate row so completed rounds retain their own reasoning and tools.
      const rows = live ? [...items, {
        id: "room-live", role: "assistant" as const, timestamp: Date.now(), text: "", toolCallCount: 0,
      }] : items;
      feed.onFrame({ type: "feed_snapshot", roomId: props.room.id, seq: ++frame,
        items: rows, hasBefore: false, live: live && { ...live, toolCalls: stripViews(live.toolCalls) } });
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
        show([{ ...value, role: "assistant", toolCallCount: value.toolCalls.length }], null);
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
      } catch { /* The saved partial trace remains visible. */ }
    }

    let last: RoomRunTrace | undefined;
    watchRoomRun(props.room, selection.agentId, selection.runId, {
      onTrace(trace) {
        last = trace;
        show(trace.items, trace.live);
      },
      onEnd() {
        setEnded(true);
        const rounds = last?.items ?? [];
        const partial = last?.live;
        if (partial && (partial.text || partial.reasoning.length || partial.toolCalls.length)) {
          show([...rounds, { ...partial, role: "assistant", id: "room-live",
            timestamp: Date.now(), toolCallCount: partial.toolCalls.length }], null);
        } else show(rounds, null);
        // A selected request can outlive the room feed's tail.
        void readSettledRequest(3);
      },
      onError() { if (feed.status() === "loading") failed(); },
    });
  });
  onCleanup(feed.dispose);

  return <>
    <button type="button" class="room-sheet-backdrop" aria-hidden="true" tabIndex={-1} onClick={props.onClose} />
    <ChatSidePanel label="Run" durableShell>
      <header class="room-panel-header">
        <h2>{props.selection.name} · Run</h2>
        <Button variant="ghost" aria-label="Close run panel" onClick={props.onClose}>
          <i class="fa-solid fa-xmark" aria-hidden="true" />
        </Button>
      </header>
      <Show when={ended()}><p class="room-ended-trace" role="status">Run ended.</p></Show>
      <Show when={error()} fallback={<RunTranscript agentId={props.selection.agentId} feed={feed} details={details} />}>
        <p role="alert" class="room-error">{error()} <Button onClick={() => { setError(""); setRetry((value) => value + 1); }}>Retry</Button></p>
      </Show>
    </ChatSidePanel>
  </>;
}
