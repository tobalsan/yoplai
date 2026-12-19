import { useIsPhone } from "../lib/viewport";
import { Icon, type IconName } from "../components/ui/Icon";
import { Navigate, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, createUniqueId, For, on, onCleanup, onMount, Show, untrack } from "solid-js";
import type { FeedItem, FeedWindow } from "@mage/shared/types";
import { getDurableMode, useDurableMode } from "../api/durable-mode";
import { subscribeToRoomFeed } from "../api/feed";
import { archiveRoom, fetchRoom, fetchRoomFeed, fetchRoomFiles, fetchRoomMessage, fetchRoomRecipients, markRoomRead, postRoomMessage,
  roomAgentMention, roomFileHref, roomHref, saveRoomSharing, uploadRoomFile, type RoomRef, type RoomScope, type RoomThread } from "../api/rooms";
import { RoomMessageContent, type RoomRunSelection } from "../components/rooms/MentionPill";
import { RoomAgentAvatar, RoomFaces, RoomPersonAvatar } from "../components/rooms/RoomAgentAvatar";
import { isSingleUser, useRequester } from "../lib/requester";
import { PageToolbar } from "../components/PageToolbar";
import { createAppViews } from "../components/chat/appViews";
import { createFeedWindow, FEED_PAGE_SIZE } from "../components/chat/feed-window";
import { UserImageThumbnails } from "../components/chat/UserImageThumbnails";
import { createFeedDetails, FeedTranscript } from "../components/chat/FeedTranscript";
import { DashboardAccessDialog } from "../components/DashboardAccessDialog";
import { ChatSidePanel } from "../components/chat/ChatSidePanel";
import { RoomRunPanel } from "../components/rooms/RoomRunPanel";
import { RoomThreadFork, RoomThreadLink } from "../components/rooms/RoomThreadParts";
import { roomThreadApi } from "../components/rooms/room-threads";
import { createDurableThreads, DurableThreadTabs } from "../components/chat/DurableThreadTabs";
import { impersonationStatus } from "../components/ImpersonationBanner";
import { namesSentence } from "../lib/names-sentence";
import { copyTranscriptCode } from "../components/chat/RunTranscript";
import { RoomDocsPanel, RoomPanel } from "../components/rooms/RoomPanel";
import { replyRoomFileIds, RoomFileCard } from "../components/rooms/RoomFileCard";
import { createRoomDraft, RoomComposer } from "../components/rooms/RoomComposer";
import { createChatAttachmentRuntime, type PendingFile } from "../lib/chat-runtime";
import { createFileDrop } from "../components/chat/file-drop";
import { Tooltip } from "../components/ui/Tooltip";
import { Button } from "../components/ui/Button";
import { refreshRooms, removeSidebarRoom, sidebarRooms } from "../lib/rooms";
import { createRoomDirectory, type RoomAgentProfile } from "../lib/room-agents";
import { showToast } from "../lib/toast";
import { documentTitle } from "../lib/document-title";
import { capabilities } from "../lib/capabilities";
import { detailLevel } from "../lib/detail-level";
import { captureFeedScroll, centerFeedMessage, clearFeedCentering } from "../components/chat/feed-scroll";
import { createScrollReveal } from "../lib/scroll-reveal";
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
    <Show when={mode() === "ready"} fallback={<div role="alert">Could not check Natural conversations. <Button onClick={() => void refetch()}>Retry</Button></div>}>
      <Show when={durable()} fallback={<Navigate href="/" />}>
        <Show when={room()} keyed>{(ref) => <RoomView room={ref} />}</Show>
      </Show>
    </Show>
  </Show>;
}

function RoomNextStep(props: { icon: IconName; title: string; description: string; onClick: () => void }) {
  const descriptionId = createUniqueId();
  return <button type="button" class="room-empty-action" aria-label={props.title} aria-describedby={descriptionId} onClick={props.onClick}>
    <span class="room-empty-action-icon"><Icon name={props.icon} aria-hidden="true" /></span>
    <span><strong>{props.title}</strong><span id={descriptionId} class="room-empty-action-description">{props.description}</span></span>
    <Icon name="chevron-right" aria-hidden="true" />
  </button>;
}

type RoomPanelState =
  | { kind: "room"; section?: "files" }
  | { kind: "docs"; edit?: "instructions" }
  | { kind: "run"; selection: RoomRunSelection; back?: "room" };

