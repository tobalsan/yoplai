import { Navigate, useNavigate, useParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import type { FeedWindow } from "@yoplai/shared/types";
import { getDurableMode, useDurableMode } from "../api/durable-mode";
import { subscribeToRoomFeed } from "../api/feed";
import { fetchRoom, fetchRoomFeed, fetchRoomFiles, fetchRoomMessage, fetchRoomRecipients, markRoomRead, postRoomMessage,
  roomHref, saveRoomSharing, uploadRoomFile, type RoomAgent, type RoomRef } from "../api/rooms";
import { RoomMessageContent, type RoomRunSelection } from "../components/rooms/MentionPill";
import { UserAvatar } from "../components/UserAvatar";
import { useRequester } from "../lib/requester";
import { PageToolbar } from "../components/PageToolbar";
import { createAppViews } from "../components/chat/appViews";
import { createFeedWindow, FEED_PAGE_SIZE } from "../components/chat/feed-window";
import { createFeedDetails, FeedTranscript } from "../components/chat/FeedTranscript";
import { DashboardAccessDialog } from "../components/DashboardAccessDialog";
import { ChatSidePanel } from "../components/chat/ChatSidePanel";
import { RoomRunPanel } from "../components/rooms/RoomRunPanel";
import { copyTranscriptCode } from "../components/chat/RunTranscript";
import { RoomPanel } from "../components/rooms/RoomPanel";
import { RoomComposer } from "../components/rooms/RoomComposer";
import { Button } from "../components/ui/Button";
import { refreshRooms, removeSidebarRoom, sidebarRooms } from "../lib/rooms";
import { showToast } from "../lib/toast";
import { documentTitle } from "../lib/document-title";
import { capabilities } from "../lib/capabilities";
import { captureFeedScroll } from "../components/chat/feed-scroll";
import { decodeRouteParam, stripBase } from "../lib/path";

import chatViewStyles from "../components/chat/ChatView.css?inline";
import "./Room.css";

export function RoomRoute() {
  const params = useParams<{ roomId: string; gateway?: string }>();
  const durable = useDurableMode();
  const [mode, { refetch }] = createResource(async () => {
    try {
      await getDurableMode();
      return "ready";
    } catch { return "error"; }
  });
  const room = createMemo<RoomRef>(() => ({ id: decodeRouteParam(params.roomId), gateway: params.gateway ? decodeRouteParam(params.gateway) : undefined }));
  return <Show when={mode()} fallback={<p role="status">Loading room…</p>}>
    <Show when={mode() === "ready"} fallback={<div role="alert">Could not check Durable mode. <Button onClick={() => void refetch()}>Retry</Button></div>}>
      <Show when={durable()} fallback={<Navigate href="/" />}>
        <Show when={room()} keyed>{(ref) => <RoomView room={ref} />}</Show>
      </Show>
    </Show>
  </Show>;
}

function RoomView(props: { room: RoomRef }) {
  const room = props.room;
  const navigate = useNavigate();
  const requester = useRequester(() => room.gateway);
  const viewerId = () => requester().multiUser ? requester().user?.id : "local";
  const lifetime = new AbortController();
  const signal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
  const [detail, setDetail] = createSignal<Awaited<ReturnType<typeof fetchRoom>>>();
  const [detailError, setDetailError] = createSignal("");
  const [panel, setPanel] = createSignal<"room" | "instructions" | "files" | RoomRunSelection>();
  const [attempt, setAttempt] = createSignal(1);
  const [roomStatus, setRoomStatus] = createSignal<Pick<FeedWindow, "roomRuns" | "roomQueued">>({});
  const [sharing, setSharing] = createSignal(false);
  const [uploading, setUploading] = createSignal(false);
  const [files, { refetch: refreshFiles }] = createResource(
    () => typeof panel() === "string" || uploading(),
    () => fetchRoomFiles(room),
  );
  const selectedRun = createMemo(() => {
    const selected = panel();
    return selected && typeof selected !== "string" ? selected : undefined;
  });
  let input!: HTMLInputElement;
  let roomButton!: HTMLButtonElement;
  const showShare = () => requester().multiUser && detail()?.role === "owner";
  const openShare = () => setSharing(true);
  function closePanel() {
    setPanel(undefined);
    roomButton?.focus();
  }
  async function upload(selected: File[]) {
    setUploading(true);
    try {
      const results = await Promise.allSettled(selected.map((file) => uploadRoomFile(room, file)));
      const failed = selected.filter((_, index) => results[index]?.status === "rejected");
      if (failed.length < selected.length) void refreshFiles();
      if (failed.length) showToast("Could not upload " + failed.map((file) => file.name).join(", ") + ".", "error");
      else showToast("Files added to the room.", "success");
    } finally { setUploading(false); }
  }
  let stopFeed: (() => void) | undefined;
  let insertMention: ((agent: RoomAgent) => void) | undefined;
  let read = 0;
  let lost = false;
  let recovering = false;

  function leaveView() {
    lost = true;

    removeSidebarRoom(room);
    const current = roomHref(room);
    const first = [...document.querySelectorAll<HTMLAnchorElement>(".durable-agent-list a.session-row")]
      .find((link) => stripBase(link.getAttribute("href") ?? "") !== current);
    const next = sidebarRooms().find((item) => roomHref(item) !== current);
    const href = first?.getAttribute("href");
    navigate(href ? stripBase(href) : next ? roomHref(next) : "/", { replace: true });
    void refreshRooms();
  }

  async function loadDetail(afterLeaving = false) {
    if (lost) return false;
    const request = ++read;
    setDetailError("");
    try {
      const result = await fetchRoom(room, signal());
      if (request !== read || lifetime.signal.aborted || lost) return false;
      setDetail(result);
      if (recovering) {
        recovering = false;
        setAttempt((value) => value + 1);
      }
      return true;
    } catch (reason) {
      if (request !== read || lifetime.signal.aborted) return false;
      if (typeof reason === "object" && reason !== null && "status" in reason && reason.status === 404) {
        lost = true;
        if (!afterLeaving) showToast("You no longer have access to this room.");
        leaveView();
      } else {
        setDetailError("Could not load room.");
      }
      return false;
    }
  }

  const roomRow = createMemo(() => sidebarRooms().find((item) => item.id === room.id && item.gateway === room.gateway));
  createEffect(on(() => roomRow()?.role, (role, previous) => {
    if (!lost && (role || previous) && detail() && role !== detail()?.role) void loadDetail();
  }, { defer: true }));
  createEffect(() => {
    const name = detail()?.name;
    if (name) document.title = documentTitle({ pathname: roomHref(room), roomName: name, brandingName: capabilities.branding?.name });
  });
  onMount(() => {
    void loadDetail();
    const refresh = () => { if (!document.hidden) void loadDetail(); };
    const timer = setInterval(refresh, 15_000);
    window.addEventListener("focus", refresh);
    onCleanup(() => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    });
  });
  onCleanup(() => { lifetime.abort(); stopFeed?.(); });

  return <>
    <style>{chatViewStyles}</style>
    <PageToolbar>
      <div class="room-toolbar">
        <h1># {detail()?.name ?? "Room"}</h1>
        <Button ref={roomButton} aria-pressed={typeof panel() === "string"} onClick={() => typeof panel() === "string" ? closePanel() : setPanel("room")}>Room</Button>
        <Show when={showShare()}><Button onClick={openShare}>Share</Button></Show>
      </div>
    </PageToolbar>
    <Show when={detailError()}>
      <div class="room-error" role="alert">{detailError()} <Button onClick={() => void loadDetail()}>Retry</Button></div>
    </Show>
    <Show when={detail()} fallback={<Show when={!detailError()}><p role="status">Loading room…</p></Show>}>
      {(context) => <div class="chat-view hero-sent room-view">
        <main class="chat-main">
          <Show when={attempt()} keyed>{(_generation) => {
            let connected = false;
            const feedLifetime = new AbortController();
            onCleanup(() => feedLifetime.abort());
            let scroller: HTMLDivElement | undefined;
            let scrollFrame = 0;
            const [following, setFollowing] = createSignal(true);
            const [inForeground, setInForeground] = createSignal(!document.hidden);
            const [readRetry, setReadRetry] = createSignal(0);
            const visibility = () => {
              setInForeground(!document.hidden);
              if (!document.hidden) setReadRetry((value) => value + 1);
            };
            document.addEventListener("visibilitychange", visibility);
            window.addEventListener("focus", visibility);
            onCleanup(() => {
              cancelAnimationFrame(scrollFrame);
              document.removeEventListener("visibilitychange", visibility);
              window.removeEventListener("focus", visibility);
            });
            function preserveScroll() {
              if (!scroller || scrollFrame) return;
              const anchor = following() ? undefined : captureFeedScroll(scroller);
              scrollFrame = requestAnimationFrame(() => {
                scrollFrame = 0;
                if (following() && scroller) scroller.scrollTop = scroller.scrollHeight;
                else anchor?.();
              });
            }
            const feed = createFeedWindow((selector) =>
              fetchRoomFeed(room, selector, FEED_PAGE_SIZE, AbortSignal.any([signal(), feedLifetime.signal])), preserveScroll);
            createEffect(() => setRoomStatus(feed.roomStatus()));
            const details = createFeedDetails((id, abort) => fetchRoomMessage(room, id, abort), () => {});
            const appViews = createAppViews(() => null, () => []);
            let acknowledged = 0;
            let pending = 0;
            createEffect(() => {
              const selection = selectedRun();
              if (!selection?.runId) return;
              const request = feed.items().find((item) => item.id === selection.messageId);
              if (request?.role !== "user") return;
              const mention = request.mentions?.find(({ agentId }) => agentId === selection.agentId);
              if (mention?.state === "replied" && mention.replyId) {
                setPanel({ name: selection.name, agentId: selection.agentId, messageId: selection.messageId, replyId: mention.replyId });
              }
            });
            onMount(() => {
              void feed.openTail();
              const stop = subscribeToRoomFeed(room, FEED_PAGE_SIZE, (frame) => {
                connected = frame.type !== "feed_end";
                feed.onFrame(frame);
                if (frame.type === "feed_end" && frame.reason === "forbidden") {
                  recovering = true;
                  void loadDetail();
                }
              }, () => {
                connected = false;
                feed.disconnected();
              }, () => { void loadDetail(); });
              stopFeed = stop;
              onCleanup(() => {
                feed.dispose();
                stop();
                if (stopFeed === stop) stopFeed = undefined;
              });
            });
            createEffect(() => {
              readRetry();
              if (feed.status() !== "ready" || feed.hasAfter() || !following() || !inForeground()) return;
              const seq = Number(feed.items().at(-1)?.id.match(/^r_(\d+)$/)?.[1]);
              if (!seq || seq <= Math.max(acknowledged, pending)) return;
              pending = seq;
              void markRoomRead(room, seq).then(() => {
                acknowledged = Math.max(acknowledged, seq);
                void refreshRooms();
              }, () => {}).finally(() => { if (pending === seq) pending = 0; });
            });
            return <>
              <div class="chat-body room-body">
                <div class="messages room-messages" ref={scroller} aria-label="Room feed" onClick={(event) => void copyTranscriptCode(event)}
                  onScroll={(event) => {
                    if (scrollFrame) return;
                    const el = event.currentTarget;
                    setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 60 && !feed.hasAfter());
                  }}>
                  <Show when={feed.hasBefore()}><Button onClick={() => { setFollowing(false); void feed.loadBefore(); }}>Load earlier messages</Button></Show>
                  <FeedTranscript agentId="" feed={feed} details={details} sending={false}
                    mode="simple" appViews={appViews} onUserMessage={async () => {}} showAssistantSender
                    userAvatar={(item) => <UserAvatar name={item.sender} class="room-person-avatar"
                      image={context().people.find((person) => person.id === item.senderId)?.image} />}
                    userContent={(item) => <RoomMessageContent room={room} item={item()} agents={context().agents}
                      status={feed.roomStatus()} viewerId={viewerId()} owner={context().role === "owner"} onOpenRun={setPanel} />} />
                  <Show when={feed.status() === "error"}>
                    <Button onClick={() => setAttempt((value) => value + 1)}>Retry</Button>
                  </Show>
                  <Show when={feed.hasAfter()}><Button onClick={() => void feed.loadAfter()}>Load later messages</Button></Show>
                  <Show when={!following() && (feed.hasAfter() || feed.newCount())}>
                    <Button onClick={() => { setFollowing(true); void feed.jumpToLatest(); }}>Jump to latest</Button>
                  </Show>
                  <Show when={feed.status() === "ready" && !feed.items().length}>
                    <div class="room-empty">
                      <h2># {context().name}</h2>
                      <div class="room-empty-actions">
                        <For each={context().agents}>{(agent) =>
                          <Button onClick={() => insertMention?.(agent)}>@{agent.id}</Button>
                        }</For>
                      </div>
                      <div class="room-empty-actions">
                        <Show when={context().role !== "read"}>
                          <Button variant="ghost" onClick={() => setPanel("instructions")}>Write instructions</Button>
                        </Show>
                        <Show when={showShare()}><Button variant="ghost" onClick={openShare}>Share</Button></Show>
                        <Button variant="ghost" onClick={() => { setPanel("files"); input.click(); }}>Add files</Button>
                      </div>
                    </div>
                  </Show>
                </div>
              </div>
              <RoomComposer agents={context().agents} roomName={context().name} uploading={uploading()} registerInsert={(insert) => { insertMention = insert; }}
                onAttach={() => input.click()} onAddAgent={context().role === "owner" ? () => setPanel("room") : undefined}
                onSend={async (message, id) => {
                  await postRoomMessage(room, id, message);
                  if (!connected && !feedLifetime.signal.aborted && !feed.lost()) {
                    feed.disconnected();
                    void feed.openTail();
                  }
                }} />
            </>;
          }}</Show>
        </main>
        <input ref={input} hidden type="file" multiple aria-label="Room files" disabled={uploading()} onChange={(event) => {
          const selected = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (selected.length) void upload(selected);
        }} />
        <Show when={typeof panel() === "string"}>
          <button type="button" class="room-sheet-backdrop" aria-hidden="true" tabIndex={-1} onClick={closePanel} />
          <ChatSidePanel label="Room" durableShell>
            <RoomPanel room={room} detail={context()} viewerId={viewerId()} multiUser={requester().multiUser} status={roomStatus()}
              initialSection={panel() === "instructions" ? "instructions" : panel() === "files" ? "files" : undefined}
              files={files.error ? undefined : files.latest} filesLoading={files.loading} filesError={!!files.error}
              onRefresh={loadDetail} onRefreshFiles={() => void refreshFiles()} onUpload={() => input.click()} onShare={openShare}
              onClose={closePanel} onExit={leaveView} />
          </ChatSidePanel>
        </Show>
        <Show when={selectedRun()} keyed>{(selection) =>
          <RoomRunPanel room={room} selection={selection} onClose={closePanel} />
        }</Show>
        <Show when={showShare() && sharing()}>
          <DashboardAccessDialog dashboard={{ id: room.id, title: context().name, shares: context().shares }} gateway={room.gateway}
            modeLabels={{ read: "Can chat", write: "Can edit" }}
            note="Everyone with access can read the room, mention its agents, and add files. Editors can also change instructions and notes."
            loadRecipients={() => fetchRoomRecipients(room.gateway)} saveShares={(_, shares) => saveRoomSharing(room, shares)}
            reload={async () => (await fetchRoom(room, signal())).shares}
            onSaved={async () => { await loadDetail(); }} onClose={() => setSharing(false)} />
        </Show>
      </div>}
    </Show>
  </>;
}
