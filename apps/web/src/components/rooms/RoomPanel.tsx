import { useIsPhone } from "../../lib/viewport";
import { Icon } from "../ui/Icon";
import { createEffect, createMemo, createResource, createSignal, createUniqueId, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import type { FeedWindow } from "@mage/shared/types";
import type { ChatProjectFile } from "../../api/chat-projects";
import type { DashboardShare } from "../../api/dashboards";
import {
  addRoomAgent, deleteRoom, deleteRoomFile, fetchRoomText, leaveRoom, removeRoomAgent, roomHref, saveRoomSharing,
  roomAgentLabel, saveRoomText, type RoomDetail, type RoomRef,
} from "../../api/rooms";
import { registerNova } from "../../lib/nova";
import { refreshRooms, sidebarRooms } from "../../lib/rooms";
import { setSidebarRoomPin } from "../../lib/sidebar-order";
import { showToast } from "../../lib/toast";
import { withBase } from "../../lib/path";
import { createBorrowableRoomAgents, type createRoomDirectory, type RoomAgentProfile } from "../../lib/room-agents";
import { createScrollReveal } from "../../lib/scroll-reveal";
import { AssistantText } from "../chat/ChatBlocks";
import { formatFeedDay } from "../chat/FeedTranscript";
import { ActionMenu as Menu, createMenuDismiss } from "../ui/ActionMenu";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { RoomAgentAvatar, RoomPersonAvatar } from "./RoomAgentAvatar";
import { RoomFilePreview } from "./RoomFilePreview";
import { fileMeta, roomFileIcon } from "./roomFiles";
import "./RoomPanel.css";

type TextSection = "instructions" | "notes";
type RoomFileData = { items: ChatProjectFile[] };

function Group(props: { title: string; count?: number; lead?: string; action?: JSX.Element; ref?: (element: HTMLElement) => void; children: JSX.Element }) {
  const id = createUniqueId();
  return <section class="room-panel-section" ref={props.ref} aria-labelledby={id}>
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

function RoomText(props: { room: RoomRef; section: TextSection; editable: boolean; editInitially?: boolean; readInitially?: boolean; sectionRef?: (element: HTMLElement) => void }) {
  const [document, { mutate, refetch }] = createResource(() => fetchRoomText(props.room, props.section));
  const [draft, setDraft] = createSignal<string>();
  const [showDraft, setShowDraft] = createSignal(true);
  const editing = () => draft() !== undefined && showDraft();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const [expanded, setExpanded] = createSignal(false);
  const title = props.section === "notes" ? "Notes" : "Instructions";
  // Keep the panel interactive while the first document loads.
  const loaded = () => document.state === "pending" || document.error ? undefined : document.latest;
  let opened = false;
  function edit() {
    setError("");
    setDraft((current) => current ?? loaded()?.text ?? "");
    setShowDraft(true);
  }
  // An empty-room shortcut enters the editor once its initial document is present.
  createMemo(() => {
    if (!props.editInitially) opened = false;
    if (props.editInitially && !opened && props.editable && loaded()) {
      opened = true;
      edit();
    }
  });
  createEffect(() => { if (props.readInitially) setShowDraft(false); });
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
  const lines = () => (loaded()?.text ?? "").split("\n");
  const empty = () => !loaded()?.text.trim();
  const canWrite = () => props.editable && props.section === "instructions" && empty();
  return <Group title={title} ref={props.sectionRef} lead={leads[props.section]} action={
    <Show when={props.editable} fallback={<span class="room-panel-ro"><Icon name="lock" aria-hidden="true" />View only</span>}>
      <Show when={loaded() && !editing() && !canWrite()}>
        <button type="button" class="room-panel-link" aria-label={"Edit " + props.section} onClick={edit}>
          <Icon name="pen" aria-hidden="true" />Edit
        </button>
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
            <button type="button" class="room-panel-link" onClick={edit}><Icon name="pen" aria-hidden="true" />Write instructions</button>
          </Show>
        }>
          <Show when={props.section === "instructions"} fallback={<Notes text={loaded()!.text} />}>
            <div class="room-panel-prose"><AssistantText class="markdown-content" text={(expanded() ? lines() : lines().slice(0, 4)).join("\n")} /></div>
            <Show when={lines().length > 4}>
              <button type="button" class="room-panel-more" aria-expanded={expanded()} onClick={() => setExpanded(!expanded())}>
                {expanded() ? "Show less" : "Show all"}
              </button>
            </Show>
          </Show>
        </Show>
      }>
        <div class="room-panel-editor">
          <textarea aria-label={title} value={draft() ?? ""} rows={5} disabled={saving()}
            onInput={(event) => setDraft(event.currentTarget.value)}
            ref={(element) => queueMicrotask(() => { if (element.isConnected) element.focus(); })} />
          <div class="room-panel-editor-foot">
            <span class="room-panel-md"><Icon name="file-code" aria-hidden="true" />Markdown</span>
            <button type="button" class="room-panel-btn" disabled={saving()} onClick={() => { setError(""); setDraft(undefined); }}>Cancel</button>
            <button type="button" class="room-panel-btn room-panel-primary" disabled={saving()} onClick={() => void save()}>{saving() ? "…" : "Save"}</button>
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
    <button ref={trigger} type="button" class="room-panel-link" aria-haspopup="dialog" aria-expanded={open()} disabled={props.disabled}
      onClick={() => setOpen(!open())}><Icon name="plus" aria-hidden="true" />Add</button>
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

export function RoomPanel(props: {
  room: RoomRef;
  detail: RoomDetail;
  agents: RoomAgentProfile[];
  directory: ReturnType<typeof createRoomDirectory>;
  viewerId?: string;
  multiUser: boolean;
  status: Pick<FeedWindow, "roomRuns" | "roomQueued">;
  /** The status follows a thread feed, not the room. */
  inThread?: boolean;
  initialSection?: "room" | "instructions" | "instructions-read" | "files";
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
  const editable = () => props.detail.role !== "read";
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
  const agentStatus = (id: string) => props.status.roomRuns?.some(({ agentId }) => agentId === id) ? "Working"
    : props.status.roomQueued?.some(({ agentId }) => agentId === id) ? "Received" : "Free";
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
  async function setAccess(id: string, mode: "read" | "write") {
    if (busy()) return;
    setPeopleError("");
    setBusy(true);
    const shares: DashboardShare[] = props.detail.shares.some((share) => share.kind === "user" && share.id === id)
      ? props.detail.shares.map((share) => share.kind === "user" && share.id === id ? { ...share, mode } : share)
      : [...props.detail.shares, { kind: "user", id, mode }];
    try {
      await saveRoomSharing(props.room, shares);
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
  const exitIcon = (): "trash" | "log-out" => owner() ? "trash" : "log-out";

  let filesGroup!: HTMLDivElement;
  let instructionsGroup!: HTMLElement;
  let body!: HTMLDivElement;
  const isPhone = useIsPhone();
  let agentList!: HTMLUListElement;
  let close!: HTMLButtonElement;
  createEffect(() => {
    if (props.filesRequest !== undefined || props.initialSection === "files") {
      filesGroup?.scrollIntoView?.({ block: "nearest" });
    } else if (props.initialSection === "instructions-read" || props.initialSection === "instructions") {
      instructionsGroup?.scrollIntoView?.({ block: "start" });
    } else if (props.initialSection === "room") {
      body.scrollTop = 0;
    }
  });
  queueMicrotask(() => {
    if (props.initialSection !== "instructions" && isPhone()) close?.focus({ preventScroll: true });
  });
  return <>
    <header class="room-panel-h">
      <h2>Room</h2>
      <Show when={subtitle()}><span class="room-panel-sub">{subtitle()}</span></Show>
      <Menu label="More room actions" class="room-panel-icon-btn room-panel-first" trigger={<Icon name="ellipsis" aria-hidden="true" />} items={[
        ...(roomPin() ? [{ label: roomPin()?.pinned ? "Unpin room" : "Pin room", icon: "pin" as const, onSelect: togglePin }] : []),
        { label: "Copy link", icon: "copy", onSelect: () => void navigator.clipboard?.writeText(location.origin + withBase(roomHref(props.room))).catch(() => {}) },
        ...(owner() || personal() ? [{ label: exitLabel(), icon: exitIcon(), danger: true, onSelect: askExit }] : []),
      ]} />
      <button ref={close} type="button" class="room-panel-icon-btn" aria-label="Close room panel" onClick={props.onClose}>
        <Icon name="x" aria-hidden="true" />
      </button>
    </header>
    <div class="room-panel-body" ref={body}>
      <Show when={props.multiUser}>
        <Group title="People" count={people().length + (general() ? 1 : 0)} action={
          <Show when={owner()}><button type="button" class="room-panel-link" onClick={props.onShare}><Icon name="user-plus" aria-hidden="true" />Share</button></Show>}>
          <ul class="room-panel-list">
            <For each={people()}>{(person) => <li class="room-panel-row">
              <RoomPersonAvatar name={person.name} image={person.image} size={28} />
              <span class="room-panel-copy"><span class="room-panel-nm">{person.name}<Show when={person.id === props.viewerId}><span class="room-panel-you"> (you)</span></Show></span></span>
              <Show when={owner() && person.id !== props.detail.ownerUserId} fallback={<span class="room-panel-meta">{accessLabel(person.id)}</span>}>
                <Menu label={"Access for " + person.name} class="room-panel-access" disabled={busy()} items={[
                  { label: "Can edit", checked: accessLabel(person.id) === "Can edit", onSelect: () => void setAccess(person.id, "write") },
                  { label: "Can chat", checked: accessLabel(person.id) === "Can chat", onSelect: () => void setAccess(person.id, "read") },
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
      <Group title="Agents" count={props.agents.length} lead={props.inThread ? "Status in this thread." : undefined} action={
        <Show when={owner()}>
          <AddAgent options={availableAgents()} loading={props.directory.loading()} disabled={busy()} onAdd={(id) => void updateAgent(id, true)} />
        </Show>}>
        <ul class="room-panel-list" ref={agentList}>
          <For each={props.agents} fallback={<li class="room-panel-empty">No agents yet.</li>}>{(agent) => {
            const status = () => agentStatus(agent.id);
            return <li class="room-panel-row">
              <RoomAgentAvatar agent={agent} size={28} />
              <span class="room-panel-copy"><span class="room-panel-nm">{roomAgentLabel(agent)}</span><Show when={agent.role}><span class="room-panel-desc">{agent.role}</span></Show></span>
              <span class="room-panel-meta" classList={{ "room-panel-live": status() === "Working" }}>
                <Show when={status() === "Working"}><canvas aria-hidden="true" ref={(element) => onCleanup(registerNova(element, agentList))} /></Show>
                {status()}
              </span>
              <Show when={owner()}>
                <button type="button" class="room-panel-icon-btn room-panel-rm" aria-label={"Remove " + agent.name} title="Remove from room" disabled={busy()}
                  onClick={() => void updateAgent(agent.id, false)}><Icon name="x" aria-hidden="true" /></button>
              </Show>
            </li>;
          }}</For>
        </ul>
        <Show when={error()}><p class="room-panel-error" role="alert">{error()}</p></Show>
      </Group>
      <RoomText room={props.room} section="instructions" editable={editable()} editInitially={props.initialSection === "instructions"}
        readInitially={props.initialSection === "instructions-read"} sectionRef={(element) => { instructionsGroup = element; }} />
      <div ref={filesGroup}>
        <Group title="Files" count={props.files?.items.length} lead="Every person and agent in the room can read and change these."
          action={<button type="button" class="room-panel-link" onClick={props.onUpload}><Icon name="upload" aria-hidden="true" />Upload</button>}>
          <FileDropZone uploading={props.uploading} onDropFiles={props.onDropFiles}>
            <Show when={props.filesLoading && !props.files}><p class="room-panel-empty" role="status">Loading files…</p></Show>
            <Show when={fileError()}><p class="room-panel-error" role="alert">{fileError()}</p></Show>
            <Show when={props.filesError}><p class="room-panel-error" role="alert">Could not load files. <button type="button" class="room-panel-link" onClick={props.onRefreshFiles}>Retry</button></p></Show>
            <Show when={props.files}>
              <ul class="room-panel-list">
                <For each={props.files?.items} fallback={<li class="room-panel-empty">No files yet.</li>}>{(file) => <li class="room-panel-file">
                  <span class="room-panel-fi"><Icon name={roomFileIcon(file)} aria-hidden="true" /></span>
                  <span class="room-panel-copy">
                    <button type="button" class="room-panel-nm room-panel-file-open" onClick={() => setPreviewing(file)}>{file.name}</button>
                    <span class="room-panel-desc">{fileMeta(file)}</span>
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
          </FileDropZone>
        </Group>
      </div>
      <RoomText room={props.room} section="notes" editable={editable()} />
      <Show when={owner() || personal()}>
        <footer class="room-panel-foot">
          <button type="button" class="room-panel-link room-panel-danger" onClick={askExit}><Icon name={exitIcon()} aria-hidden="true" />{exitLabel()}</button>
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
