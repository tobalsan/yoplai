import { useIsPhone } from "../../lib/viewport";
import { Icon } from "../ui/Icon";
import { createEffect, createResource, createSignal, createUniqueId, For, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import type { FeedWindow, RoomRunStatus } from "@mage/shared/types";
import type { ChatProjectFile } from "../../api/chat-projects";
import type { DashboardShare } from "../../api/dashboards";
import {
  addRoomAgent, deleteRoom, deleteRoomFile, fetchRoomMessage, fetchRoomText, leaveRoom, removeRoomAgent, roomHref, saveRoomSharing,
  roomAgentLabel, saveRoomText, type RoomDetail, type RoomRef, type RoomScope,
} from "../../api/rooms";
import { registerNova } from "../../lib/nova";
import { refreshRooms, sidebarRooms } from "../../lib/rooms";
import { setSidebarRoomPin } from "../../lib/sidebar-order";
import { showToast } from "../../lib/toast";
import { withBase } from "../../lib/path";
import { createBorrowableRoomAgents, type createRoomDirectory, type RoomAgentProfile } from "../../lib/room-agents";
import { createScrollReveal } from "../../lib/scroll-reveal";
import { AssistantText } from "../chat/ChatBlocks";
import { formatFileSize } from "../../lib/attachments";
import { formatFeedDay } from "../chat/FeedTranscript";
import { ActionMenu as Menu, createMenuDismiss } from "../ui/ActionMenu";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { RoomAgentAvatar, RoomPersonAvatar } from "./RoomAgentAvatar";
import { Tooltip } from "../ui/Tooltip";
import { formatElapsed, type RoomRunSelection } from "./MentionPill";
import { RoomFilePreview } from "./RoomFilePreview";
import { fileExtension, fileTypeLabel, roomFileIcon } from "./roomFiles";
import "./RoomPanel.css";

function roomPanelFileIcon(file: ChatProjectFile) {
  switch (fileExtension(file)) {
    case "doc":
    case "docx":
      return "file-text";
    case "md":
      return "file";
    default:
      return roomFileIcon(file);
  }
}

type TextSection = "instructions" | "notes";
type RoomFileData = { items: ChatProjectFile[] };

function Group(props: { title: string; count?: number; lead?: string; action?: JSX.Element; children: JSX.Element }) {
  const id = createUniqueId();
  return <section class="room-panel-section" aria-labelledby={id}>
    <header class="room-panel-section-head">
      <h3 id={id}>{props.title}</h3>
      <Show when={props.count !== undefined}><span class="room-panel-count">{props.count}</span></Show>
      <div class="room-panel-right">{props.action}</div>
    </header>
    <Show when={props.lead}><p class="room-panel-lead">{props.lead}</p></Show>
    {props.children}
  </section>;
}

const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");

/** Drop target for files: highlights while a file drag is over it and hands the dropped files to `onDropFiles`. */
export function FileDropZone(props: { uploading: boolean; onDropFiles: (files: File[]) => void; children: JSX.Element }) {
  const [depth, setDepth] = createSignal(0);
  const active = () => depth() > 0 && !props.uploading;
  // Enter/leave fire for every child element crossed, so count them instead of toggling.
  const enter = (event: DragEvent) => { if (carriesFiles(event)) { event.preventDefault(); setDepth(depth() + 1); } };
  const over = (event: DragEvent) => { if (carriesFiles(event)) event.preventDefault(); };
  const leave = (event: DragEvent) => { if (carriesFiles(event)) setDepth(Math.max(0, depth() - 1)); };
  const drop = (event: DragEvent) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    setDepth(0);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!props.uploading && files.length) props.onDropFiles(files);
  };
  return <div class="room-panel-drop" classList={{ "room-panel-drop-on": active() }} role="group" aria-label="Files"
    onDragEnter={enter} onDragOver={over} onDragLeave={leave} onDrop={drop}>
    {props.children}
    <Show when={active()}><span class="room-panel-drop-hint" aria-live="polite">Drop files to upload</span></Show>
  </div>;
}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function noteDate(label: string, today: Date) {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(label);
  if (iso) return formatFeedDay(new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])).getTime(), today.getTime());
  const short = /^([A-Z][a-z]{2}) (\d{1,2})$/.exec(label);
  const month = short ? months.indexOf(short[1]!) : -1;
  if (!short || month === -1) return label;
  let year = today.getFullYear();
  const day = Number(short[2]);
  if (new Date(year, month, day) > today) year--;
  // The last matching day can precede last year when the note was written on a leap day.
  while (year >= today.getFullYear() - 8) {
    const date = new Date(year, month, day);
    if (date.getMonth() === month && date.getDate() === day) return formatFeedDay(date.getTime(), today.getTime());
    year--;
  }
  return label;
}


