import { A } from "@solidjs/router";
import { Show, createSignal, onCleanup, onMount } from "solid-js";
import { dashboardGatewayLabel, type LocatedDashboard } from "../lib/dashboard-list";
import { AgentAvatarFill } from "./AgentAvatarFill";
import { accessOf, dashboardDateFormat, dashboardViewHref, ownershipLabel, rowTargets } from "./DashboardListRow";

export function DashboardPageRow(props: {
  row: LocatedDashboard;
  showGateway: boolean;
  singleUser: boolean;
  avatar?: string | null;
  pinPending?: boolean;
  onPin: () => void;
  onManage: () => void;
  onDelete: () => void;
}) {
  const [menu, setMenu] = createSignal<"first" | "last">();
  let trigger!: HTMLButtonElement;
  const closeMenu = () => { setMenu(undefined); trigger.focus({ preventScroll: true }); };
  const dashboard = () => props.row.dashboard;
  const gateway = () => props.row.gateway;
  const targets = () => rowTargets(dashboard(), gateway());
  const open = () => dashboard().params.length === 0 ? dashboardViewHref(dashboard().id, gateway()) : undefined;
  const meta = () => {
    const row = dashboard();
    const parts = [];
    if (!props.singleUser && !row.isOwner && (row.shared || row.legacy)) parts.push(ownershipLabel(row));
    parts.push(`Built by ${row.agentName}`);
    const date = row.updatedAt ?? row.publishedAt;
    if (date) parts.push(dashboardDateFormat.format(new Date(date)));
    return parts.join(" · ");
  };
  const title = () => (
    <>
      <strong>{dashboard().title}</strong>
      <Show when={dashboard().pinned}><i class="fa-solid fa-thumbtack dashboard-page-pin" aria-label="Pinned" role="img" /></Show>
      <span class="dashboard-page-meta">
        {meta()}
        <Show when={props.showGateway}>
          {" · "}<span class="dashboard-page-gateway"><i class={`fa-solid ${gateway() ? "fa-server" : "fa-desktop"}`} aria-hidden="true" />{dashboardGatewayLabel(gateway())}</span>
        </Show>
        <Show when={dashboard().params.length}>{` · Needs ${dashboard().params.join(", ")}`}</Show>
      </span>
    </>
  );
  return <li class="dashboard-page-row" classList={{ "dashboard-page-row-single": props.singleUser }}>
    <span class="dashboard-page-avatar" aria-hidden="true">
      <AgentAvatarFill agentId={dashboard().agentId} avatar={props.avatar} />
    </span>
    <Show when={open()} fallback={<div class="dashboard-page-title">{title()}</div>}>{(href) =>
      <A class="dashboard-page-title" href={href()}>{title()}</A>
    }</Show>
    <Show when={!props.singleUser}>
      <div class="dashboard-page-access">
        <Show when={accessOf(dashboard())}>{(access) =>
          <span class="dashboard-page-badge" classList={{ "dashboard-page-badge-shared": access().shared }} title={access().title}>
            <i class={`fa-solid ${access().icon}`} aria-hidden="true" />{access().label}
          </span>
        }</Show>
      </div>
    </Show>
    <div class="dashboard-page-actions">
      <Show when={open()}>{(href) =>
        <A class="dashboard-page-action" href={href()}>
          <i class="fa-solid fa-arrow-right" aria-hidden="true" />Open
        </A>
      }</Show>
      <Show when={targets().chat}>{(href) =>
        <a class="dashboard-page-action" href={href()}>
          <i class="fa-solid fa-comment" aria-hidden="true" />Chat
        </a>
      }</Show>
      <button ref={trigger} type="button" class="dashboard-page-action dashboard-page-more"
        aria-label={`More actions for ${dashboard().title}`} aria-haspopup="menu" aria-expanded={!!menu()}
        onClick={() => menu() ? closeMenu() : setMenu("first")} onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setMenu(event.key === "ArrowUp" ? "last" : "first");
          }
        }}>
        <i class="fa-solid fa-ellipsis" aria-hidden="true" />
      </button>
      <Show when={menu()}>{(initial) => <DashboardRowMenu trigger={trigger} initial={initial()} close={closeMenu}
        title={dashboard().title} pinned={!!dashboard().pinned} pinPending={props.pinPending} openHref={targets().open}
        owner={dashboard().isOwner} singleUser={props.singleUser} onPin={props.onPin} onManage={props.onManage} onDelete={props.onDelete} />}</Show>
    </div>
  </li>;
}

