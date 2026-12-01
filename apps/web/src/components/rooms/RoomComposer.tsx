import { createMemo, createSignal, For, Show } from "solid-js";
import type { RoomAgent } from "../../api/rooms";
import { Button } from "../ui/Button";

export function RoomComposer(props: {
  agents: RoomAgent[];
  registerInsert: (insert: (agent: RoomAgent) => void) => void;
  onSend: (text: string, clientSendId: string) => Promise<void>;
  onAttach: () => void;
  uploading: boolean;
  roomName: string;
  onAddAgent?: () => void;
}) {
  let textarea!: HTMLTextAreaElement;
  const [message, setMessage] = createSignal("");
  const [cursor, setCursor] = createSignal(0);
  const [picking, setPicking] = createSignal(false);
  const [highlighted, setHighlighted] = createSignal(0);
  const [sending, setSending] = createSignal(false);
  const [error, setError] = createSignal("");
  let attempt: { text: string; id: string } | undefined;
  const token = () => message().slice(0, cursor()).match(/(?<!\w)@([A-Za-z0-9_-]*)$/);
  const options = createMemo(() => {
    const query = token()?.[1]?.toLowerCase();
    return !picking() || query === undefined ? [] : props.agents.filter(({ id, name }) =>
      id.toLowerCase().startsWith(query) || name.toLowerCase().startsWith(query));
  });
  function insert(agent: RoomAgent, replace = false) {
    const start = replace ? token()?.index ?? cursor() : textarea.selectionStart;
    const end = textarea.selectionEnd;
    const prefix = message().slice(0, start);
    const insertion = (prefix && !/\s$/.test(prefix) ? " " : "") + `@${agent.id} `;
    setMessage(prefix + insertion + message().slice(end));
    setPicking(false);
    textarea.focus();
    textarea.setSelectionRange(start + insertion.length, start + insertion.length);
  }
  props.registerInsert(insert);

  async function send(event: SubmitEvent) {
    event.preventDefault();
    const text = message().trim();
    if (!text || sending() || !props.agents.length) return;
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

  return <form class="room-composer" onSubmit={send}>
    <Show when={props.agents.length} fallback={
      <Show when={props.onAddAgent} fallback={<p>Add an agent to start</p>}>
        <Button onClick={props.onAddAgent}>Add an agent to start</Button>
      </Show>
    }>
      <div class="room-composer-input">
        <Button aria-label="Attach files" variant="ghost" onClick={props.onAttach} disabled={props.uploading}>
          <i class="fa-solid fa-paperclip" aria-hidden="true" />
        </Button>
        <textarea ref={textarea} aria-label="Message" placeholder={`Message ${props.roomName}`} rows={1} value={message()}
          onInput={(event) => {
            setMessage(event.currentTarget.value);
            setCursor(event.currentTarget.selectionStart);
            setPicking(true);
            setHighlighted(0);
          }}
          onClick={(event) => {
            setCursor(event.currentTarget.selectionStart);
            setPicking(true);
            setHighlighted(0);
          }}
          onBlur={(event) => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.parentElement?.contains(event.relatedTarget)) setPicking(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setPicking(false);
            const choices = options();
            if (choices.length && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
              event.preventDefault();
              setHighlighted((index) => (index + (event.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length);
            } else if (choices.length && event.key === "Enter" && !event.shiftKey && !event.isComposing) {
              event.preventDefault();
              const agent = choices[highlighted() % choices.length];
              if (agent) insert(agent, true);
            } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }} />
        <Show when={options().length}>
          <div class="room-mention-options" role="group" aria-label="Room agents">
            <For each={options()}>{(agent, index) =>
              <button type="button" classList={{ highlighted: index() === highlighted() }} onMouseDown={(event) => event.preventDefault()}
                onClick={() => insert(agent, true)}>{agent.name}</button>
            }</For>
          </div>
        </Show>
        <Button type="submit" variant="ghost" aria-label="Send" disabled={!message().trim() || sending()} loading={sending()}>
          <i class="fa-solid fa-arrow-right" aria-hidden="true" />
        </Button>
      </div>
      <p class="room-composer-hint">Agents only reply when you @mention them. Everything else is context they read.</p>
    </Show>
    <Show when={props.uploading}><p role="status">Uploading files…</p></Show>
    <Show when={error()}><p role="alert">{error()}</p></Show>
  </form>;
}
