import { createEffect, createMemo, createSignal, createUniqueId, For, Index, onCleanup, Show } from "solid-js";
import { roomMentionId, roomMentions, roomMentionTokens } from "@yoplai/shared/room-mentions";
import { roomAgentMention } from "../../api/rooms";
import type { RoomAgentProfile } from "../../lib/room-agents";
import { Button } from "../ui/Button";
import { RoomAgentAvatar } from "./RoomAgentAvatar";
import "./RoomComposer.css";

const rowHeight = 44;
const menuWidth = 300;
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

export function RoomComposer(props: {
  agents: RoomAgentProfile[];
  hasAgents?: boolean;
  registerInsert: (insert: (agent: RoomAgentProfile) => void) => void;
  registerReply?: (reply: (agent: RoomAgentProfile) => void) => void;
  onSend: (text: string, clientSendId: string) => Promise<void>;
  /** Without it the composer offers no attach button (threads take no attachments). */
  onAttach?: () => void;
  uploading: boolean;
  roomName: string;
  placeholder?: string;
  /** Unsent text to start with, and a way to keep it when the view switches to another thread. */
  initialText?: string;
  onTextChange?: (text: string) => void;
  onAddAgent?: () => void;
}) {
  let textarea!: HTMLTextAreaElement;
  let field!: HTMLDivElement;
  let mirror: HTMLDivElement | undefined;
  let pill!: HTMLDivElement;
  let list: HTMLDivElement | undefined;
  let measure!: HTMLSpanElement;
  const listId = createUniqueId();
  const [message, setMessage] = createSignal(props.initialText ?? "");
  createEffect(() => props.onTextChange?.(message()));
  const [composing, setComposing] = createSignal(false);
  const [freshMention, setFreshMention] = createSignal("");
  const [cursor, setCursor] = createSignal(0);
  const [picking, setPicking] = createSignal(false);
  const [highlighted, setHighlighted] = createSignal(0);
  const [sending, setSending] = createSignal(false);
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
  let attempt: { text: string; id: string } | undefined;
  const token = () => message().slice(0, cursor()).match(/(?<!\w)@([A-Za-z0-9_-]*)$/);
  const query = () => token()?.[1] ?? "";
  const options = createMemo(() => {
    const typed = query().toLowerCase();
    return props.agents.map((agent) => ({ agent, rank: rank(agent, typed) })).filter((item) => item.rank >= 0)
      .sort((a, b) => a.rank - b.rank).map((item) => item.agent);
  });
  const open = () => picking() && !!token() && props.agents.length > 0;
  const active = () => options()[highlighted()];
  const optionId = (agent: RoomAgentProfile) => `${listId}-${agent.id}`;
  createEffect(() => { query(); setHighlighted(0); });
  createEffect(() => {
    const top = highlighted() * rowHeight;
    if (list && open() && (top < list.scrollTop || top + rowHeight > list.scrollTop + list.clientHeight)) list.scrollTop = Math.min(top, Math.max(0, top + rowHeight - list.clientHeight));
  });

  function menuLeft() {
    const match = token();
    if (!match || window.innerWidth <= 720) return 0;
    measure.textContent = message().slice(0, match.index).split("\n").pop() ?? "";
    const left = field.offsetLeft + measure.offsetWidth - textarea.scrollLeft;
    return Math.max(0, Math.min(left, pill.clientWidth - menuWidth));
  }

  function place(start: number, end: number, text: string, caret = start + text.length) {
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
    place(match.index ?? 0, cursor() + (message().slice(cursor()).match(/^[A-Za-z0-9_-]*/)?.[0].length ?? 0), `@${roomAgentMention(agent)} `);
  }
  function insert(agent: RoomAgentProfile) {
    const start = textarea.selectionStart;
    const prefix = message().slice(0, start);
    place(start, textarea.selectionEnd, (prefix && !/\s$/.test(prefix) ? " " : "") + `@${roomAgentMention(agent)} `);
  }
  props.registerInsert(insert);
  props.registerReply?.((agent) => {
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
    if (!text || sending() || !canSend()) return;
    if (attempt?.text !== text) attempt = { text, id: crypto.randomUUID() };
    setSending(true);
    setError("");
    try {
      await props.onSend(text, attempt.id);
      if (message().trim() === text) setMessage("");
      setPicking(false);
      attempt = undefined;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not send message.");
    } finally { setSending(false); }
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
      <div class="room-comp" ref={pill}>
        <span class="room-comp-measure" ref={measure} aria-hidden="true" />
        <Show when={open()}>
          <div ref={list} id={listId} class="room-comp-menu" role="listbox" aria-label="Agents in this room"
            onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()}
            style={{ left: menuLeft() + "px" }}>
            <For each={options()} fallback={<div class="room-comp-empty">No agent named "{query()}" in this room</div>}>{(agent, index) =>
              <div id={optionId(agent)} role="option" class="room-comp-opt" aria-selected={index() === highlighted()}
                classList={{ on: index() === highlighted() }}
                onMouseEnter={() => setHighlighted(index())}
                onClick={() => accept(agent)}>
                <RoomAgentAvatar agent={agent} size={28} />
                <span class="room-comp-opt-text">
                  <span class="room-comp-opt-name"><Name text={agent.name} typed={query()} /></span>
                  <Show when={agent.role}><span class="room-comp-opt-role">{agent.role}</span></Show>
                </span>
                <Show when={index() === highlighted()}><kbd>Tab</kbd></Show>
              </div>
            }</For>
          </div>
        </Show>
        <Show when={props.onAttach}>
          <button type="button" class="room-comp-icon" aria-label="Attach files" onClick={props.onAttach} disabled={props.uploading}>
            <i class="fa-solid fa-paperclip" aria-hidden="true" />
          </button>
        </Show>
        <div class="room-comp-field" ref={field} classList={{ "room-comp-painted": paintingMentions() }}>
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
          <textarea ref={textarea} aria-label="Message" placeholder={props.placeholder ?? `Message ${props.roomName}`} rows={1} value={message()}
            role="combobox" aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={open()} aria-controls={open() ? listId : undefined}
            aria-activedescendant={open() && active() ? optionId(active()!) : undefined}
            onInput={(event) => {
              const text = event.currentTarget.value;
              if (!text.startsWith(freshMention() + " ")) setFreshMention("");
              setMessage(text);
              sync(event.currentTarget);
            }}
            onScroll={syncMirror}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onClick={(event) => sync(event.currentTarget)}
            onKeyUp={(event) => { if (!passiveKeys.has(event.key)) sync(event.currentTarget); }}
            onBlur={() => setPicking(false)}
            onKeyDown={keydown} />
        </div>
        <button type="submit" class="room-comp-icon" aria-label="Send" disabled={!message().trim() || sending()}>
          <i class={sending() ? "fa-solid fa-spinner fa-spin" : "fa-solid fa-arrow-right"} aria-hidden="true" />
        </button>
      </div>
      <Show when={props.agents.length}>
        <p class="room-comp-hint">Agents only reply when you @mention them. Everything else is context they read.</p>
      </Show>
    </Show>
    <Show when={props.uploading}><p class="room-comp-note" role="status">Uploading files…</p></Show>
    <Show when={error()}><p class="room-comp-note room-comp-error" role="alert">{error()}</p></Show>
  </form>;
}