function DashboardRowMenu(props: {
  trigger: HTMLButtonElement;
  initial: "first" | "last";
  close: () => void;
  title: string;
  pinned: boolean;
  pinPending?: boolean;
  openHref?: string;
  owner: boolean;
  singleUser: boolean;
  onPin: () => void;
  onManage: () => void;
  onDelete: () => void;
}) {
  let menu!: HTMLDivElement;
  const [copied, setCopied] = createSignal(false);
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  const buttons = () => Array.from(menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));

  onMount(() => {
    menu.showPopover?.();
    const anchor = props.trigger.getBoundingClientRect();
    const below = window.innerHeight - anchor.bottom;
    const top = below < menu.offsetHeight + 14 && anchor.top > below
      ? anchor.top - menu.offsetHeight - 6 : anchor.bottom + 6;
    menu.style.top = `${Math.max(8, top)}px`;
    menu.style.left = `${Math.max(8, anchor.right - menu.offsetWidth)}px`;
    buttons().at(props.initial === "last" ? -1 : 0)?.focus({ preventScroll: true });

    const outside = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && !menu.contains(target) && !props.trigger.contains(target)) props.close();
    };
    const scroll = (event: Event) => { if (event.target !== menu) props.close(); };
    document.addEventListener("click", outside, true);
    document.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", props.close);
    onCleanup(() => {
      document.removeEventListener("click", outside, true);
      document.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", props.close);
    });
  });
  onCleanup(() => clearTimeout(copiedTimer));

  const copy = async () => {
    if (!props.openHref) return;
    try {
      await navigator.clipboard.writeText(new URL(props.openHref, window.location.origin).href);
      if (!menu.isConnected) return;
      setCopied(true);
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const run = (action: () => void) => {
    props.close();
    action();
  };

  return <div ref={menu} class="dashboard-row-menu" popover={typeof HTMLElement.prototype.showPopover === "function" ? "manual" : undefined} role="menu" aria-label={`Actions for ${props.title}`}
    onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        props.close();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const items = buttons();
        const current = items.findIndex((item) => item === document.activeElement);
        const step = event.key === "ArrowDown" ? 1 : -1;
        const index = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : (current + step + items.length) % items.length;
        items[index]?.focus();
      } else if (event.key === "Tab") props.close();
    }}>
    <button type="button" role="menuitem" tabIndex={-1} disabled={props.pinPending} onClick={() => run(props.onPin)}>
      <i class="fa-solid fa-thumbtack" aria-hidden="true" />{props.pinned ? "Unpin" : "Pin"}
    </button>
    <button type="button" role="menuitem" tabIndex={-1} disabled={!props.openHref} onClick={() => void copy()}>
      <i class={copied() ? "fa-solid fa-check" : "fa-solid fa-link"} aria-hidden="true" />{copied() ? "Copied" : "Copy link"}
    </button>
    <Show when={props.owner}>
      <hr role="separator" />
      <Show when={!props.singleUser}>
        <button type="button" role="menuitem" tabIndex={-1} onClick={() => run(props.onManage)}>
          <i class="fa-solid fa-user-lock" aria-hidden="true" />Manage access
        </button>
      </Show>
      <button type="button" role="menuitem" tabIndex={-1} class="dashboard-row-menu-delete" onClick={() => run(props.onDelete)}>
        <i class="fa-solid fa-trash" aria-hidden="true" />Delete
      </button>
    </Show>
  </div>;
}
