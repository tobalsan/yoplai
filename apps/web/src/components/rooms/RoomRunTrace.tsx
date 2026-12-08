import { For, Index, Show, createSignal, onCleanup } from "solid-js";
import type { FeedPart, FeedToolCall } from "@yoplai/shared/types";
import { registerNova } from "../../lib/nova";
import { AssistantText } from "../chat/ChatBlocks";

/** `parts` (CLI runtimes) carries thinking, narration and calls in arrival order; without it the buckets render. */
export type Round = { reasoning: string[]; toolCalls: FeedToolCall[]; live: boolean; parts?: FeedPart[] };

/** One short line for a tool call's arguments: the first string value, else truncated JSON. */
export function argumentSummary(args: unknown) {
  if (args === undefined || args === null) return "";
  if (typeof args === "string") return args;
  if (typeof args === "object" && Object.keys(args).length === 0) return "";
  const first = typeof args === "object" ? Object.values(args).find((value) => typeof value === "string") : undefined;
  const text = typeof first === "string" ? first : JSON.stringify(args);
  return text.length > 120 ? text.slice(0, 120) + "…" : text;
}

/** One short line for a tool result: item counts for lists, compact JSON otherwise, raw text if not JSON. */
export function resultSummary(text: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return text; }
  const items = Array.isArray(parsed) ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items) ? (parsed as { items: unknown[] }).items
    : undefined;
  if (items) return `${items.length} ${items.length === 1 ? "item" : "items"}`;
  const compact = JSON.stringify(parsed) ?? text;
  return compact.length > 120 ? compact.slice(0, 120) + "…" : compact;
}

function ToolResult(props: { text: string }) {
  const [open, setOpen] = createSignal(false);
  return <button type="button" class="room-step-out" aria-expanded={open()} onClick={() => setOpen(!open())}>
    {open() ? props.text : resultSummary(props.text)}
  </button>;
}

function NovaIcon() {
  let host!: HTMLSpanElement;
  return <span ref={host} class="room-step-icon"><canvas ref={(element) => onCleanup(registerNova(element, host))} /></span>;
}

function ReasoningStep(props: { text: string; live: boolean }) {
  return <div class="room-step" classList={{ live: props.live }}>
    <span class="room-step-icon"><i class="fa-regular fa-lightbulb" aria-hidden="true" /></span>
    <div class="room-step-label"><span class="room-step-kind">Reasoning</span></div>
    <p class="room-step-text">{props.text}</p>
  </div>;
}

function ToolStep(props: { call: FeedToolCall }) {
  return <div class="room-step" classList={{ live: props.call.status === "running" }}>
    <Show when={props.call.status === "running"} fallback={
      <span class="room-step-icon"><i classList={{ "fa-solid": true, "fa-check": !props.call.isError, "fa-xmark": props.call.isError, ok: !props.call.isError, bad: props.call.isError }} aria-hidden="true" /></span>}>
      <NovaIcon />
    </Show>
    <div class="room-step-label"><code>{props.call.name}</code><span class="room-step-arg">{argumentSummary(props.call.arguments)}</span></div>
    <Show when={props.call.result?.text}>{(text) => <ToolResult text={text()} />}</Show>
  </div>;
}

/** A flat trace of a run: reasoning and tool calls per round, then the reply text. */
export function RoomRunTrace(props: { rounds: Round[]; answer: string }) {
  return <div class="room-trace">
    <For each={props.rounds}>{(round) => <>
      <Show when={round.parts} fallback={<>
        <Index each={round.reasoning}>{(text, index) =>
          <ReasoningStep text={text()} live={round.live && index === round.reasoning.length - 1 && !round.toolCalls.length} />}
        </Index>
        <Index each={round.toolCalls}>{(call) => <ToolStep call={call()} />}</Index>
      </>}>{(parts) =>
        <Index each={parts()}>{(part, index) => <>
          <Show when={part().type === "thinking"}>
            <ReasoningStep text={(part() as Extract<FeedPart, { type: "thinking" }>).thinking} live={round.live && index === parts().length - 1} />
          </Show>
          <Show when={part().type === "tool"}><ToolStep call={(part() as Extract<FeedPart, { type: "tool" }>).call} /></Show>
          <Show when={part().type === "text"}>
            <div class="room-step">
              <span class="room-step-icon"><i class="fa-regular fa-comment" aria-hidden="true" /></span>
              <AssistantText class="room-step-narration markdown-content" text={(part() as Extract<FeedPart, { type: "text" }>).text} />
            </div>
          </Show>
        </>}</Index>
      }</Show>
    </>}</For>
    <Show when={props.answer}><AssistantText class="room-trace-answer markdown-content" text={props.answer} options={{ copyCode: true }} /></Show>
  </div>;
}
