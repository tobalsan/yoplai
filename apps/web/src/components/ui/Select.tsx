import { createEffect, createSignal, createUniqueId, For, Show, type JSX } from "solid-js";
import { createMenuDismiss } from "./ActionMenu";
import { Icon } from "./Icon";
import "./Select.css";

type Option = { value: string; label: string; detail?: string; icon?: JSX.Element; disabled?: boolean; title?: string };

function OptionText(props: { option: Option }) {
  return <>
    <Show when={props.option.icon}><span aria-hidden="true">{props.option.icon}</span></Show>
    <span class="ui-select-copy">
      <span>{props.option.label}</span>
      <Show when={props.option.detail}><small>{props.option.detail}</small></Show>
    </span>
  </>;
}

export function Select(props: {
  value?: string;
  options: readonly Option[];
  onChange(next: string): void;
  label?: string;
  "aria-label"?: string;
  disabled?: boolean;
  placeholder?: string;
}) {
  const id = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const selected = () => props.options.find((item) => item.value === props.value);
  const label = () => props["aria-label"] ?? props.label;
  let root!: HTMLDivElement;
  let trigger!: HTMLButtonElement;
  let list!: HTMLDivElement;

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) trigger.focus();
  };
  createMenuDismiss(open, () => root, close);
  createEffect(() => { if (props.disabled) close(false); });

  function entries() { return Array.from(list.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)')); }
  function show() {
    setOpen(true);
    const options = entries();
    (options.find((item) => item.getAttribute("aria-selected") === "true") ?? options[0] ?? list).focus();
  }
  function navigate(event: KeyboardEvent) {
    if (event.key === "Tab") { close(true); return; }
    const items = entries();
    if (!items.length) return;
    const at = items.findIndex((item) => item === document.activeElement);
    const index = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : event.key === "ArrowDown" ? (at + 1) % items.length
      : event.key === "ArrowUp" ? (at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length) : -1;
    if (index < 0) return;
    event.preventDefault();
    items[index].focus();
  }
  function choose(value: string) {
    close(true);
    props.onChange(value);
  }

  return <div class="ui-select" ref={root}>
    <button ref={trigger} type="button" class="ui-select-trigger" classList={{ "ui-select-with-detail": !!selected()?.detail }}
      id={id + "-trigger"} aria-label={label()} aria-haspopup="listbox" aria-expanded={open()}
      aria-controls={open() ? id : undefined} aria-description={selected()?.label} disabled={props.disabled}
      onClick={() => open() ? close(true) : show()} onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (!open()) show();
      }}>
      <Show when={selected()} fallback={<span class="ui-select-placeholder">{props.placeholder ?? "Select an option"}</span>}>
        {(option) => <OptionText option={option()} />}
      </Show>
      <Icon name="chevron-down" class="ui-select-chevron" aria-hidden="true" />
    </button>
    <Show when={open()}>
      <div ref={list} id={id} role="listbox" class="ui-select-options" tabIndex={-1}
        aria-labelledby={id + "-trigger"} onKeyDown={navigate}>
        <For each={props.options}>{(item) =>
          <button type="button" role="option" tabIndex={-1} aria-label={item.label} aria-description={item.detail} aria-selected={props.value === item.value}
            disabled={item.disabled} aria-disabled={item.disabled} title={item.title}
            onClick={() => choose(item.value)} onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              choose(item.value);
            }}>
            <OptionText option={item} />
          </button>
        }</For>
      </div>
    </Show>
  </div>;
}
