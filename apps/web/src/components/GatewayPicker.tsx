import { Icon } from "./ui/Icon";
import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import "./GatewayPicker.css";

export type GatewayPickerOption = { name: string; role?: string };

/**
 * A custom list for choosing the gateway to administer: a trigger button and a listbox. Arrow keys, Home and
 * End move, Enter or Space picks, Escape and an outside click close, and focus goes back to the trigger.
 * `members` names linked gateways that are left out because you are only a member there.
 */
export function GatewayPicker(props: {
  value?: string;
  options: readonly GatewayPickerOption[];
  members?: readonly string[];
  onChange: (name: string) => void;
}) {
  const [open, setOpen] = createSignal(false);
  let root: HTMLDivElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  let list: HTMLDivElement | undefined;
  const choices = () => Array.from(list?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
  const selected = () => props.options.find((option) => option.name === props.value);

  function show(from: "selected" | "first" | "last" = "selected") {
    setOpen(true);
    queueMicrotask(() => {
      const items = choices();
      const target = from === "last" ? items.at(-1)
        : from === "first" ? items[0]
        : items.find((item) => item.getAttribute("aria-selected") === "true") ?? items[0];
      target?.focus();
    });
  }
  function close() {
    setOpen(false);
    trigger?.focus();
  }
  function pick(name: string) {
    close();
    props.onChange(name);
  }
  function move(event: KeyboardEvent, name: string) {
    const items = choices();
    const index = items.indexOf(event.currentTarget as HTMLElement);
    const next: Record<string, number> = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    };
    if (event.key in next) {
      event.preventDefault();
      items[next[event.key]]?.focus();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      pick(name);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  }

  createEffect(() => {
    if (!open()) return;
    const outside = (event: MouseEvent) => {
      if (!root?.contains(event.target as Node)) close();
    };
    document.addEventListener("click", outside);
    onCleanup(() => document.removeEventListener("click", outside));
  });

  return <div class="gateway-picker" ref={root}>
    <button ref={trigger} type="button" class="gateway-picker-trigger" aria-haspopup="listbox" aria-expanded={open()}
      aria-label={`Gateway to administer: ${props.value ?? ""}`}
      onClick={() => open() ? setOpen(false) : show()}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") { event.preventDefault(); show(); }
        else if (event.key === "ArrowUp") { event.preventDefault(); show("last"); }
        else if (event.key === "Escape" && open()) { event.preventDefault(); close(); }
      }}>
      <Icon name="server" class="gateway-picker-icon" aria-hidden="true" />
      <span class="gateway-picker-value">{props.value}</span>
      <Show when={selected()?.role}>{(role) => <span class="gateway-picker-role">{role()}</span>}</Show>
      <Icon name="chevron-down" class="gateway-picker-chevron" aria-hidden="true" />
    </button>
    <Show when={open()}>
      <div class="gateway-picker-menu">
        <div ref={list} role="listbox" aria-label="Gateway to administer">
          <For each={props.options}>{(option) =>
            <div role="option" tabindex="-1" class="gateway-picker-option" aria-selected={option.name === props.value}
              onClick={() => pick(option.name)} onKeyDown={(event) => move(event, option.name)}>
              <Icon name="server" class="gateway-picker-icon" aria-hidden="true" />
              <span class="gateway-picker-name">{option.name}</span>
              <Show when={option.role}>{(role) => <span class="gateway-picker-role">{role()}</span>}</Show>
              <Icon name="check" class="gateway-picker-check" aria-hidden="true" style={{ visibility: option.name === props.value ? "visible" : "hidden" }} />
            </div>
          }</For>
        </div>
        <Show when={props.members?.length}>
          <p class="gateway-picker-note">
            You're a member on {props.members!.join(" and ")}, so {props.members!.length > 1 ? "they aren't" : "it isn't"} listed.
          </p>
        </Show>
      </div>
    </Show>
  </div>;
}
