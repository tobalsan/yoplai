import { useHref, useResolvedPath } from "@solidjs/router";
import { For, Show, createContext, useContext, type Accessor, type JSX } from "solid-js";
import "./SidebarLayout.css";

/** The panel of one section's sidebar: a landmark named after the section. */
export function SidebarNav(props: { label: string; children: JSX.Element }) {
  return <nav class="sidebar-nav" aria-label={props.label}>{props.children}</nav>;
}

export function SidebarHeader(props: {
  title: string;
  action?: {
    label: string;
    icon: string;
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
          <i class={`fa-solid ${action().icon}`} aria-hidden="true" />
        </button>
      )}</Show>
      {props.children}
    </div>
  );
}

export function SidebarPickerSlot(props: { children?: JSX.Element }) {
  return <div class="sidebar-picker-slot">{props.children}</div>;
}

export function SidebarGatewayPicker(props: { value?: string; names: readonly string[]; onChange: (gateway?: string) => void }) {
  const options = () => props.value && !props.names.includes(props.value) ? [...props.names, props.value] : props.names;
  return <Show when={options().length}>
    <label class="sidebar-gateway-picker">
      <i class={`fa-solid ${props.value ? "fa-server" : "fa-desktop"} sidebar-gateway-icon`} aria-hidden="true" />
      <span class="sidebar-gateway-label" aria-hidden="true">Gateway</span>
      <span class="sidebar-gateway-value" aria-hidden="true">{props.value ?? "This computer"}</span>
      <i class="fa-solid fa-chevron-down sidebar-gateway-chevron" aria-hidden="true" />
      <select aria-label="Gateway" onChange={(event) => props.onChange(event.currentTarget.value || undefined)}>
        <option value="" selected={props.value === undefined}>This computer</option>
        <For each={options()}>{(name) => <option value={name} selected={name === props.value}>{name}</option>}</For>
      </select>
    </label>
  </Show>;
}

/** A list of items, with an optional group heading above it. */
export function SidebarGroup(props: { label?: string; children: JSX.Element }) {
  return (
    <>
      <Show when={props.label}><h3 class="sidebar-group">{props.label}</h3></Show>
      <ul class="sidebar-list">{props.children}</ul>
    </>
  );
}

type RowProps = { href: string; current?: boolean; children: JSX.Element };

export const SidebarCurrentSection = createContext<Accessor<boolean>>(() => true);

function SidebarLink(props: RowProps & { class: string }) {
  const isCurrentSection = useContext(SidebarCurrentSection);
  const to = useResolvedPath(() => props.href);
  const href = useHref(to);
  return <a link class={props.class} href={href() || props.href} aria-current={isCurrentSection() && props.current ? "page" : undefined}>{props.children}</a>;
}

function SidebarCount(props: { count?: number }) {
  return <Show when={props.count !== undefined}>
    <span class="sidebar-item-count" role="img" aria-label={`${props.count} ${props.count === 1 ? "item" : "items"}`}>{props.count}</span>
  </Show>;
}

export function SidebarItem(props: RowProps & { icon?: string; count?: number }) {
  return (
    <li>
      <SidebarLink class="sidebar-item" href={props.href} current={props.current}>
        <Show when={props.icon}>{(icon) => <i class={`fa-solid ${icon()} sidebar-item-icon`} aria-hidden="true" />}</Show>
        <span class="sidebar-item-label">{props.children}</span>
        <SidebarCount count={props.count} />
      </SidebarLink>
    </li>
  );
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