function RoomView(props: { room: RoomRef }) {
  const room = props.room;
  const navigate = useNavigate();
  const isPhone = useIsPhone();
  const requester = useRequester(() => room.gateway);
  const viewerId = () => requester().multiUser ? requester().user?.id : "local";
  const lifetime = new AbortController();
  const signal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
  const [detail, setDetail] = createSignal<Awaited<ReturnType<typeof fetchRoom>>>();
  const [detailError, setDetailError] = createSignal("");
  const directory = createRoomDirectory(() => room.gateway);
  const profiles = createMemo(() => detail()?.agents.map(directory.profile) ?? []);
  const [panel, setPanel] = createSignal<RoomPanelState>();
  const [filesRequest, setFilesRequest] = createSignal(0);
  const [attempt, setAttempt] = createSignal(1);
  const [searchParams] = useSearchParams();
  const threadParam = createMemo(() => typeof searchParams.thread === "string" && searchParams.thread ? searchParams.thread : undefined);
  function switchThread(id?: string) {
    if (id === threadParam()) return;
    const query = new URLSearchParams(location.search);
    if (id) query.set("thread", id);
    else query.delete("thread");
    navigate(location.pathname + (query.size ? `?${query}` : ""), { scroll: false });
  }
  const threads = createDurableThreads(() => roomHref(room), threadParam, switchThread, undefined, roomThreadApi(room, () => !detail()?.archived));
  let roomAnchor: string | undefined;
  const roomThreads = () => threads.items() as RoomThread[];
  const activeThread = () => roomThreads().find((thread) => thread.id === threadParam());
  /** Which feed the view shows: the room, a thread, or the draft of a thread not started yet. */
  const pane = createMemo(() => threads.draftActive() ? "draft" : threadParam() ?? "room");
  // A thread link waits for the list: an unknown or closed thread sends the view back to the room instead of loading a feed.
  const paneKey = () => {
    const id = threadParam();
    if (id && (!threads.settled() || (threads.known() && !threads.items().some((thread) => thread.id === id && !thread.closed)))) return undefined;
    return attempt() + "|" + pane();
  };
  // The thread opened from each message, to show its link there and to offer no second thread.
  const threadAt = createMemo(() => new Map(roomThreads().flatMap((thread) => thread.fork ? [[thread.fork.messageId, thread] as const] : [])));
  // Each pane keeps its own text and attachments when the user changes tabs.
  function newDraft() {
    return { text: createRoomDraft(), files: createChatAttachmentRuntime(), startedThread: undefined as { id: string } | undefined };
  }
  const unsent = new Map<string, ReturnType<typeof newDraft>>();
  const uploaded = new WeakMap<PendingFile, string>();
  const [chatColumn, setChatColumn] = createSignal<HTMLElement>();
  onCleanup(() => { for (const draft of unsent.values()) draft.files.clearFiles(); });
  createEffect(() => {
    if (threads.hasDraft()) return;
    unsent.get("draft")?.files.clearFiles();
    unsent.delete("draft");
  });
  // A tab the member closed here is no news. A thread that closes under the view (idle sweep, another member) is.
  const closedHere = new Set<string>();
  const barThreads = { ...threads, async close(thread: Parameters<typeof threads.close>[0]) {
    closedHere.add(thread.id);
    return threads.close(thread);
  } };
  createEffect(() => {
    for (const thread of threads.items()) if (!thread.closed) closedHere.delete(thread.id);
    const id = threadParam();
    if (!id || !threads.known()) return;
    const thread = threads.items().find((item) => item.id === id);
    if (thread && !thread.closed) return;
    if (thread && !closedHere.has(id)) showToast("That thread was closed. Find it under Threads.");
    switchThread();
  });
  const archivedNotice = (context: NonNullable<ReturnType<typeof detail>>) =>
    <div class="room-archived" role="status">
      <span><Icon name="archive" aria-hidden="true" /> This room is archived.</span>
      <Show when={context.role === "owner"}>
        <Button onClick={() => void restore()} disabled={restoring()}>Restore</Button>
      </Show>
    </div>;
  const [roomStatus, setRoomStatus] = createSignal<Pick<FeedWindow, "roomRuns" | "roomQueued">>({});
  const [sharing, setSharing] = createSignal(false);
  const [uploading, setUploading] = createSignal(false);
  const [feedNeedsFiles, setFeedNeedsFiles] = createSignal(false);
  const [files, { refetch: refreshFiles }] = createResource(
    () => panel()?.kind === "room" || uploading() || feedNeedsFiles(),
    () => fetchRoomFiles(room),
  );
  const filesById = createMemo(() => new Map((files.error ? [] : files.latest?.items ?? []).map((file) => [file.id, file])));
  const refreshedFileIds = new Set<string>();
  const openFiles = () => {
    setFilesRequest((request) => request + 1);
    setPanel({ kind: "room", section: "files" });
  };
  const selectedRun = createMemo(() => {
    const selected = panel();
    return selected?.kind === "run" ? selected.selection : undefined;
  });
  const openRoom = () => setPanel({ kind: "room" });
  const openRun = (selection: RoomRunSelection) => setPanel({ kind: "run", selection });
  const roomState = () => { const current = panel(); return current?.kind === "room" ? current : undefined; };
  const docsState = () => { const current = panel(); return current?.kind === "docs" ? current : undefined; };
  const canGoBack = () => { const current = panel(); return current?.kind === "run" && current.back === "room"; };
  let input!: HTMLInputElement;
  let roomButton!: HTMLButtonElement;
  let instructionsButton!: HTMLButtonElement;
  const showShare = () => requester().multiUser && detail()?.role === "owner";
  const shareDescription = () => {
    const mode = detail()?.shares.find((share) => share.kind === "all")?.mode;
    return mode ? `Everyone on the platform can ${mode === "write" ? "edit" : "chat"}`
      : "Only people added by you can open this room";
  };
  const people = () => {
    const current = detail();
    if (!current) return [];
    return [current.people.find((person) => person.id === current.ownerUserId) ?? current.owner,
      ...current.people.filter((person) => person.id !== current.ownerUserId)];
  };
  const facePeople = () => requester().multiUser ? people().slice(0, 5) : [];
  const faceAgents = () => profiles().slice(0, 5 - facePeople().length);
  const facesLabel = () => requester().multiUser ? "People, agents and files" : "Agents and files";
  const instructionsPressed = () => panel()?.kind === "docs";
  const facesPressed = () => panel()?.kind === "room";
  // A draft stays available when switching panels. Closing the host ends that editing session.
  const docsVisited = createMemo((visited: boolean) => !!panel() && (visited || instructionsPressed()), false);
  function backToRoom() {
    openRoom();
    if (!isPhone()) roomButton.focus();
  }
  const openShare = () => setSharing(true);
  const [restoring, setRestoring] = createSignal(false);
  async function restore() {
    setRestoring(true);
    try {
      await archiveRoom(room, false);
      await loadDetail();
      void refreshRooms();
    } catch {
      showToast("Room could not be restored.", "error");
    } finally {
      setRestoring(false);
    }
  }
  // A run panel belongs to the feed it was opened from.
  createEffect(on(pane, () => setPanel((current) => current?.kind === "run" ? undefined : current), { defer: true }));
  function closePanel() {
    const trigger = instructionsPressed() ? instructionsButton : roomButton;
    setPanel(undefined);
    trigger?.focus();
  }
  function dismissPanel(event: KeyboardEvent) {
    if (!panel() || event.key !== "Escape" || event.defaultPrevented || event.isComposing || sharing()) return;
    if (event.target instanceof Element && event.target.closest('[aria-modal="true"]')) return;
    event.preventDefault();
    event.stopPropagation();
    closePanel();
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
  async function sendWithFiles(scope: () => RoomScope | Promise<RoomScope>, id: string, message: string, selected: PendingFile[]) {
    const results = await Promise.allSettled(selected.map(async (item) => {
      const fileId = uploaded.get(item) ?? (await uploadRoomFile(room, item.file)).id;
      uploaded.set(item, fileId);
      return { fileId };
    }));
    const failed = selected.filter((_, index) => results[index]?.status === "rejected");
    if (failed.length) {
      if (failed.length < selected.length) void refreshFiles();
      const error = "Could not upload " + failed.map(({ name }) => name).join(", ") + ".";
      showToast(error, "error");
      throw new Error(error);
    }
    const attachments = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    const target = await scope();
    await postRoomMessage(target, id, message, attachments.length ? attachments : undefined);
    if (attachments.length) void refreshFiles();
    return target;
  }

  let stopFeed: (() => void) | undefined;
  let insertMention: ((agent: RoomAgentProfile) => void) | undefined;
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
    const refresh = () => {
      if (document.hidden) return;
      void loadDetail();
      threads.refresh(true);
    };
    const timer = setInterval(refresh, 15_000);
    window.addEventListener("focus", refresh);
    window.addEventListener("keydown", dismissPanel);
    onCleanup(() => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("keydown", dismissPanel);
    });
  });
  onCleanup(() => { lifetime.abort(); stopFeed?.(); });

  return <>
    <style>{chatViewStyles}</style>
    <PageToolbar>
      <div class="room-toolbar">
        <Show when={isPhone() && activeThread()}>
          <Tooltip label="Back to room" placement="bottom">
            <Button variant="ghost" class="chat-toolbar-button" aria-label="Back to room" onClick={() => threads.select()}>
              <Icon name="arrow-left" aria-hidden="true" />
            </Button>
          </Tooltip>
        </Show>
        <h1 classList={{ "room-toolbar-heading-in-thread": !!activeThread() }}>
          <span class="room-toolbar-hash" aria-hidden="true">#</span>
          <span class="room-toolbar-name">{detail()?.name ?? "Room"}</span>
          <Show when={room.gateway}>{(gateway) => <span class="room-toolbar-gateway">{"@" + gateway()}</span>}</Show>
          <Show when={activeThread()}>{(thread) => <>
            <span class="room-toolbar-chevron"><Icon name="chevron-right" size={14} aria-hidden="true" /></span>
            <span class="room-toolbar-thread">{thread().title}</span>
          </>}</Show>
        </h1>
        <div class="chat-toolbar-tools room-toolbar-tools">
          <Tooltip label={facesLabel()} placement="bottom">
            <button ref={roomButton} type="button" class="room-faces-button"
              aria-label={requester().multiUser ? "Room: people, agents and files" : "Room: agents and files"}
              aria-pressed={facesPressed()} onClick={() => facesPressed() ? closePanel() : openRoom()}>
              <Show when={facePeople().length || faceAgents().length}
                fallback={<Icon name="users-round" aria-hidden="true" />}>
                <RoomFaces>
                  <For each={facePeople()}>{(person) => <RoomPersonAvatar name={person.name} image={person.image} size={22} />}</For>
                  <For each={faceAgents()}>{(agent) => <RoomAgentAvatar agent={agent} size={22} />}</For>
                </RoomFaces>
              </Show>
            </button>
          </Tooltip>
          <Tooltip label="Instructions and notes" placement="bottom">
            <button ref={instructionsButton} type="button" class="chat-toolbar-button"
              aria-label="Instructions and notes" aria-pressed={instructionsPressed()}
              onClick={() => instructionsPressed() ? closePanel() : setPanel({ kind: "docs" })}>
              <Icon name="scroll-text" aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
        <Show when={showShare()}>
          <Button size="sm" icon="user-plus" classList={{ "room-toolbar-share": true }} onClick={openShare}>Share</Button>
        </Show>
      </div>
    </PageToolbar>
    <Show when={detailError()}>
      <div class="room-error" role="alert">{detailError()} <Button onClick={() => void loadDetail()}>Retry</Button></div>
    </Show>
    <Show when={detail()} fallback={<Show when={!detailError()}><p role="status">Loading room…</p></Show>}>
      {(context) => <div class="chat-view hero-sent room-view">
        <main class="chat-main" ref={setChatColumn}>
          <DurableThreadTabs threads={barThreads} />
          <div class="room-conversation">
          <Show when={paneKey()} keyed
            fallback={<p role="status" class="room-thread-loading">Loading thread…</p>}>{(_generation) => {
            const threadId = untrack(() => { const current = pane(); return current === "room" || current === "draft" ? undefined : current; });
            const paneName = untrack(pane);
            const scope: RoomScope = { ...room, threadId };
            const draft = unsent.get(paneName) ?? newDraft();
            unsent.set(paneName, draft);
            const drop = createFileDrop({
              root: chatColumn,
              canAttach: () => !context().archived && (profiles().length > 0 || context().hasAgents === true) &&
                !impersonationStatus()?.active && !draft.files.uploadingFiles(),
              refusal: () => draft.files.uploadingFiles() ? "Wait for the current upload to finish before attaching files." : "",
              onFiles: draft.files.attachFiles,
              onRefusal: draft.files.setUploadError,
            });
            if (paneName === "draft") {
              // An empty draft has no agents at work.
              setRoomStatus({});
              return <>
              <div class="chat-body room-body"><div class="messages room-messages" aria-label="New thread" /></div>
              <Show when={!context().archived} fallback={archivedNotice(context())}>
              <RoomComposer agents={profiles()} hasAgents={context().hasAgents} roomName={context().name} files={draft.files} draft={draft.text} drop={drop}
                placeholder={"Start a thread in " + context().name}
                registerInsert={(insert) => { insertMention = insert; }}
                onSend={async (message, id, selected) => {
                  const target = await sendWithFiles(async () => {
                    if (lifetime.signal.aborted || unsent.get(paneName) !== draft) throw new Error("The draft was closed.");
                    let failure = "";
                    draft.startedThread ??= await threads.createFromDraft((error) => { failure = error; });
                    if (!draft.startedThread) throw new Error(failure || "Could not start the thread.");
                    return { ...room, threadId: draft.startedThread.id };
                  }, id, message, selected);
                  if (unsent.get(paneName) === draft) {
                    if (threads.draftActive()) threads.select(target.threadId);
                    threads.closeDraft();
                  }
                  threads.refresh(true);
                }} />
              </Show>
              </>;
            }
            let connected = false;
            const feedLifetime = new AbortController();
            onCleanup(() => feedLifetime.abort());
            let scroller: HTMLDivElement | undefined;
            let scrollFrame = 0;
            let flashTimer: ReturnType<typeof setTimeout> | undefined;
            const sourceId = paneName === "room" ? roomAnchor : undefined;
            if (paneName === "room") roomAnchor = undefined;
            let openingSource = !!sourceId;
            const [centeredAt, setCenteredAt] = createSignal<number>();
            const [following, setFollowing] = createSignal(!sourceId);
            const [flashing, setFlashing] = createSignal<string>();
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
              clearTimeout(flashTimer);
              document.removeEventListener("visibilitychange", visibility);
              window.removeEventListener("focus", visibility);
            });
            function preserveScroll() {
              if (!scroller || scrollFrame) return;
              const anchor = following() ? undefined : captureFeedScroll(scroller);
              scrollFrame = requestAnimationFrame(() => {
                scrollFrame = 0;
                if (following() && scroller) scroller.scrollTop = scroller.scrollHeight;
                else {
                  anchor?.();
                  if (centeredAt() !== undefined) setCenteredAt(scroller?.scrollTop);
                }
              });
            }
            const feed = createFeedWindow((selector) =>
              fetchRoomFeed(scope, selector, FEED_PAGE_SIZE, AbortSignal.any([signal(), feedLifetime.signal])), preserveScroll);
            createEffect(on(feed.flash, (anchor) => {
              if (!anchor) return;
              cancelAnimationFrame(scrollFrame);
              scrollFrame = 0;
              const frame = requestAnimationFrame(() => {
                openingSource = false;
                if (!scroller || !centerFeedMessage(scroller, anchor.id)) return;
                setCenteredAt(scroller.scrollTop);
                setFlashing(anchor.id);
                flashTimer = setTimeout(() => setFlashing(undefined), 1200);
              });
              onCleanup(() => cancelAnimationFrame(frame));
            }));
            createEffect(on(feed.status, (status) => {
              if (status === "error") openingSource = false;
              if (status !== "not-found") return;
              openingSource = false;
              setFollowing(true);
              preserveScroll();
            }));
            createEffect(() => setRoomStatus(feed.roomStatus()));
            // A run starting or ending in this feed changes which threads are working.
            createEffect(on(() => JSON.stringify([feed.roomStatus().roomRuns, feed.roomStatus().roomQueued]), () => threads.refresh(true), { defer: true }));
            const details = createFeedDetails((id, abort) => fetchRoomMessage(scope, id, abort), () => {});
            createEffect(() => setFeedNeedsFiles(feed.items().some((item) =>
              item.role === "user" ? !!item.attachments?.length : item.role === "assistant" && !!item.toolCallCount)));
            onCleanup(() => setFeedNeedsFiles(false));
            const fileIdsByReply = createMemo(() => new Map(feed.items().flatMap((item) => {
              const ids = replyRoomFileIds(details.get(item, "settled"));
              return ids.length ? [[item.id, ids] as const] : [];
            })));
            createEffect(() => {
              if (!feedNeedsFiles() || files.loading || !files.error && !files.latest) return;
              const ids = new Set([
                ...feed.items().flatMap((item) => item.role === "user" ? (item.attachments ?? []).map((file) => file.fileId) : []),
                ...[...fileIdsByReply().values()].flat(),
              ]);
              const unknown = [...ids].filter((id): id is string => !!id && !filesById().has(id) && !refreshedFileIds.has(id));
              if (!unknown.length) return;
              for (const id of unknown) refreshedFileIds.add(id);
              void refreshFiles();
            });
            const appViews = createAppViews(() => null, () => []);
            // Agent answers carry only a display name. Their requests name the agent by ID.
            const repliers = createMemo(() => new Map(feed.items().flatMap((item) => item.role === "user"
              ? (item.mentions ?? []).flatMap(({ agentId, replyId }) => replyId ? [[replyId, agentId] as const] : []) : [])));
            // The request each reply answers, so a reply can open its own run like the pill does.
            const requests = createMemo(() => new Map(feed.items().flatMap((item) => item.role === "user"
              ? (item.mentions ?? []).flatMap(({ agentId, replyId }) => replyId
                ? [[replyId, { agentId, messageId: item.id }] as const] : []) : [])));
            const answerAgent = (item: Extract<FeedItem, { role: "assistant" }>) => {
              const agentId = repliers().get(item.id);
              return profiles().find((agent) => agent.id === agentId) ?? profiles().find((agent) => agent.name === item.sender)
                ?? directory.profile({ id: agentId ?? item.sender ?? "", name: item.sender ?? "" });
            };
            const replyAgent = (item: Extract<FeedItem, { role: "assistant" }>) => {
              const agentId = repliers().get(item.id);
              if (agentId !== undefined) return profiles().find((agent) => agent.id === agentId);
              const matches = profiles().filter((agent) => agent.name === item.sender);
              return matches.length === 1 ? matches[0] : undefined;
            };
            let replyToAgent: ((agent: RoomAgentProfile) => void) | undefined;
            let acknowledged = 0;
            let pending = 0;
            createEffect(() => {
              const selection = selectedRun();
              if (!selection?.runId) return;
              const request = feed.items().find((item) => item.id === selection.messageId);
              if (request?.role !== "user") return;
              const mention = request.mentions?.find(({ agentId }) => agentId === selection.agentId);
              const replyId = mention?.state === "replied" ? mention.replyId : undefined;
              if (replyId) {
                setPanel((current) => current?.kind === "run" ? {
                  ...current, selection: { name: selection.name, agentId: selection.agentId, messageId: selection.messageId, replyId },
                } : current);
              }
            });
            onMount(() => {
              if (sourceId) void feed.openAround(sourceId);
              else void feed.openTail();
              const stop = subscribeToRoomFeed(scope, FEED_PAGE_SIZE, (frame) => {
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
              // Threads have no read marks: the room's unread stays about the room log.
              if (threadId || feed.status() !== "ready" || feed.hasAfter() || !following() || !inForeground()) return;
              const seq = Number(feed.items().at(-1)?.id.match(/^r_(\d+)$/)?.[1]);
              if (!seq || seq <= Math.max(acknowledged, pending)) return;
              pending = seq;
              void markRoomRead(room, seq).then(() => {
                acknowledged = Math.max(acknowledged, seq);
                void refreshRooms();
              }, () => {}).finally(() => { if (pending === seq) pending = 0; });
            });
            // Reply in thread: on a message of the room log that has no thread yet. Not in a thread, not on digest rows.
            const canReply = (id: string) => {
              const item = feed.items().find((row) => row.id === id);
              return !!item && /^r_\d+$/.test(id) && !(item.role === "user" && item.sender === "Thread digest") && !threadAt().has(id);
            };
            const sourceLink = (id: string) => {
              const linked = threadAt().get(id);
              return linked && linked.replyCount ? <RoomThreadLink thread={linked} agents={profiles()} people={context().people}
                onOpen={() => void threads.open(linked.id)} /> : undefined;
            };
            const reveal = createScrollReveal();
            return <>
              <div class="chat-body room-body">
                <div class="messages room-messages" classList={{ scrolling: reveal.scrolling() }} ref={scroller} aria-label={threadId ? "Thread feed" : "Room feed"} onClick={(event) => void copyTranscriptCode(event)}
                  onScroll={(event) => {
                    reveal.onScroll();
                    if (scrollFrame || openingSource) return;
                    const el = event.currentTarget;
                    if (el.scrollTop === centeredAt()) return;
                    setCenteredAt(undefined);
                    setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 60 && !feed.hasAfter());
                  }}>
                  <Show when={threadId ? activeThread()?.fork : undefined}>{(fork) =>
                    <RoomThreadFork fork={fork()} agents={profiles()} people={context().people} onShowInRoom={() => {
                      roomAnchor = fork().messageId;
                      threads.select();
                    }} />}</Show>
                  <Show when={feed.hasBefore()}><Button onClick={() => { setFollowing(false); void feed.loadBefore(); }}>Load earlier messages</Button></Show>
                  <FeedTranscript agentId="" feed={feed} details={details} sending={false}
                    mode={detailLevel()} appViews={appViews} flashing={flashing()} onUserMessage={async () => {}} showAssistantSender showUserActions
                    precedingTimestamp={threadId ? activeThread()?.fork?.timestamp : undefined}
                    onStartThread={threadId || context().archived || impersonationStatus()?.active ? undefined : (id) => void threads.start(id)}
                    threadLabel="Reply in thread" canStartThread={canReply}
                    threadActionBusy={threads.busy()} threadLink={threadId ? undefined : sourceLink}
                    userAvatar={(item) => <RoomPersonAvatar name={item.sender} local={item.senderId === "local"} size={32} class="room-feed-avatar"
                      image={context().people.find((person) => person.id === item.senderId)?.image} />}
                    isViewer={(item) => !!item.senderId && item.senderId === viewerId()}
                    assistantAvatar={(item) => <RoomAgentAvatar agent={answerAgent(item)} size={32} class="room-feed-avatar" />}
                    assistantReplyAction={(item) => <Show when={!context().archived && replyAgent(item)}>{(agent) => {
                      const label = () => `Reply to ${agent().name}`;
                      return <button type="button" class="copy-button icon-tip" aria-label={label()} data-tip={label()}
                        onClick={() => replyToAgent?.(agent())}>
                        <Icon name="reply" aria-hidden="true" />
                      </button>;
                    }}</Show>}
                    assistantActions={(item) => <Show when={requests().get(item.id)}>{(request) =>
                      <button type="button" class="copy-button icon-tip" data-tip="View run" aria-label="View run"
                        onClick={() => openRun({ agentId: request().agentId, messageId: request().messageId, replyId: item.id,
                          name: profiles().find((agent) => agent.id === request().agentId)?.name ?? request().agentId })}>
                        <Icon name="list" aria-hidden="true" />
                      </button>}</Show>}
                    showAttachmentCards resolveUserAttachmentUrl={(file) => roomFileHref(room, file.fileId!)}
                    roomReplyFiles={(reply) => <For each={fileIdsByReply().get(reply.id)}>{(id) =>
                      <Show when={filesById().get(id)}>{(file) => <RoomFileCard file={file()} onOpen={openFiles} />}</Show>
                    }</For>}
                    userContent={(item, images) => <>
                      <UserImageThumbnails images={images.thumbs()} onError={images.fail} resolveUrl={images.resolveUrl} />
                      <Show when={images.text()}>
                        {(text) => <RoomMessageContent room={scope} item={item()} text={text()} agents={profiles()}
                          preferAbove={!feed.hasAfter() && feed.items().at(-1)?.id === item().id}
                          status={feed.roomStatus()} viewerId={viewerId()} owner={context().role === "owner"} onOpenRun={openRun} />}
                      </Show>
                      <For each={item().attachments?.filter((file) => !images.thumbs().includes(file))}>{(attachment) =>
                        <RoomFileCard file={{ name: attachment.filename, mimeType: attachment.mimeType,
                          size: filesById().get(attachment.fileId ?? "")?.size }} onOpen={openFiles} />
                      }</For>
                    </>} />
                  <Show when={feed.status() === "error"}>
                    <Button onClick={() => setAttempt((value) => value + 1)}>Retry</Button>
                  </Show>
                  <Show when={feed.hasAfter()}><Button onClick={() => void feed.loadAfter()}>Load later messages</Button></Show>
                  <Show when={!following() && (centeredAt() !== undefined || feed.hasAfter() || feed.newCount())}>
                    <Button onClick={() => {
                      clearFeedCentering(scroller);
                      setCenteredAt(undefined);
                      setFollowing(true);
                      void feed.jumpToLatest();
                    }}>Jump to latest</Button>
                  </Show>
                  <Show when={!threadId && feed.status() === "ready" && !feed.items().length}>
                    <div class="room-empty">
                      <span class="room-empty-tile" aria-hidden="true">#</span>
                      <h2>{context().name}</h2>
                      <p>{profiles().length
                        ? namesSentence(profiles().map(({ name }) => name)) + (profiles().length === 1 ? " is" : " are") +
                          " in this room. @mention " + (profiles().length === 1 ? "them" : "one") + " to start. Everything else you write here is context they read."
                        : "No agents are in this room yet. Add one to start."}</p>
                      <Show when={profiles().length}>
                        <div class="room-empty-agents">
                          <For each={profiles()}>{(agent) =>
                            <button type="button" class="room-empty-chip" onClick={() => insertMention?.(agent)}>
                              <RoomAgentAvatar agent={agent} size={24} />@{agent.borrowed ? roomAgentMention(agent) : agent.name}
                            </button>
                          }</For>
                        </div>
                      </Show>
                      <div class="room-empty-actions">
                        <Show when={context().role !== "read"}>
                          <RoomNextStep icon="pencil" title="Write instructions" description="Every agent in this room follows these."
                            onClick={() => setPanel({ kind: "docs", edit: "instructions" })} />
                        </Show>
                        <Show when={showShare()}>
                          <RoomNextStep icon="user-plus" title="Share" description={shareDescription()} onClick={openShare} />
                        </Show>
                        <RoomNextStep icon="upload" title="Add files" description="Every person and agent in the room can read and change these."
                          onClick={() => { openFiles(); input.click(); }} />
                      </div>
                    </div>
                  </Show>
                </div>
              </div>
              <Show when={!context().archived} fallback={archivedNotice(context())}>
              <RoomComposer agents={profiles()} hasAgents={context().hasAgents} roomName={context().name} files={draft.files} draft={draft.text} drop={drop} registerInsert={(insert) => { insertMention = insert; }}
                workingAgentIds={feed.roomStatus().roomRuns?.map(({ agentId }) => agentId)}
                registerReply={(reply) => { replyToAgent = reply; }}
                placeholder={threadId ? "Reply in thread…" : undefined}
                showMentionButton={!!threadId}
                onAddAgent={context().role === "owner" ? openRoom : undefined}
                onSend={async (message, id, selected) => {
                  await sendWithFiles(() => scope, id, message, selected);
                  if (threadId) threads.refresh(true);
                  if (!connected && !openingSource && !feedLifetime.signal.aborted && !feed.lost()) {
                    feed.disconnected();
                    if (sourceId) {
                      clearFeedCentering(scroller);
                      setFollowing(true);
                    }
                    void feed.openTail();
                  }
                }} />
              </Show>
            </>;
          }}</Show>
          </div>
        </main>
        <input ref={input} hidden type="file" multiple aria-label="Room files" disabled={uploading()} onChange={(event) => {
          const selected = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (selected.length) void upload(selected);
        }} />
        <Show when={!!panel()}>
          <ChatSidePanel label={instructionsPressed() ? "Instructions and notes" : facesPressed() ? "Room" : "Run"}
            durableShell={!isPhone()} phoneStage={isPhone()}>
            <div class="panel-surface">
              <Show when={roomState()}>
                <RoomPanel room={room} detail={context()} agents={profiles()} directory={directory} viewerId={viewerId()}
                  multiUser={requester().multiUser} status={roomStatus()} threadId={threadParam()}
                  filesRequest={roomState()?.section === "files" ? filesRequest() : undefined}
                  files={files.error ? undefined : files.latest} filesLoading={files.loading} filesError={!!files.error}
                  onRefresh={loadDetail} onRefreshFiles={() => void refreshFiles()} onUpload={() => input.click()}
                  onDropFiles={(dropped) => void upload(dropped)} uploading={uploading()} onShare={openShare}
                  onOpenRun={(selection) => setPanel({ kind: "run", selection, back: "room" })}
                  onClose={closePanel} onExit={leaveView} />
              </Show>
              <Show when={docsVisited()}>
                <div class="room-docs-content" hidden={!instructionsPressed()}>
                  <RoomDocsPanel room={room} active={instructionsPressed()} editable={context().role !== "read"}
                    editInstructions={docsState()?.edit === "instructions"} onEditOpened={() => setPanel({ kind: "docs" })} onClose={closePanel} />
                </div>
              </Show>
              <Show when={selectedRun()} keyed>{(selection) =>
                <RoomRunPanel room={{ ...room, threadId: threadParam() }} selection={selection} onClose={closePanel}
                  onBack={canGoBack() ? backToRoom : undefined}
                  agent={profiles().find((agent) => agent.id === selection.agentId)} agents={profiles()} status={roomStatus()} viewerId={viewerId()}
                  owner={context().role === "owner"} singleUser={isSingleUser(requester())} />
              }</Show>
            </div>
          </ChatSidePanel>
        </Show>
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
