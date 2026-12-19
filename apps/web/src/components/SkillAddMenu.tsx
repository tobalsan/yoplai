import { Icon } from "./ui/Icon";
import { For, Show, createEffect, createSignal, onCleanup, onMount, type Accessor } from "solid-js";
import type { SkillAddAction } from "../lib/skills-sidebar";
import "./SkillsSidebar.css";

export function createSkillAddMenu(action: Accessor<SkillAddAction | undefined>, hidden = () => false) {
  const [anchor, setAnchor] = createSignal<HTMLButtonElement>();
  const close = () => setAnchor(undefined);
  const disabled = () => hidden() || (action()?.disabled ?? true);
  createEffect(() => { if (disabled()) close(); });
  return {
    anchor,
    disabled,
    busy: () => action()?.busy || undefined,
    toggle: (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
      if (!disabled()) setAnchor(anchor() ? undefined : event.currentTarget);
    },
    menu: () => <Show when={anchor()} keyed>{(trigger) =>
      <SkillAddMenu trigger={trigger} close={close} action={action} />}</Show>,
  };
}

function SkillAddMenu(props: {
  trigger: HTMLButtonElement;
  close: () => void;
  action: Accessor<SkillAddAction | undefined>;
}) {
  let menu!: HTMLDivElement;
  const buttons = () => Array.from(menu.querySelectorAll("button"));
  const closeAndFocus = () => { props.close(); props.trigger.focus(); };
  onMount(() => {
    const anchor = props.trigger.getBoundingClientRect();
    menu.style.top = `${anchor.bottom + 6}px`;
    menu.style.left = `${Math.max(8, Math.min(anchor.right - 260, window.innerWidth - 268))}px`;
    menu.showPopover?.();
    buttons()[0]?.focus();
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !menu.contains(target) && !props.trigger.contains(target)) props.close();
    };
    document.addEventListener("pointerdown", dismissOutside);
    window.addEventListener("resize", props.close);
    onCleanup(() => {
      document.removeEventListener("pointerdown", dismissOutside);
      window.removeEventListener("resize", props.close);
    });
  });
  return <div ref={menu} class="skills-add" popover="manual" role="menu" aria-label="Add skill" onKeyDown={(event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      closeAndFocus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const items = buttons();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const current = items.findIndex((item) => item === document.activeElement);
      items[(current + step + items.length) % items.length]?.focus();
    } else if (event.key === "Tab") props.close();
  }}>
    <For each={props.action()?.items}>{(item) =>
      <button type="button" role="menuitem" onClick={() => {
        if (props.action()?.disabled !== false) return;
        closeAndFocus();
        item.run();
      }}><Icon name={item.icon} aria-hidden="true" />{item.label}</button>}
    </For>
  </div>;
}
