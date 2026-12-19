import { createEffect, createMemo, createSignal, createUniqueId, For, Index, onCleanup, Show } from "solid-js";
import { roomMentionId, roomMentions, roomMentionTokens } from "@mage/shared/room-mentions";
import { roomAgentMention } from "../../api/rooms";
import type { RoomAgentProfile } from "../../lib/room-agents";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { RoomAgentAvatar } from "./RoomAgentAvatar";
import { FILE_INPUT_ACCEPT } from "../../lib/attachments";
import type { createChatAttachmentRuntime, PendingFile } from "../../lib/chat-runtime";
import { ComposerAttachmentNotices } from "../chat/PendingAttachments";
import { ComposerSend, ComposerSurface } from "../chat/ComposerSurface";
import { ThreadWorking } from "../chat/ThreadWorking";
import type { createFileDrop } from "../chat/file-drop";
import "./RoomComposer.css";

const rowHeight = 46;
const passiveKeys = new Set(["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape", "Shift", "Control", "Alt", "Meta"]);

function rank(agent: RoomAgentProfile, query: string) {
  const id = roomAgentMention(agent).toLowerCase();
  const name = agent.name.toLowerCase();
  return id.startsWith(query) || name.startsWith(query) ? 0 : id.includes(query) || name.includes(query) ? 1 : -1;
}

function Name(props: { text: string; typed: string }) {
  const at = () => props.typed ? props.text.toLowerCase().indexOf(props.typed.toLowerCase()) : -1;
  return <Show when={at() >= 0} fallback={props.text}>
    {props.text.slice(0, at())}<b>{props.text.slice(at(), at() + props.typed.length)}</b>{props.text.slice(at() + props.typed.length)}
  </Show>;
}

export function createRoomDraft() {
  const [text, setText] = createSignal("");
  const draft: { text: typeof text; setText: typeof setText; attempt?: { text: string; fileKey: string; id: string } } = { text, setText };
  return draft;
}