function Notes(props: { text: string }) {
  const notes = () => {
    const today = new Date();
    return props.text.split(/\n(?=- \[)/).filter((part) => part.trim()).map((part) => {
      const match = /^- \[([^\]]+)\]\s+([\s\S]*)$/.exec(part);
      if (!match) return { text: part };
      const [date, author] = match[1]!.split(" · ", 2);
      return { text: match[2]!, stamp: [author, noteDate(date!, today)].filter(Boolean).join(" · ") };
    });
  };
  return <ul class="room-panel-notes">
    <For each={notes()}>{(note) => <li>
      <AssistantText class="markdown-content" text={note.text} />
      <Show when={note.stamp}><small class="room-panel-by">{note.stamp}</small></Show>
    </li>}</For>
  </ul>;
}

const leads: Record<TextSection, string> = {
  instructions: "Every agent in this room follows these.",
  notes: "Agents add what the room should remember.",
};

function RoomText(props: { room: RoomRef; section: TextSection; editable: boolean; editInitially?: boolean; onEditOpened?: () => void }) {
  const [document, { mutate, refetch }] = createResource(() => fetchRoomText(props.room, props.section));
  const [draft, setDraft] = createSignal<string>();
  const editing = () => draft() !== undefined;
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const title = props.section === "notes" ? "Notes" : "Instructions";
  // Keep the panel interactive while the first document loads.
  const loaded = () => document.state === "pending" || document.error ? undefined : document.latest;
  function edit() {
    setError("");
    setDraft((current) => current ?? loaded()?.text ?? "");
  }
  // An empty-room shortcut enters the editor once its initial document is present.
  createEffect(() => {
    if (props.editInitially && props.editable && loaded()) {
      edit();
      props.onEditOpened?.();
    }
  });
  async function save() {
    const text = draft();
    if (text === undefined || !props.editable || saving()) return;
    setSaving(true);
    setError("");
    try {
      mutate(await saveRoomText(props.room, props.section, text));
      setDraft(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save " + props.section + ".");
    } finally { setSaving(false); }
  }
  const empty = () => !loaded()?.text.trim();
  const canWrite = () => props.editable && props.section === "instructions" && empty();
  return <Group title={title} lead={leads[props.section]} action={
    <Show when={props.editable} fallback={<span class="room-panel-ro"><Icon name="lock" aria-hidden="true" />View only</span>}>
      <Show when={loaded() && !editing() && !canWrite()}>
        <Button size="sm" variant="ghost" icon="pencil" classList={{ "room-panel-link": true }} aria-label={"Edit " + props.section} onClick={edit}>Edit</Button>
      </Show>
    </Show>
  }>
    <Show when={document.loading && !loaded()}><p class="room-panel-empty" role="status">Loading {props.section}…</p></Show>
    <Show when={document.error}>
      <p class="room-panel-empty" role="alert">Could not load {props.section}. <button type="button" class="room-panel-link" onClick={() => void refetch()}>Retry</button></p>
    </Show>
    <Show when={loaded()}>
      <Show when={props.editable && editing()} fallback={
        <Show when={!empty()} fallback={
          <Show when={canWrite()} fallback={<p class="room-panel-empty">No {props.section} yet.</p>}>
            <Button size="sm" variant="ghost" icon="pencil" classList={{ "room-panel-link": true }} onClick={edit}>Write instructions</Button>
          </Show>
        }>
          <Show when={props.section === "instructions"} fallback={<Notes text={loaded()!.text} />}>
            <div class="room-panel-prose"><AssistantText class="markdown-content" text={loaded()!.text} /></div>
          </Show>
        </Show>
      }>
        <div class="room-panel-editor">
          <textarea aria-label={title} value={draft() ?? ""} rows={5} disabled={saving()}
            onInput={(event) => setDraft(event.currentTarget.value)}
            ref={(element) => queueMicrotask(() => { if (element.isConnected) element.focus(); })} />
          <div class="room-panel-editor-foot">
            <span class="room-panel-md"><Icon name="file-code" aria-hidden="true" />Markdown</span>
            <Button size="sm" disabled={saving()} onClick={() => { setError(""); setDraft(undefined); }}>Cancel</Button>
            <Button size="sm" variant="primary" disabled={saving()} onClick={() => void save()}>{saving() ? "…" : "Save"}</Button>
          </div>
        </div>
        <Show when={props.section === "instructions"}>
          <p class="room-panel-editor-note"><Icon name="info" aria-hidden="true" />Agents pick up changes on their next reply. A run already going keeps the old version.</p>
        </Show>
        <Show when={error()}><p class="room-panel-error" role="alert">{error()}</p></Show>
      </Show>
    </Show>
  </Group>;
}

export function RoomDocsPanel(props: { room: RoomRef; active: boolean; editable: boolean; editInstructions?: boolean; onEditOpened: () => void; onClose: () => void }) {
  const isPhone = useIsPhone();
  let close!: HTMLButtonElement;
  createEffect(on(() => props.active, (active) => {
    if (active && isPhone() && !props.editInstructions) close.focus({ preventScroll: true });
  }));
  return <>
    <header class="panel-surface-header">
      <h2>Instructions and notes</h2>
      <button ref={close} type="button" class="chat-toolbar-button room-panel-icon-btn" aria-label="Close instructions and notes panel" onClick={props.onClose}>
        <Icon name="x" aria-hidden="true" />
      </button>
    </header>
    <div class="panel-surface-body room-panel-body">
      <RoomText room={props.room} section="instructions" editable={props.editable} editInitially={props.editInstructions} onEditOpened={props.onEditOpened} />
      <RoomText room={props.room} section="notes" editable={props.editable} />
    </div>
  </>;
}

export function AddAgent(props: { options: RoomAgentProfile[]; loading: boolean; disabled: boolean; onAdd: (id: string) => void }) {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const reveal = createScrollReveal();
  let root!: HTMLSpanElement;
  let trigger!: HTMLButtonElement;
  const close = (restoreFocus: boolean) => { setOpen(false); setQuery(""); if (restoreFocus) trigger.focus(); };
  createMenuDismiss(open, () => root, close);
  const matches = () => {
    const text = query().trim().toLowerCase();
    return props.options.filter((agent) => !text || roomAgentLabel(agent).toLowerCase().includes(text) || (agent.role ?? "").toLowerCase().includes(text));
  };
  return <span class="room-panel-menu-wrap" ref={root}>
    <Button ref={trigger} size="sm" variant="ghost" icon="plus" classList={{ "room-panel-link": true }} aria-haspopup="dialog" aria-expanded={open()} disabled={props.disabled}
      onClick={() => setOpen(!open())}>Add agent</Button>
    <Show when={open()}>
      <div class="room-panel-pop" role="dialog" aria-label="Add an agent">
        <label class="room-panel-search"><Icon name="search" aria-hidden="true" />
          <input type="search" placeholder="Search agents" aria-label="Search agents" value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
            ref={(element) => queueMicrotask(() => element.focus())} />
        </label>
        <div class="room-panel-pop-list" classList={{ scrolling: reveal.scrolling() }} onScroll={reveal.onScroll}>
          <For each={matches()} fallback={<p class="room-panel-empty">{props.loading ? "Loading agents…" : props.options.length ? "No agent matches." : "No other agents available."}</p>}>{(agent) =>
            <button type="button" class="room-panel-row room-panel-pick" onClick={() => { setOpen(false); setQuery(""); props.onAdd(agent.id); }}>
              <RoomAgentAvatar agent={agent} size={28} />
              <span class="room-panel-copy"><span class="room-panel-nm">{roomAgentLabel(agent)}</span><Show when={agent.role}><span class="room-panel-desc">{agent.role}</span></Show></span>
            </button>}</For>
        </div>
      </div>
    </Show>
  </span>;
}

function WorkingAgent(props: {
  room: RoomScope;
  run: RoomRunStatus;
  name: string;
  list: HTMLUListElement;
  onOpen: () => void;
}) {
  const [started, setStarted] = createSignal(Date.now());
  const [now, setNow] = createSignal(Date.now());
  createEffect(on([() => props.room.threadId, () => props.run.runId], () => {
    const seen = Date.now();
    setStarted(seen);
    setNow(seen);
    const controller = new AbortController();
    const timer = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => { controller.abort(); clearInterval(timer); });
    void fetchRoomMessage(props.room, props.run.messageId, controller.signal).then((message) => {
      if (!controller.signal.aborted && message.role === "user") setStarted(message.timestamp);
    }, () => {});
  }));
  return <Tooltip label="Open run">
    <button type="button" class="room-panel-working" aria-label={props.name + " is working. Open the run"} onClick={props.onOpen}>
      <canvas aria-hidden="true" ref={(element) => onCleanup(registerNova(element, props.list))} />
      Working <span aria-hidden="true">·</span><time>{formatElapsed(now() - started())}</time>
      <Icon name="chevron-right" aria-hidden="true" />
    </button>
  </Tooltip>;
}

