import { children, createEffect, createSignal, onCleanup, onMount, Show, type Accessor, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import "./Tooltip.css";

let dismissActive: (() => void) | undefined;

/** Attaches to a single HTML trigger without wrapping it. */
export function Tooltip(props: {
  label: string;
  detail?: string;
  warning?: string;
  shortcut?: string;
  placement?: "bottom" | "right";
  disabled?: Accessor<boolean>;
  children: JSX.Element;
}) {
  const trigger = children(() => props.children);
  const [open, setOpen] = createSignal(false);
  const right = () => props.placement === "right";
  const close = () => {
    if (dismissActive === close) dismissActive = undefined;
    setOpen(false);
  };

  createEffect(() => { if (props.disabled?.()) close(); });

  onMount(() => {
    const element = trigger();
    if (!(element instanceof HTMLElement)) return;
    const show = () => {
      if (props.disabled?.() || dismissActive === close) return;
      dismissActive?.();
      dismissActive = close;
      setOpen(true);
    };
    const inside = (target: EventTarget | null) => target instanceof Node && element.contains(target);
    const enter = (event: PointerEvent) => {
      if (event.pointerType !== "touch" && !inside(event.relatedTarget)) show();
    };
    const leave = (event: PointerEvent) => { if (!inside(event.relatedTarget)) close(); };
    const focus = () => { if (element.matches(":focus-visible")) show(); };
    element.addEventListener("focus", focus);
    element.addEventListener("blur", close);
    element.addEventListener("click", close);
    element.addEventListener("pointerover", enter);
    element.addEventListener("pointerout", leave);
    onCleanup(() => {
      close();
      element.removeEventListener("focus", focus);
      element.removeEventListener("blur", close);
      element.removeEventListener("click", close);
      element.removeEventListener("pointerover", enter);
      element.removeEventListener("pointerout", leave);
    });
  });

  function position(bubble: HTMLDivElement) {
    onMount(() => {
      const element = trigger();
      if (!(element instanceof HTMLElement)) return;
      const update = () => {
        const bounds = element.getBoundingClientRect();
        const width = bubble.offsetWidth;
        const center = bounds.left + (bounds.width - width) / 2;
        bubble.style.left = `${right() ? bounds.right + 8 : Math.max(8, Math.min(center, document.documentElement.clientWidth - width - 8))}px`;
        bubble.style.top = `${right() ? bounds.top + bounds.height / 2 : bounds.bottom + 6}px`;
      };
      createEffect(update);
      const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
      observer?.observe(bubble);
      observer?.observe(element);
      window.addEventListener("resize", update);
      window.addEventListener("scroll", update, true);
      onCleanup(() => {
        observer?.disconnect();
        window.removeEventListener("resize", update);
        window.removeEventListener("scroll", update, true);
      });
    });
  }

  return <>
    {trigger()}
    <Show when={open() && !props.disabled?.()}>
      <Portal>
        <div ref={position} class="tooltip" classList={{ "tooltip-right": right() }} role="tooltip">
          <span>{props.label}</span>
          <Show when={props.detail}><span class="tooltip-detail">{props.detail}</span></Show>
          <Show when={props.warning}><span class="tooltip-warning">{props.warning}</span></Show>
          <Show when={props.shortcut}><kbd>{props.shortcut}</kbd></Show>
        </div>
      </Portal>
    </Show>
  </>;
}
