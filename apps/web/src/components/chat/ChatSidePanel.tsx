import { createSignal, onCleanup, onMount, type JSX } from "solid-js";

export function canSplitPanel(rowWidth: number): boolean {
  return window.innerWidth > 768 && rowWidth >= 726;
}

export function ChatSidePanel(props: { children: JSX.Element; durableShell?: boolean; phoneStage?: boolean; label?: string; defaultWidth?: number; keepConversation?: boolean }) {
  let panel!: HTMLElement;
  const [width, setWidth] = createSignal(0);
  const [overlay, setOverlay] = createSignal(false);
  const [available, setAvailable] = createSignal(0);
  const [dragging, setDragging] = createSignal(false);
  const compactSplit = () => overlay() && props.keepConversation && !props.phoneStage;
  let resized = false;
  const clamp = (value: number) => Math.max(320, Math.min(value, available() - 406));
  const initial = () => props.defaultWidth ?? (available() - 6) / 2;
  onMount(() => {
    const container = panel.parentElement!;
    function measure() {
      setAvailable(container.getBoundingClientRect().width);
      setOverlay(!canSplitPanel(available()));
      setWidth(clamp(resized ? width() : initial()));
    }
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    window.addEventListener("resize", measure);
    measure();
    onCleanup(() => { observer.disconnect(); window.removeEventListener("resize", measure); });
  });
  return <aside ref={panel} class="chat-side-panel" classList={{
    "chat-side-panel-overlay": overlay() && !compactSplit(),
    "chat-side-panel-compact-split": compactSplit(),
    "durable-side-panel": props.durableShell,
    "chat-side-panel-phone-stage": props.phoneStage,
  }} style={{ width: compactSplit() ? "calc((100% - 6px) / 2)" : `${width()}px` }} aria-label={props.label ?? "App view"} tabIndex={-1}>
    <div role="separator" aria-label="Resize app view" aria-orientation="vertical" aria-valuemin={320} aria-valuemax={Math.max(320, available() - 406)} aria-valuenow={Math.round(width())} tabIndex={0}
      class="chat-panel-resizer" classList={{ "chat-panel-resizer-dragging": dragging() }} title="Drag to resize, double-click to reset"
      onPointerDown={(event) => { setDragging(true); event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault(); }}
      onPointerMove={(event) => { if (dragging()) { resized = true; setWidth(clamp(panel.parentElement!.getBoundingClientRect().right - event.clientX)); } }}
      onPointerUp={(event) => { setDragging(false); event.currentTarget.releasePointerCapture(event.pointerId); }}
      onLostPointerCapture={() => { setDragging(false); }}
      onDblClick={() => { resized = false; setWidth(clamp(initial())); }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        resized = true;
        setWidth(clamp(width() + (event.key === "ArrowLeft" ? 20 : -20)));
      }} />
    {props.children}
  </aside>;
}