export function RoomPanel(props: {
  room: RoomRef;
  detail: RoomDetail;
  agents: RoomAgentProfile[];
  directory: ReturnType<typeof createRoomDirectory>;
  viewerId?: string;
  multiUser: boolean;
  status: Pick<FeedWindow, "roomRuns" | "roomQueued">;
  /** The status follows a thread feed, not the room. */
  threadId?: string;
  onOpenRun: (selection: RoomRunSelection) => void;
  filesRequest?: number;
  files?: RoomFileData;
  filesLoading: boolean;
  filesError: boolean;
  onRefresh: (afterLeaving?: boolean) => Promise<boolean>;
  onRefreshFiles: () => void;
  onUpload: () => void;
  onDropFiles: (files: File[]) => void;
  uploading: boolean;
  onShare: () => void;
  onClose: () => void;
  onExit: () => void;
}) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [peopleError, setPeopleError] = createSignal("");
  const [fileError, setFileError] = createSignal("");
  const [confirm, setConfirm] = createSignal(false);
  const [confirmError, setConfirmError] = createSignal("");
  const [previewing, setPreviewing] = createSignal<ChatProjectFile>();
  const owner = () => props.detail.role === "owner";
  const personal = () => props.detail.shares.some((share) => share.kind === "user" && share.id === props.viewerId);
  const allShare = () => props.detail.shares.find((share) => share.kind === "all");
  const general = () => allShare() !== undefined;
  const borrowed = createBorrowableRoomAgents(() => owner() ? props.room.gateway || "" : false);
  const availableAgents = () => [...props.directory.available(), ...borrowed()]
    .filter((agent) => !props.detail.agents.some((item) => item.id === agent.id));
  const accessLabel = (id: string) => {
    if (id === props.detail.ownerUserId) return "Owner";
    return props.detail.shares.some((share) => share.mode === "write" && (share.kind === "all" || share.id === id))
      ? "Can edit" : "Can chat";
  };
  const people = () => [props.detail.people.find((person) => person.id === props.detail.ownerUserId) ?? props.detail.owner,
    ...props.detail.people.filter((person) => person.id !== props.detail.ownerUserId)];

  const subtitle = () => {
    const who = owner() ? "Yours" : "Owned by " + props.detail.owner.name;
    return props.room.gateway ? "@" + props.room.gateway + " · " + who : props.multiUser ? who : "";
  };
  async function updateAgent(id: string, add: boolean) {
    if (!id || busy()) return;
    setError("");
    setBusy(true);
    try {
      await (add ? addRoomAgent : removeRoomAgent)(props.room, id);
      await props.onRefresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update agents.");
    } finally { setBusy(false); }
  }
  async function setAccess(id: string, mode: "read" | "write" | "remove") {
    if (busy()) return;
    setPeopleError("");
    setBusy(true);
    const shares = props.detail.shares;
    const matchesPerson = (share: DashboardShare) => share.kind === "user" && share.id === id;
    const updated: DashboardShare[] = mode === "remove" ? shares.filter((share) => !matchesPerson(share))
      : shares.some(matchesPerson) ? shares.map((share) => matchesPerson(share) ? { ...share, mode } : share)
      : [...shares, { kind: "user", id, mode }];
    try {
      await saveRoomSharing(props.room, updated);
      await props.onRefresh();
    } catch (reason) {
      setPeopleError(reason instanceof Error ? reason.message : "Could not update access.");
    } finally { setBusy(false); }
  }
  async function exit() {
    setConfirmError("");
    const user = props.viewerId;
    try {
      if (owner()) {
        await deleteRoom(props.room);
        props.onExit();
      } else if (user && personal()) {
        await leaveRoom(props.room, user);
        await props.onRefresh(true);
      }
      setConfirm(false);
    } catch (reason) {
      setConfirmError(reason instanceof Error ? reason.message : "Could not update room access.");
    }
  }
  const askExit = () => { setConfirmError(""); setConfirm(true); };
  const roomPin = () => sidebarRooms().find((row) => row.id === props.room.id && row.gateway === props.room.gateway);
  onMount(() => { void refreshRooms(); });
  const togglePin = () => {
    const room = roomPin();
    if (room) void setSidebarRoomPin(room, !room.pinned).catch(() => showToast("Room pin could not be updated.", "error"));
  };
  const exitLabel = () => owner() ? "Delete room" : "Leave room";
  const exitIcon = (): "trash-2" | "log-out" => owner() ? "trash-2" : "log-out";

  let filesGroup!: HTMLDivElement;
  const isPhone = useIsPhone();
  let agentList!: HTMLUListElement;
  let close!: HTMLButtonElement;
  createEffect(() => {
    if (props.filesRequest !== undefined) filesGroup?.scrollIntoView?.({ block: "nearest" });
  });
  onMount(() => { if (isPhone()) close.focus({ preventScroll: true }); });
  return <>
    <header class="panel-surface-header room-panel-h">
      <h2>Room</h2>
      <Show when={subtitle()}><span class="room-panel-sub">{subtitle()}</span></Show>
      <Menu label="More room actions" class="chat-toolbar-button room-panel-icon-btn" separateDanger trigger={<Icon name="ellipsis" aria-hidden="true" />} items={[
        ...(roomPin() ? [{ label: roomPin()?.pinned ? "Unpin room" : "Pin room", icon: "pin" as const, onSelect: togglePin }] : []),
        { label: "Copy link", icon: "copy", onSelect: () => void navigator.clipboard?.writeText(location.origin + withBase(roomHref(props.room))).catch(() => {}) },
        ...(owner() || personal() ? [{ label: exitLabel(), icon: exitIcon(), danger: true, onSelect: askExit }] : []),
      ]} />
      <button ref={close} type="button" class="chat-toolbar-button room-panel-icon-btn" aria-label="Close room panel" onClick={props.onClose}>
        <Icon name="x" aria-hidden="true" />
      </button>
    </header>
    <div class="panel-surface-body room-panel-body">
      <Show when={props.multiUser}>
        <Group title="People" count={people().length + (general() ? 1 : 0)} action={
          <Show when={owner()}><Button size="sm" variant="ghost" icon="user-plus" classList={{ "room-panel-link": true }} onClick={props.onShare}>Share</Button></Show>}>
          <ul class="room-panel-list">
            <For each={people()}>{(person) => <li class="room-panel-row">
              <RoomPersonAvatar name={person.name} image={person.image} size={32} />
              <span class="room-panel-copy"><span class="room-panel-nm">{person.name}<Show when={person.id === props.viewerId}><span class="room-panel-you"> (you)</span></Show></span></span>
              <Show when={owner() && person.id !== props.detail.ownerUserId} fallback={<span class="room-panel-meta">{accessLabel(person.id)}</span>}>
                <Menu label={"Access for " + person.name} class="room-panel-access" selection separateDanger fitViewport placement="overlap" disabled={busy()} items={[
                  { label: "Can edit", checked: accessLabel(person.id) === "Can edit", onSelect: () => void setAccess(person.id, "write") },
                  { label: "Can chat", checked: accessLabel(person.id) === "Can chat", onSelect: () => void setAccess(person.id, "read") },
                  { label: "Remove", danger: true, onSelect: () => void setAccess(person.id, "remove") },
                ]} trigger={<>{accessLabel(person.id)}<Icon name="chevron-down" aria-hidden="true" /></>} />
              </Show>
            </li>}</For>
          </ul>
          <Show when={peopleError()}><p class="room-panel-error" role="alert">{peopleError()}</p></Show>
          <p class="room-panel-general">
            <Show when={general()} fallback={<><Icon name="lock" aria-hidden="true" />
              Only people added by {owner() ? "you" : props.detail.owner.name} can open this room</>}>
              <Icon name="globe" aria-hidden="true" />Everyone on the platform can {allShare()?.mode === "write" ? "edit" : "chat"}
            </Show>
          </p>
        </Group>
      </Show>
      <Group title="Agents" count={props.agents.length} lead={props.threadId ? "Status in this thread." : undefined} action={
        <Show when={owner()}>
          <AddAgent options={availableAgents()} loading={props.directory.loading()} disabled={busy()} onAdd={(id) => void updateAgent(id, true)} />
        </Show>}>
        <ul class="room-panel-list room-panel-agent-list" ref={agentList}>
          <For each={props.agents} fallback={<li class="room-panel-empty">No agents yet.</li>}>{(agent) => {
            const run = () => props.status.roomRuns?.find(({ agentId }) => agentId === agent.id);
            const received = () => props.status.roomQueued?.some(({ agentId }) => agentId === agent.id);
            return <li class="room-panel-row">
              <RoomAgentAvatar agent={agent} size={32} />
              <span class="room-panel-copy"><span class="room-panel-nm">{roomAgentLabel(agent)}</span><Show when={agent.role}><span class="room-panel-desc">{agent.role}</span></Show></span>
              <Show when={run()} fallback={<span class="room-panel-meta" classList={{ "room-panel-free": !received() }}>{received() ? "Received" : "Free"}</span>}>
                {(active) => <WorkingAgent room={{ ...props.room, threadId: props.threadId }} run={active()} name={agent.name} list={agentList}
                  onOpen={() => props.onOpenRun({ agentId: agent.id, name: agent.name, messageId: active().messageId, runId: active().runId })} />}
              </Show>
              <Show when={owner()}>
                <button type="button" class="room-panel-icon-btn room-panel-rm" aria-label={"Remove " + agent.name} title="Remove from room" disabled={busy()}
                  onClick={() => void updateAgent(agent.id, false)}><Icon name="x" aria-hidden="true" /></button>
              </Show>
            </li>;
          }}</For>
        </ul>
        <Show when={error()}><p class="room-panel-error" role="alert">{error()}</p></Show>
      </Group>
      <div ref={filesGroup}>
        <Group title="Files" count={props.files?.items.length} lead="Every person and agent in the room can read and change these."
          action={<Button size="sm" variant="ghost" icon="upload" classList={{ "room-panel-link": true }} onClick={props.onUpload}>Upload</Button>}>
          <FileDropZone uploading={props.uploading} onDropFiles={props.onDropFiles}>
            <Show when={props.filesLoading && !props.files}><p class="room-panel-empty" role="status">Loading files…</p></Show>
            <Show when={fileError()}><p class="room-panel-error" role="alert">{fileError()}</p></Show>
            <Show when={props.filesError}><p class="room-panel-error" role="alert">Could not load files. <button type="button" class="room-panel-link" onClick={props.onRefreshFiles}>Retry</button></p></Show>
            <Show when={props.files}>
              <ul class="room-panel-list">
                <For each={props.files?.items} fallback={<li class="room-panel-empty">No files yet.</li>}>{(file) => <li class="room-panel-file">
                  <span class="room-panel-fi"><Icon name={roomPanelFileIcon(file)} aria-hidden="true" /></span>
                  <span class="room-panel-copy">
                    <button type="button" class="room-panel-nm room-panel-file-open" onClick={() => setPreviewing(file)}>{file.name}</button>
                    <span class="room-panel-desc">{[fileTypeLabel(file), formatFileSize(file.size)].filter(Boolean).join(" · ")}</span>
                  </span>
                  <button type="button" class="room-panel-icon-btn room-panel-rm" aria-label={"Delete " + file.name} title="Delete" onClick={async (event) => {
                    const button = event.currentTarget;
                    button.disabled = true;
                    setFileError("");
                    try { await deleteRoomFile(props.room, file.id); props.onRefreshFiles(); }
                    catch (reason) { setFileError(reason instanceof Error ? reason.message : "Could not delete the file."); }
                    finally { button.disabled = false; }
                  }}><Icon name="x" aria-hidden="true" /></button>
                </li>}</For>
              </ul>
            </Show>
            <div class="room-panel-drop-box" aria-hidden="true"><Icon name="upload" />Drop files to upload</div>
          </FileDropZone>
        </Group>
      </div>
      <Show when={owner() || personal()}>
        <footer class="room-panel-foot">
          <Button size="sm" variant="ghost" icon={exitIcon()} classList={{ "room-panel-link": true, "room-panel-danger": true }} onClick={askExit}>{exitLabel()}</Button>
        </footer>
      </Show>
    </div>
    <Show when={previewing()} keyed>{(file) => <RoomFilePreview room={props.room} file={file} onClose={() => setPreviewing(undefined)} />}</Show>
    <Show when={confirm()}>
      <ConfirmDialog title={owner() ? "Delete room?" : "Leave room?"}
        description={owner() ? "This deletes the room and its shared history." : general()
          ? "You will keep access through Everyone on the platform." : "You will lose access to this room."}
        confirmLabel={exitLabel()} danger={owner()}
        onCancel={() => setConfirm(false)} onConfirm={exit} error={confirmError()} />
    </Show>
  </>;
}