export function RoomComposer(props: {
  agents: RoomAgentProfile[];
  workingAgentIds?: readonly string[];
  hasAgents?: boolean;
  registerInsert: (insert: (agent: RoomAgentProfile) => void) => void;
  registerReply?: (reply: (agent: RoomAgentProfile) => void) => void;
  onSend: (text: string, clientSendId: string, files: PendingFile[]) => Promise<void>;
  files: ReturnType<typeof createChatAttachmentRuntime>;
  drop?: ReturnType<typeof createFileDrop>;
  roomName: string;
  placeholder?: string;
  showMentionButton?: boolean;
  draft?: ReturnType<typeof createRoomDraft>;
  onAddAgent?: () => void;
}) {
  const attachments = props.files;
  let fileInput!: HTMLInputElement;
  let textarea!: HTMLTextAreaElement;
  let mirror: HTMLDivElement | undefined;
  let list: HTMLDivElement | undefined;
  const listId = createUniqueId();
  const unsent = props.draft ?? createRoomDraft();
  const { text: message, setText: setMessage } = unsent;
  const [composing, setComposing] = createSignal(false);
  const [freshMention, setFreshMention] = createSignal("");
  const [cursor, setCursor] = createSignal(0);
  const [picking, setPicking] = createSignal(false);
  const [highlighted, setHighlighted] = createSignal(0);
  const sending = () => attachments.uploadingFiles();
  const uploading = () => sending() && attachments.pendingFiles().length > 0;
  const [error, setError] = createSignal("");
  const canSend = () => props.agents.length > 0 || props.hasAgents === true;
  const agentIds = createMemo(() => props.agents.map((agent) => agent.id));
  const draft = createMemo(() => {
    const text = message();
    let end = 0;
    const mentions = roomMentionTokens(text, agentIds()).map(({ agentId, index }) => {
      const before = text.slice(end, index);
      end = index + 1 + roomMentionId(agentId).length;
      return { before, text: text.slice(index, end) };
    });
    return { mentions, tail: text.slice(end) };
  });
  const paintingMentions = () => draft().mentions.length > 0 && !composing();
  const token = () => message().slice(0, cursor()).match(/(?<!\w)@([A-Za-z0-9_-]*)$/);
  const query = () => token()?.[1] ?? "";
  const options = createMemo(() => {
    const typed = query().toLowerCase();
    return props.agents.map((agent) => ({ agent, rank: rank(agent, typed) })).filter((item) => item.rank >= 0)
      .sort((a, b) => a.rank - b.rank).map((item) => item.agent);
  });
  const open = () => !uploading() && picking() && !!token() && props.agents.length > 0;
  const active = () => options()[highlighted()];
  const optionId = (agent: RoomAgentProfile) => `${listId}-${agent.id}`;
  createEffect(() => { query(); setHighlighted(0); });
  createEffect(() => {
    const top = highlighted() * rowHeight;
    if (list && open() && (top < list.scrollTop || top + rowHeight > list.scrollTop + list.clientHeight)) list.scrollTop = Math.min(top, Math.max(0, top + rowHeight - list.clientHeight));
  });

  function place(start: number, end: number, text: string, caret = start + text.length) {
    if (uploading()) return;
    setMessage(message().slice(0, start) + text + message().slice(end));
    setCursor(caret);
    setPicking(false);
    textarea.value = message();
    textarea.focus();
    textarea.setSelectionRange(caret, caret);
    syncMirror();
  }
  function accept(agent: RoomAgentProfile) {
    const match = token();
    if (!match) return;
    const end = cursor() + (message().slice(cursor()).match(/^[A-Za-z0-9_-]*/)?.[0].length ?? 0);
    const existingSpace = props.showMentionButton && message()[end] === " ";
    place(match.index ?? 0, existingSpace ? end + 1 : end, `@${roomAgentMention(agent)} `);
  }
  function openMentionPicker() {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const prefix = start && !/\s/.test(message()[start - 1]) ? " @" : "@";
    const separator = /^[A-Za-z0-9_-]/.test(message().slice(end)) ? " " : "";
    place(start, end, prefix + separator, start + prefix.length);
    setPicking(true);
  }
  function insert(agent: RoomAgentProfile) {
    const start = textarea.selectionStart;
    const prefix = message().slice(0, start);
    place(start, textarea.selectionEnd, (prefix && !/\s$/.test(prefix) ? " " : "") + `@${roomAgentMention(agent)} `);
  }
  props.registerInsert(insert);
  props.registerReply?.((agent) => {
    if (uploading()) return;
    if (roomMentions(message(), agentIds()).includes(agent.id)) {
      textarea.focus();
      return;
    }
    const prefix = `@${roomAgentMention(agent)} `;
    place(0, 0, prefix, prefix.length + message().length);
    if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) setFreshMention(prefix.trimEnd());
  });

  function syncMirror() {
    if (!mirror) return;
    mirror.style.setProperty("--scrollbar-width", `${textarea.offsetWidth - textarea.clientWidth}px`);
    mirror.scrollTop = textarea.scrollTop;
    mirror.scrollLeft = textarea.scrollLeft;
  }
  createEffect(() => { draft(); syncMirror(); });
  createEffect(() => {
    if (!canSend() || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncMirror);
    observer.observe(textarea);
    onCleanup(() => observer.disconnect());
  });

  function sync(el: HTMLTextAreaElement) {
    setCursor(el.selectionStart);
    setPicking(true);
  }

  async function send(event: SubmitEvent) {
    event.preventDefault();
    const text = message().trim();
    const files = attachments.pendingFiles();
    if ((!text && !files.length) || sending() || !canSend()) return;
    const fileKey = files.map(({ id }) => id).join(",");
    const previous = unsent.attempt;
    const attempt = previous?.text === text && previous.fileKey === fileKey ? previous : { text, fileKey, id: crypto.randomUUID() };
    unsent.attempt = attempt;
    attachments.setUploadingFiles(true);
    attachments.setUploadError("");
    setError("");
    try {
      await props.onSend(text || "Attached file(s).", attempt.id, files);
      attachments.clearFiles();
      if (message().trim() === text) setMessage("");
      setPicking(false);
      unsent.attempt = undefined;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not send message.");
    } finally { attachments.setUploadingFiles(false); }
  }

  function keydown(event: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) {
    if (event.isComposing) return;
    if (open()) {
      const count = options().length;
      if (event.key === "Escape") { event.preventDefault(); setPicking(false); return; }
      if (count && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        setHighlighted((index) => (index + (event.key === "ArrowDown" ? 1 : count - 1)) % count);
        return;
      }
      const agent = active();
      if (agent && (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey))) {
        event.preventDefault();
        accept(agent);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  return <form class="room-comp-wrap" onSubmit={send}>
    <Show when={canSend()} fallback={
      <Show when={props.onAddAgent} fallback={<p class="room-comp-note">Add an agent to start</p>}>
        <Button onClick={props.onAddAgent}>Add an agent to start</Button>
      </Show>
    }>
      <ComposerAttachmentNotices drop={props.drop?.isFileDragActive()} error={error() || attachments.uploadError()} />
      <input type="file" ref={fileInput} hidden multiple accept={FILE_INPUT_ACCEPT} aria-label="Choose attachments"
        disabled={sending()} onChange={(event) => {
          if (!sending() && event.currentTarget.files?.length) attachments.attachFiles(event.currentTarget.files);
          event.currentTarget.value = "";
        }} />
      <ComposerSurface files={attachments}
        attachDisabled={sending()} onAttach={() => fileInput.click()}
        tools={<Show when={props.showMentionButton && props.agents.length > 0}>
          <Button variant="ghost" classList={{ "pill-btn": true }} aria-label="Mention an agent" disabled={sending()} onClick={openMentionPicker}>
            <Icon name="at-sign" aria-hidden="true" />
          </Button>
        </Show>}
        actions={<ComposerSend type="submit" label="Send" disabled={sending() || (!message().trim() && !attachments.pendingFiles().length)} />}
      >
        <Show when={open()}>
          <div class="room-comp-menu" onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()}>
            <div ref={list} id={listId} class="room-comp-options" role="listbox" aria-label="Agents in this room">
              <For each={options()} fallback={<div class="room-comp-empty">No agent named "{query()}" in this room</div>}>{(agent, index) =>
                <div id={optionId(agent)} role="option" class="room-comp-opt" aria-selected={index() === highlighted()}
                  classList={{ on: index() === highlighted() }}
                  onMouseEnter={() => setHighlighted(index())}
                  onClick={() => accept(agent)}>
                  <RoomAgentAvatar agent={agent} size={24} />
                  <span class="room-comp-opt-text">
                    <span class="room-comp-opt-name"><Name text={agent.name} typed={query()} /></span>
                    <Show when={agent.role}><span class="room-comp-opt-role">{agent.role}</span></Show>
                  </span>
                  <Show when={props.workingAgentIds?.includes(agent.id)}>
                    <span class="room-comp-opt-status"><ThreadWorking decorative />Working</span>
                  </Show>
                </div>
              }</For>
            </div>
            <div class="room-comp-keys">↑↓ to choose · Enter to insert · Esc to close</div>
          </div>
        </Show>
        <div class="room-comp-field" classList={{ "room-comp-painted": paintingMentions() }}>
          <Show when={draft().mentions.length > 0}>
            <div class="room-comp-mirror" ref={mirror} aria-hidden="true">
              <Index each={draft().mentions}>{(mention, index) => <>
                {mention().before}<span class="room-comp-mention"
                  classList={{ "room-comp-mention-fresh": index === 0 && !mention().before && mention().text === freshMention() }}
                  onAnimationEnd={() => setFreshMention("")}>
                  <span class="room-comp-mention-at">@</span>{mention().text.slice(1)}
                </span>
              </>}</Index>{draft().tail}
            </div>
          </Show>
          <textarea ref={textarea} class="input" readOnly={uploading()} aria-label="Message" placeholder={props.placeholder ?? `Message ${props.roomName}`} rows={1} value={message()}
            role="combobox" aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={open()} aria-controls={open() ? listId : undefined}
            aria-activedescendant={open() && active() ? optionId(active()!) : undefined}
            onInput={(event) => {
              const text = event.currentTarget.value;
              if (!text.startsWith(freshMention() + " ")) setFreshMention("");
              setMessage(text);
              sync(event.currentTarget);
            }}
            onPaste={(event) => {
              const files = event.clipboardData?.files;
              if (!files?.length) return;
              event.preventDefault();
              if (!sending()) attachments.attachFiles(files);
            }}
            onScroll={syncMirror}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onClick={(event) => sync(event.currentTarget)}
            onKeyUp={(event) => { if (!passiveKeys.has(event.key)) sync(event.currentTarget); }}
            onBlur={() => setPicking(false)}
            onKeyDown={keydown} />
        </div>
      </ComposerSurface>
      <Show when={props.agents.length}>
        <p class="room-comp-hint">Agents only reply when you @mention them. Everything else is context they read.</p>
      </Show>
    </Show>
  </form>;
}
