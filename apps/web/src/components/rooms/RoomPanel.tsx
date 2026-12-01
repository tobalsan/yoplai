import { createMemo, createResource, createSignal, createUniqueId, For, Show, type JSX } from "solid-js";
import type { FeedWindow } from "@yoplai/shared/types";
import { fetchAgents } from "../../api/agents";
import type { ChatProjectFile } from "../../api/chat-projects";
import { rawAgentId } from "../../api/gateway";
import {
  addRoomAgent, deleteRoom, deleteRoomFile, fetchRoomText, leaveRoom, removeRoomAgent, roomFileHref, saveRoomText,
  type RoomDetail, type RoomRef,
} from "../../api/rooms";
import { AssistantText } from "../chat/ChatBlocks";
import { formatFeedDay } from "../chat/FeedTranscript";
import { UserAvatar } from "../UserAvatar";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";

type TextSection = "instructions" | "notes";
type RoomFileData = { items: ChatProjectFile[] };

function Group(props: { title: string; action?: JSX.Element; children: JSX.Element }) {
  const id = createUniqueId();
  return <section class="room-panel-group" aria-labelledby={id}>
    <header><h3 id={id}>{props.title}</h3>{props.action}</header>
    {props.children}
  </section>;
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
  return <ul class="room-notes">
    <For each={notes()}>{(note) => <li>
      <AssistantText class="markdown-content" text={note.text} />
      <Show when={note.stamp}><small>{note.stamp}</small></Show>
    </li>}</For>
  </ul>;
}

