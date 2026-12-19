import { Icon, type IconName } from "./Icon";
import { For, Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js";
import "./ActionMenu.css";

/** Closes an open popup on Escape or a press outside it. */
export function createMenuDismiss(open: () => boolean, root: () => HTMLElement | undefined, close: (restoreFocus: boolean) => void) {
  createEffect(() => {
    if (!open()) return;
    const press = (event: PointerEvent) => { if (!root()?.contains(event.target as Node)) close(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); close(true); } };
    document.addEventListener("pointerdown", press);
    document.addEventListener("keydown", key, true);
    onCleanup(() => { document.removeEventListener("pointerdown", press); document.removeEventListener("keydown", key, true); });
  });
}

type MenuItem = { label: string; icon?: IconName; danger?: boolean; checked?: boolean; disabled?: boolean; reason?: string; title?: string; onSelect: () => void };

/** A selectable action list with optional separation before destructive actions. */
export function ActionMenu(props: { label: string; class: string; trigger: JSX.Element; items: MenuItem[]; disabled?: boolean; fitViewport?: boolean; placement?: "overlap"; selection?: boolean; separateDanger?: boolean }) {
  const [open, setOpen] = createSignal(false);
  let root!: HTMLSpanElement;
  let trigger!: HTMLButtonElement;
  let list!: HTMLDivElement;
  const close = (restoreFocus: boolean) => { setOpen(false); if (restoreFocus) trigger.focus(); };
  createMenuDismiss(open, () => root, close);
  const entries = () => [...list.querySelectorAll<HTMLElement>("[role=menuitem], [role=menuitemradio]")];
  createEffect(() => {
    if (!open() || !props.fitViewport) return;
    const position = () => {
      const anchor = trigger.getBoundingClientRect();
      const gap = 4;
      const inset = 8;
      const height = list.scrollHeight + list.offsetHeight - list.clientHeight;
      const overlap = props.placement === "overlap";
      const right = anchor.right - (overlap ? inset : 0);
      const left = Math.max(inset, Math.min(right - list.offsetWidth, document.documentElement.clientWidth - list.offsetWidth - inset));
      list.style.left = `${left}px`;
      if (overlap) {
        const maxHeight = window.innerHeight - 2 * inset;
        const top = Math.max(inset, Math.min(anchor.top - 10, window.innerHeight - inset - Math.min(height, maxHeight)));
        list.style.maxHeight = `${maxHeight}px`;
        list.style.top = `${top}px`;
        return;
      }
      const below = window.innerHeight - anchor.bottom - gap - inset;
      const above = anchor.top - gap - inset;
      const upward = height > below && above > below;
      const maxHeight = Math.max(0, upward ? above : below);
      list.style.maxHeight = `${maxHeight}px`;
      list.style.top = `${upward ? anchor.top - gap - Math.min(height, maxHeight) : anchor.bottom + gap}px`;
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    onCleanup(() => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    });
  });
  function navigate(event: KeyboardEvent) {
    const items = entries();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step) { event.preventDefault(); items[(at + step + items.length) % items.length]?.focus(); }
    else if (event.key === "Tab") close(true);
  }
  return <span class="action-menu-wrap" ref={root}>
    <button ref={trigger} type="button" class={props.class} aria-label={props.label} aria-haspopup="menu" aria-expanded={open()}
      aria-description={props.selection ? props.items.find((item) => item.checked)?.label : undefined}
      disabled={props.disabled}
      onClick={() => { setOpen(!open()); if (open()) queueMicrotask(() => entries()[0]?.focus()); }}>{props.trigger}</button>
    <Show when={open()}>
      <div class="action-menu" classList={{ "action-menu--viewport": props.fitViewport, "action-menu--room-panel": props.separateDanger }} role="menu" aria-label={props.label} ref={list} onKeyDown={navigate}>
        <For each={props.items}>{(item, index) => <>
          <Show when={props.separateDanger && item.danger && index() > 0 && !props.items[index() - 1]?.danger}>
            <div class="action-menu-separator" role="separator" />
          </Show>
          <button type="button" role={props.selection && item.checked !== undefined ? "menuitemradio" : "menuitem"}
            aria-checked={props.selection ? item.checked : undefined} classList={{ "action-menu-danger-item": item.danger }}
            aria-disabled={item.disabled || undefined} aria-description={item.disabled ? item.reason : undefined}
            title={item.disabled ? item.reason : item.title}
            onClick={() => { if (!item.disabled) { close(true); item.onSelect(); } }}>
            <Show when={item.icon}>{(name) => <Icon name={name()} aria-hidden="true" />}</Show>
            <span>{item.label}</span>
            <Show when={item.checked}><Icon name="check" class="action-menu-check" aria-hidden="true" /></Show>
          </button>
        </>}</For>
      </div>
    </Show>
  </span>;
}
