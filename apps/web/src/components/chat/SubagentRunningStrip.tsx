import { createEffect, createUniqueId, For, onCleanup, Show, createSignal } from "solid-js";
import { ThreadWorking } from "./ThreadWorking";
import { subagentElapsed, type ChatSubagents } from "./chat-subagents";

export function SubagentRunningStrip(props: { chat: ChatSubagents; onShow: (toolCallId: string) => void }) {
  const [open, setOpen] = createSignal(false);
  const runs = () => props.chat.background();
  const single = () => runs().length === 1 ? runs()[0] : undefined;
  const popover = createUniqueId();
  let wrap: HTMLDivElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  function show(toolCallId: string) {
    setOpen(false);
    trigger?.focus();
    props.onShow(toolCallId);
  }
  createEffect(() => {
    if (runs().length < 2) setOpen(false);
  });
  createEffect(() => {
    if (!open()) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrap?.contains(event.target)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
      trigger?.focus();
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    onCleanup(() => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    });
  });
  const elapsed = (startedAt: string) => subagentElapsed(Date.parse(startedAt), props.chat.now());

  return <Show when={runs().length}>
    <div ref={wrap} class="subagent-strip-wrap">
      <div class="subagent-strip">
        <ThreadWorking decorative />
        <Show when={single()} fallback={<span><b>{runs().length} subagents</b> running</span>}>{(run) => <>
          <span class="subagent-strip-label"><b>{run().label}</b> running</span>
          <span class="subagent-elapsed">{elapsed(run().startedAt)}</span>
        </>}</Show>
        <button ref={trigger} type="button" class="feed-event-link"
          aria-expanded={runs().length > 1 ? open() : undefined} aria-controls={open() ? popover : undefined}
          onClick={() => {
            const id = single()?.toolCallId;
            if (id) show(id);
            else setOpen(!open());
          }}>{open() ? "Hide" : "Show"}</button>
      </div>
      <Show when={open()}>
        <div id={popover} class="subagent-strip-popover" role="dialog" aria-label="Running subagents">
          <ul><For each={runs()}>{(run) =>
            <li><button type="button" class="subagent-strip-run" onClick={() => run.toolCallId && show(run.toolCallId)}>
              <ThreadWorking decorative /><b>{run.label}</b>{" "}
              <span class="subagent-strip-gist">{run.updates?.at(-1)?.text ?? "Working"}</span>{" "}
              <span class="subagent-elapsed">{elapsed(run.startedAt)}</span>
            </button></li>
          }</For></ul>
        </div>
      </Show>
    </div>
  </Show>;
}
