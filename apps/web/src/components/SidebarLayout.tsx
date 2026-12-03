import { A, useHref, useResolvedPath } from "@solidjs/router";
import { Show, createContext, useContext, type Accessor, type JSX } from "solid-js";
import "./SidebarLayout.css";

/** The panel of one section's sidebar: a landmark named after the section. */
export function SidebarNav(props: { label: string; children: JSX.Element }) {
  return <nav class="sidebar-nav" aria-label={props.label}>{props.children}</nav>;
}

export function SidebarHeader(props: {
  title: string;
  action?: { label: string; icon: string; onClick: () => void };
}) {
  return (
    <div class="sidebar-header">
      <h2>{props.title}</h2>
      <Show when={props.action}>{(action) => (
        <button class="sidebar-header-action" type="button" aria-label={action().label} title={action().label} onClick={() => action().onClick()}>
          <i class={`fa-solid ${action().icon}`} aria-hidden="true" />
        </button>
      )}</Show>
    </div>
  );
}

/** Reserved under the header for the gateway picker of a later slice. */
export function SidebarPickerSlot(props: { children?: JSX.Element }) {
  return <div class="sidebar-picker-slot">{props.children}</div>;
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
  return (
    <Show when={isCurrentSection()} fallback={
      <a link class={props.class} href={href() || props.href}>{props.children}</a>
    }>
      <A class={props.class} href={props.href} aria-current={props.current ? "page" : undefined}>{props.children}</A>
    </Show>
  );
}

export function SidebarItem(props: RowProps & { icon?: string; count?: number }) {
  return (
    <li>
      <SidebarLink class="sidebar-item" href={props.href} current={props.current}>
        <Show when={props.icon}>{(icon) => <i class={`fa-solid ${icon()} sidebar-item-icon`} aria-hidden="true" />}</Show>
        <span class="sidebar-item-label">{props.children}</span>
        <Show when={props.count !== undefined}>
          <span class="sidebar-item-count" role="img" aria-label={`${props.count} ${props.count === 1 ? "item" : "items"}`}>{props.count}</span>
        </Show>
      </SidebarLink>
    </li>
  );
}

/** An item nested under another, with an avatar instead of an icon. */
export function SidebarChild(props: RowProps & { avatar?: JSX.Element }) {
  return (
    <li>
      <SidebarLink class="sidebar-item sidebar-child" href={props.href} current={props.current}>
        {props.avatar}
        <span class="sidebar-item-label">{props.children}</span>
      </SidebarLink>
    </li>
  );
}
