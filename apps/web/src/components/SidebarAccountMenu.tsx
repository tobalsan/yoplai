import { Icon } from "./ui/Icon";
import { Tooltip } from "./ui/Tooltip";
import { A, useLocation } from "@solidjs/router";
import { For, Show, createEffect, createSignal, on, onCleanup, type JSX } from "solid-js";
import { setThemeChoice, themeChoice, type ThemeChoice } from "../theme";
import { stripBase } from "../lib/path";
import { sectionForPath } from "../lib/sections";
import "./SidebarAccountMenu.css";

const themes = [
  { choice: "light", label: "Light" },
  { choice: "dark", label: "Dark" },
  { choice: "system", label: "System" },
] as const;

function ThemeIcon(props: { choice: ThemeChoice }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <Show when={props.choice === "light"}>
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m-14.2 0 1.4-1.4M17.7 6.3l1.4-1.4" />
      </Show>
      <Show when={props.choice === "dark"}>
        <path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z" />
      </Show>
      <Show when={props.choice === "system"}>
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 20h8m-4-4v4" />
      </Show>
    </svg>
  );
}

/** The gear and its menu: Settings, Archive, Theme, who you are, and Sign out when given. */
export function SidebarAccountMenu(props: {
  avatar: JSX.Element;
  name: string;
  detail?: string | null;
  identityHref?: string;
  inviteProfile?: boolean;
  /** Archive moves into the app when Durable is on, so the menu leaves it out. */
  hideArchive?: boolean;
  logout?: JSX.Element;
}) {
  const location = useLocation();
  const [open, setOpen] = createSignal(false);
  const inSettings = () => sectionForPath(stripBase(location.pathname)).id === "settings";
  const radios: HTMLButtonElement[] = [];
  let menu: HTMLDivElement | undefined;
  let trigger: HTMLButtonElement | undefined;

  createEffect(on(() => [location.pathname, location.search], () => setOpen(false)));
  createEffect(() => {
    if (!open()) return;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!menu?.contains(target) && !trigger?.contains(target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger?.focus();
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    onCleanup(() => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
    });
  });

  const items = () => Array.from(
    menu?.querySelectorAll<HTMLElement>(':is([role="menuitem"], [role="radio"][aria-checked="true"]):not(:disabled)') ?? [],
  );

  function moveFocus(event: KeyboardEvent) {
    const choices = items();
    if (!choices.length) return;
    const current = choices.indexOf(document.activeElement as HTMLElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = (current + 1) % choices.length; break;
      case "ArrowUp": next = current <= 0 ? choices.length - 1 : current - 1; break;
      case "Home": next = 0; break;
      case "End": next = choices.length - 1; break;
      default: return;
    }
    event.preventDefault();
    choices[next]?.focus();
  }

  function moveTheme(event: KeyboardEvent, from: number) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const step = event.key === "ArrowLeft" ? -1 : 1;
    const next = (from + step + themes.length) % themes.length;
    setThemeChoice(themes[next].choice);
    radios[next]?.focus();
  }

  const identity = () => <>
    {props.avatar}
    <div class="sidebar-account-body">
      <div class="sidebar-account-name">{props.name}</div>
      <div class="sidebar-account-detail" classList={{ "sidebar-account-invite": !!props.inviteProfile }}>{props.detail}</div>
    </div>
  </>;

  return (
    <div class="sidebar-account-menu">
      <Tooltip label="Settings" placement="right" disabled={open}>
        <button
          ref={trigger}
          class="nav-rail-button sidebar-account-toggle"
          type="button"
          aria-label="Settings"
          aria-current={inSettings() ? "page" : undefined}
          aria-haspopup="menu"
          aria-expanded={open()}
          onClick={() => setOpen(!open())}
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            setOpen(true);
            const choices = items();
            (event.key === "ArrowDown" ? choices[0] : choices.at(-1))?.focus();
          }}
        >
          <Icon name="settings" size={18} aria-hidden="true" />
        </button>
      </Tooltip>
      <Show when={open()}>
        <div ref={menu} class="account-menu" role="menu" onKeyDown={moveFocus} onClick={(event) => {
          if (event.target instanceof Element && event.target.closest('[role="menuitem"]')) setOpen(false);
        }}>
          <A href="/settings" class="account-menu-item" role="menuitem">
            <Icon name="settings" aria-hidden="true" />
            Settings
          </A>
          <Show when={!props.hideArchive}>
            <A href="/archive" class="account-menu-item" role="menuitem">
              <Icon name="archive" aria-hidden="true" />
              Archive
            </A>
          </Show>
          <hr class="account-menu-separator" />
          <div class="account-theme-row">
            <span><Icon name="contrast" aria-hidden="true" />Theme</span>
            <div class="account-theme-switch" role="radiogroup" aria-label="Theme">
              <For each={themes}>{({ choice, label: themeLabel }, index) => (
                <button
                  ref={(button) => { radios[index()] = button; }}
                  type="button"
                  role="radio"
                  aria-label={themeLabel}
                  title={themeLabel}
                  aria-checked={themeChoice() === choice}
                  tabIndex={themeChoice() === choice ? 0 : -1}
                  onClick={() => setThemeChoice(choice)}
                  onKeyDown={(event) => moveTheme(event, index())}
                >
                  <ThemeIcon choice={choice} />
                </button>
              )}</For>
            </div>
          </div>
          <hr class="account-menu-separator" />
          <Show when={props.identityHref} fallback={<div class="account-menu-identity">{identity()}</div>}>
            {(href) => <A href={href()} class="account-menu-identity account-menu-identity-link" role="menuitem">
              {identity()}
              <Icon name="chevron-right" class="account-menu-identity-chevron" aria-hidden="true" />
            </A>}
          </Show>
          {props.logout}
        </div>
      </Show>
    </div>
  );
}