function RoomText(props: { room: RoomRef; section: TextSection; editable: boolean; editInitially?: boolean }) {
  const [document, { mutate, refetch }] = createResource(() => fetchRoomText(props.room, props.section));
  const [draft, setDraft] = createSignal<string>();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const [expanded, setExpanded] = createSignal(false);
  const title = props.section === "notes" ? "Notes" : "Instructions";
  const loaded = () => document.error ? undefined : document.latest;
  let opened = false;
  function edit() {
    setError("");
    setDraft(loaded()?.text ?? "");
  }
  // An empty-room shortcut enters the editor once its initial document is present.
  createMemo(() => {
    if (props.editInitially && !opened && props.editable && loaded()) {
      opened = true;
      edit();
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
  const lines = () => (loaded()?.text ?? "").split("\n");
  return <Group title={title} action={
    <Show when={props.editable} fallback={<span class="room-panel-muted">View only</span>}>
      <Show when={loaded() && draft() === undefined}>
        <Button variant="ghost" aria-label={"Edit " + props.section} onClick={edit}>Edit</Button>
      </Show>
    </Show>
  }>
    <Show when={document.loading && !loaded()}><p role="status">Loading {props.section}…</p></Show>
    <Show when={document.error}>
      <p role="alert">Could not load {props.section}. <Button onClick={() => void refetch()}>Retry</Button></p>
    </Show>
    <Show when={loaded()}>
      <Show when={props.editable && draft() !== undefined} fallback={
        <Show when={loaded()?.text.trim()} fallback={
          <p class="room-panel-muted">No {props.section} yet. <Show when={props.editable && props.section === "instructions"}>
            <Button variant="ghost" onClick={edit}>Write instructions</Button>
          </Show></p>
        }>
          <Show when={props.section === "instructions"} fallback={<Notes text={loaded()!.text} />}>
            <AssistantText class="markdown-content" text={(expanded() ? lines() : lines().slice(0, 4)).join("\n")} />
            <Show when={lines().length > 4}>
              <Button variant="ghost" aria-expanded={expanded()} onClick={() => setExpanded(!expanded())}>
                {expanded() ? "Show less" : "Show all"}
              </Button>
            </Show>
          </Show>
        </Show>
      }>
        <textarea aria-label={title} value={draft() ?? ""} rows={5} disabled={saving()}
          onInput={(event) => setDraft(event.currentTarget.value)}
          ref={(element) => queueMicrotask(() => { if (element.isConnected) element.focus(); })} />
        <Show when={props.section === "instructions"}>
          <p class="room-panel-muted">Agents pick up changes on their next reply. A run already going keeps the old version.</p>
        </Show>
        <Show when={error()}><p role="alert">{error()}</p></Show>
        <div class="room-panel-actions">
          <Button disabled={saving()} onClick={() => { setError(""); setDraft(undefined); }}>Cancel</Button>
          <Button variant="primary" loading={saving()} disabled={saving()} onClick={() => void save()}>Save</Button>
        </div>
      </Show>
    </Show>
  </Group>;
}

export function RoomPanel(props: {
  room: RoomRef;
  detail: RoomDetail;
  viewerId?: string;
  multiUser: boolean;
  status: Pick<FeedWindow, "roomRuns" | "roomQueued">;
  initialSection?: "instructions" | "files";
  files?: RoomFileData;
  filesLoading: boolean;
  filesError: boolean;
  onRefresh: (afterLeaving?: boolean) => Promise<boolean>;
  onRefreshFiles: () => void;
  onUpload: () => void;
  onShare: () => void;
  onClose: () => void;
  onExit: () => void;
}) {
  const [agents, { refetch: refreshAgents }] = createResource(() => props.detail.role === "owner", fetchAgents);
  const [agentId, setAgentId] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [fileError, setFileError] = createSignal("");
  const [confirm, setConfirm] = createSignal(false);
  const [confirmError, setConfirmError] = createSignal("");
  const owner = () => props.detail.role === "owner";
  const editable = () => props.detail.role !== "read";
  const personal = () => props.detail.shares.some((share) => share.kind === "user" && share.id === props.viewerId);
  const general = () => props.detail.shares.some((share) => share.kind === "all");
  const availableAgents = () => (agents.error ? [] : agents.latest ?? []).flatMap((agent) => {
    const id = rawAgentId(agent.id, agent.gateway);
    return agent.gateway === props.room.gateway && !props.detail.agents.some((item) => item.id === id)
      ? [{ id, name: agent.name }] : [];
  });
  const accessLabel = (id: string) => {
    if (id === props.detail.ownerUserId) return "Owner";
    return props.detail.shares.some((share) => share.mode === "write" && (share.kind === "all" || share.id === id))
      ? "Can edit" : "Can chat";
  };
  const people = () => [props.detail.people.find((person) => person.id === props.detail.ownerUserId) ?? props.detail.owner,
    ...props.detail.people.filter((person) => person.id !== props.detail.ownerUserId)];
  const agentStatus = (id: string) => props.status.roomRuns?.some(({ agentId }) => agentId === id) ? "Working"
    : props.status.roomQueued?.some(({ agentId }) => agentId === id) ? "Received" : "Free";
  async function updateAgent(id: string, add: boolean) {
    if (!id || busy()) return;
    setError("");
    setBusy(true);
    try {
      await (add ? addRoomAgent : removeRoomAgent)(props.room, id);
      setAgentId("");
      await props.onRefresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update agents.");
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

  let filesGroup!: HTMLDivElement;
  let close!: HTMLButtonElement;
  queueMicrotask(() => {
    if (props.initialSection === "files") filesGroup?.scrollIntoView?.({ block: "nearest" });
    if (props.initialSection !== "instructions" && window.innerWidth <= 768) close?.focus();
  });
  return <>
    <header class="room-panel-header">
      <h2>Room</h2>
      <Button ref={close} variant="ghost" aria-label="Close room panel" onClick={props.onClose}>
        <i class="fa-solid fa-xmark" aria-hidden="true" />
      </Button>
    </header>
    <div class="room-panel-body">
      <Show when={props.multiUser}>
        <Group title="People" action={<Show when={owner()}><Button variant="ghost" onClick={props.onShare}>Share</Button></Show>}>
          <ul class="room-panel-list">
            <For each={people()}>{(person) => <li>
              <UserAvatar name={person.name} image={person.image} class="room-person-avatar" />
              <span>{person.name}</span><small>{accessLabel(person.id)}</small>
            </li>}</For>
            <Show when={general()}><li><span>Everyone on the platform</span>
              <small>{props.detail.shares.find((share) => share.kind === "all")?.mode === "write" ? "Can edit" : "Can chat"}</small></li></Show>
          </ul>
        </Group>
      </Show>
      <Group title="Agents">
        <ul class="room-panel-list">
          <For each={props.detail.agents} fallback={<li class="room-panel-muted">No agents yet.</li>}>{(agent) => <li>
            <span>{agent.name}</span><small>{agentStatus(agent.id)}</small>
            <Show when={owner()}>
              <Button variant="ghost" aria-label={"Remove " + agent.name} disabled={busy()} onClick={() => void updateAgent(agent.id, false)}>
                <i class="fa-solid fa-xmark" aria-hidden="true" />
              </Button>
            </Show>
          </li>}</For>
        </ul>
        <Show when={owner()}>
          <Show when={availableAgents().length}>
            <div class="room-panel-actions">
              <select aria-label="Agent to add" value={agentId()} disabled={busy()} onChange={(event) => setAgentId(event.currentTarget.value)}>
                <option value="">Select an agent</option>
                <For each={availableAgents()}>{(agent) => <option value={agent.id}>{agent.name}</option>}</For>
              </select>
              <Button disabled={busy() || !agentId()} onClick={() => void updateAgent(agentId(), true)}>Add agent</Button>
            </div>
          </Show>
          <Show when={agents.error}><p role="alert">Could not load available agents. <Button onClick={() => void refreshAgents()}>Retry</Button></p></Show>
          <Show when={error()}><p role="alert">{error()}</p></Show>
        </Show>
      </Group>
      <RoomText room={props.room} section="instructions" editable={editable()} editInitially={props.initialSection === "instructions"} />
      <div ref={filesGroup}>
        <Group title="Files" action={<Button variant="ghost" onClick={props.onUpload}>Upload files</Button>}>
          <Show when={props.filesLoading && !props.files}><p role="status">Loading files…</p></Show>
          <Show when={fileError()}><p role="alert">{fileError()}</p></Show>
          <Show when={props.filesError}><p role="alert">Could not load files. <Button onClick={props.onRefreshFiles}>Retry</Button></p></Show>
          <Show when={props.files}>
            <ul class="room-panel-list">
              <For each={props.files?.items} fallback={<li class="room-panel-muted">No files yet.</li>}>{(file) => <li>
                <a href={roomFileHref(props.room, file.id)} download={file.name}>{file.name}</a>
                <Button variant="ghost" aria-label={"Delete " + file.name} onClick={async (event) => {
                  const button = event.currentTarget;
                  button.disabled = true;
                  setFileError("");
                  try { await deleteRoomFile(props.room, file.id); props.onRefreshFiles(); }
                  catch (reason) { setFileError(reason instanceof Error ? reason.message : "Could not delete the file."); }
                  finally { button.disabled = false; }
                }}><i class="fa-solid fa-trash-can" aria-hidden="true" /></Button>
              </li>}</For>
            </ul>
          </Show>
        </Group>
      </div>
      <RoomText room={props.room} section="notes" editable={editable()} />
      <Show when={owner() || personal()}>
        <footer class="room-panel-footer">
          <Button variant="ghost" onClick={() => { setConfirmError(""); setConfirm(true); }}>
            {owner() ? "Delete room" : "Leave room"}
          </Button>
        </footer>
      </Show>
    </div>
    <Show when={confirm()}>
      <ConfirmDialog title={owner() ? "Delete room?" : "Leave room?"}
        description={owner() ? "This deletes the room and its shared history." : general()
          ? "You will keep access through Everyone on the platform." : "You will lose access to this room."}
        confirmLabel={owner() ? "Delete room" : "Leave room"} danger={owner()}
        onCancel={() => setConfirm(false)} onConfirm={exit} error={confirmError()} />
    </Show>
  </>;
}
