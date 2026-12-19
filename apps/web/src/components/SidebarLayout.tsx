import { Icon, type IconName } from "./ui/Icon";
import { useHref, useResolvedPath } from "@solidjs/router";
import { For, Show, createContext, onCleanup, onMount, useContext, type Accessor, type JSX } from "solid-js";
import { createScrollReveal } from "../lib/scroll-reveal";
import "./SidebarLayout.css";

/** The panel of one section's sidebar: a landmark named after the section. Its scrollbar shows only while it scrolls. */
export function SidebarNav(props: { label: string; class?: string; children: JSX.Element }) {
  const reveal = createScrollReveal();
  let nav!: HTMLElement;
  // A classic (always-on) scrollbar reserves a gutter; the CSS takes it out of the right padding so both sides match.
  onMount(() => {
    const measure = () => {
      const border = parseFloat(getComputedStyle(nav).borderRightWidth) || 0;
      nav.style.setProperty("--sidebar-nav-gutter", `${Math.max(0, nav.offsetWidth - nav.clientWidth - border)}px`);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    onCleanup(() => observer.disconnect());
  });
  return <nav ref={nav} class={props.class ? `sidebar-nav ${props.class}` : "sidebar-nav"} classList={{ scrolling: reveal.scrolling() }}
    aria-label={props.label} onScroll={reveal.onScroll}>{props.children}</nav>;
}

export function SidebarHeader(props: {
  title: string;
  action?: {
    label: string;
    icon: IconName;
    disabled?: boolean;
    busy?: boolean;
    expanded?: boolean;
    onClick: JSX.EventHandler<HTMLButtonElement, MouseEvent>;
  };
  children?: JSX.Element;
}) {
  return (
    <div class="sidebar-header">
      <h2>{props.title}</h2>
      <Show when={props.action}>{(action) => (
        <button class="sidebar-header-action" type="button" aria-label={action().label} title={action().label}
          disabled={action().disabled} aria-busy={action().busy}
          aria-haspopup={action().expanded === undefined ? undefined : "menu"} aria-expanded={action().expanded}
          onClick={(event) => action().onClick(event)}>
          <Icon name={action().icon} aria-hidden="true" />
        </button>
      )}</Show>
      {props.children}
    </div>
  );
}

export function SidebarPickerSlot(props: { children?: JSX.Element }) {
  return <div class="sidebar-picker-slot">{props.children}</div>;
}

export function SidebarGatewayPicker(props: {
  value?: string;
  names: readonly string[];
  allGateways?: { localValue: string; label?: string; icon?: IconName };
  includeLocal?: boolean;
  roleLabel?: (gateway?: string) => string | undefined;
  onChange: (gateway?: string) => void;
}) {
  const options = () => props.value && props.value !== props.allGateways?.localValue && !props.names.includes(props.value)
    ? [...props.names, props.value] : props.names;
  const includeLocal = () => props.includeLocal !== false;
  const optionLabel = (label: string, name?: string) => {
    const role = props.roleLabel?.(name);
    return role ? `${label} — ${role}` : label;
  };
  const isAll = () => !!props.allGateways && props.value === undefined;
  const isLocal = () => props.value === props.allGateways?.localValue;
  const allLabel = () => props.allGateways?.label ?? "All gateways";
  const label = () => isAll() ? allLabel() : isLocal() ? "This computer" : props.value;
  const icon = () => isAll() ? (props.allGateways?.icon ?? "layers") : isLocal() ? "monitor" : "server";
  return <Show when={options().length + Number(includeLocal()) + Number(!!props.allGateways) > 1}>
    <label class="sidebar-gateway-picker">
      <Icon name={icon()} class="sidebar-gateway-icon" aria-hidden="true" />
      <span class="sidebar-gateway-label" aria-hidden="true">Gateway</span>
      <span class="sidebar-gateway-value" aria-hidden="true">{label()}</span>
      <Icon name="chevron-down" class="sidebar-gateway-chevron" aria-hidden="true" />
      <select aria-label="Gateway" onChange={(event) => props.onChange(event.currentTarget.value || undefined)}>
        <Show when={props.allGateways}><option value="" selected={isAll()}>{allLabel()}</option></Show>
        <Show when={includeLocal()}><option value={props.allGateways?.localValue ?? ""} selected={isLocal()}>{optionLabel("This computer")}</option></Show>
        <For each={options()}>{(name) => <option value={name} selected={name === props.value}>{optionLabel(name, name)}</option>}</For>
      </select>
    </label>
  </Show>;
}

/** A list of items, with an optional group heading above it. */
export function SidebarGroup(props: { label?: string; aside?: JSX.Element; intro?: JSX.Element; children: JSX.Element }) {
  return (
    <>
      <Show when={props.label}><h3 class="sidebar-group">{props.label}<Show when={props.aside}><span class="sidebar-group-aside">{props.aside}</span></Show></h3></Show>
      {props.intro}
      <ul class="sidebar-list">{props.children}</ul>
    </>
  );
}

type RowProps = { href: string; current?: boolean; children: JSX.Element };

export const SidebarCurrentSection = createContext<Accessor<boolean>>(() => true);

function SidebarLink(props: RowProps & { class: string; onSelect?: () => void }) {
  const isCurrentSection = useContext(SidebarCurrentSection);
  const to = useResolvedPath(() => props.href);
  const href = useHref(to);
  return <a link class={props.class} href={href() || props.href} aria-current={isCurrentSection() && props.current ? "page" : undefined}
    onClick={(event) => {
      if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
        props.onSelect?.();
      }
    }}>{props.children}</a>;
}

function SidebarCount(props: { count?: number }) {
  return <Show when={props.count !== undefined}>
    <span class="sidebar-item-count" role="img" aria-label={`${props.count} ${props.count === 1 ? "item" : "items"}`}>{props.count}</span>
  </Show>;
}

export function SidebarItem(props: Omit<RowProps, "href"> & {
  href?: string;
  external?: boolean;
  disabled?: boolean;
  icon?: IconName;
  avatar?: JSX.Element;
  count?: number;
  onSelect?: () => void;
}) {
  const content = () => <>
    <Show when={props.icon}>{(icon) => <Icon name={icon()} class="sidebar-item-icon" aria-hidden="true" />}</Show>
    {props.avatar}
    <span class="sidebar-item-label">{props.children}</span>
    <SidebarCount count={props.count} />
  </>;
  return <li>
    <Show when={!props.disabled && props.href} fallback={<span class="sidebar-item sidebar-item-static" aria-disabled={props.disabled || undefined}>{content()}</span>}>{(href) =>
      <Show when={props.external} fallback={<SidebarLink class="sidebar-item" href={href()} current={props.current} onSelect={props.onSelect}>{content()}</SidebarLink>}>
        <a class="sidebar-item" href={href()} target="_blank" rel="noopener noreferrer">{content()}</a>
      </Show>
    }</Show>
  </li>;
}

/** An item nested under another, with an avatar instead of an icon. */
export function SidebarChild(props: RowProps & { avatar?: JSX.Element; count?: number }) {
  return (
    <li>
      <SidebarLink class="sidebar-item sidebar-child" href={props.href} current={props.current}>
        {props.avatar}
        <span class="sidebar-item-label">{props.children}</span>
        <SidebarCount count={props.count} />
      </SidebarLink>
    </li>
  );
}
