import { createEffect, createMemo, createResource, createSignal, createUniqueId, For, onCleanup, Show, type Accessor } from "solid-js";
import { closeThread, fetchThreads, reopenThread, startThread, type DurableThread } from "../../api/durable";
import { durableUnread, markDurableSeen } from "../../lib/durable-activity";
import { impersonationStatus } from "../ImpersonationBanner";

export function createDurableThreads(agentId: Accessor<string | undefined>, active: Accessor<string | undefined>, select: (id?: string) => void) {
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [threads, { refetch, mutate }] = createResource<{ agentId: string; items: DurableThread[] }, string>(
    agentId,
    async (id, { value }) => {
      try { return { agentId: id, items: await fetchThreads(id) }; }
      catch {
        if (agentId() === id) setError("Could not load threads.");
        return { agentId: id, items: value?.agentId === id ? value.items : [] };
      }
    },
  );
  const items = () => {
    const result = threads.latest;
    return result?.agentId === agentId() ? result?.items ?? [] : [];
  };
  createEffect(() => {
    agentId();
    setError("");
  });

  createEffect(() => {
    const id = agentId();
    const current = items().find(({ id }) => id === active());
    if (id && current) markDurableSeen(id, current.lastActivityAt, current.id);
  });

  async function change(action: (id: string) => Promise<DurableThread>, next: (thread: DurableThread) => void) {
    const id = agentId();
    if (!id || busy() || impersonationStatus()?.active) return;
    setError("");
    setBusy(true);
    try {
      const thread = await action(id);
      if (agentId() !== id) return;
      mutate({
        agentId: id,
        items: [...items().filter((item) => item.id !== thread.id), thread].sort((a, b) => b.lastActivityAt - a.lastActivityAt),
      });
      next(thread);
    } catch (error) {
      if (agentId() === id) setError(error instanceof Error ? error.message : "The thread could not be updated.");
    } finally {
      if (agentId() === id) void refetch();
      setBusy(false);
    }
  }

  return {
    items, active, select, error, busy,
    refresh: () => { if (agentId()) void refetch(); },
    start: (messageId?: string) => change((id) => startThread(id, messageId), (thread) => select(thread.id)),
    close: (thread: DurableThread) => change((id) => closeThread(id, thread), () => { if (active() === thread.id) select(); }),
    open(id: string) {
      const thread = items().find((item) => item.id === id);
      if (thread && !thread.closed) select(id);
      else return change((agent) => reopenThread(agent, id), () => select(id));
    },
  };
}

export function filterThreads(items: readonly DurableThread[], query: string) {
  const needle = query.trim().toLowerCase();
  return needle ? items.filter(({ title }) => title.toLowerCase().includes(needle)) : items;
}

export function formatThreadAge(timestamp: number, now: number) {
  const hour = 3_600_000;
  const day = 24 * hour;
  const age = now - timestamp;
  if (age < hour) return Math.max(1, Math.round(age / 60_000)) + "m";
  if (age < day) return Math.round(age / hour) + "h";
  if (age < 2 * day) return "Yesterday";
  if (age < 7 * day) return new Date(timestamp).toLocaleDateString("en", { weekday: "short" });
  return new Date(timestamp).toLocaleDateString("en", { month: "short", day: "numeric" });
}

function ClosedThreadMenu(props: {
  items: Accessor<DurableThread[]>;
  canChange: Accessor<boolean>;
  threads: Pick<ReturnType<typeof createDurableThreads>, "open" | "start">;
}) {
  const menuId = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [searching, setSearching] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [opening, setOpening] = createSignal<string>();
  const disabled = () => !props.canChange() || opening() !== undefined;
  const matches = createMemo(() => new Map(
    filterThreads(props.items(), query()).map((thread) => [thread.id, thread]),
  ));
  let wrapper!: HTMLDivElement;
  let trigger!: HTMLButtonElement;
  let popup!: HTMLDivElement;
  let searchButton!: HTMLButtonElement;
  let input!: HTMLInputElement;

  function closePopup(refocus = true) {
    setOpen(false);
    setSearching(false);
    setQuery("");
    if (refocus) trigger.focus();
  }

  function startSearch(initial = "") {
    setQuery(initial);
    setSearching(true);
    input.focus();
    input.setSelectionRange(initial.length, initial.length);
  }

  function stopSearch() {
    setSearching(false);
    setQuery("");
    searchButton?.focus();
  }

  const rows = () => Array.from(popup.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));

  function typeToSearch(event: KeyboardEvent, prefix: string) {
    const { key, ctrlKey, metaKey, altKey, isComposing } = event;
    if (ctrlKey || metaKey || altKey || isComposing || key.length !== 1 || key === " " || !props.items().length) return;
    event.preventDefault();
    startSearch(key === "/" ? prefix : prefix + key);
  }

  function inputKey(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      stopSearch();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      rows()[0]?.focus();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const firstId = matches().keys().next().value;
      if (firstId !== undefined) void reopen(firstId);
    }
  }

  function triggerKey(event: KeyboardEvent) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      (rows()[0] ?? searchButton)?.focus();
    } else if (open() && event.key === "Escape") {
      event.preventDefault();
      closePopup();
    } else if (open() && event.key === "Tab") {
      closePopup(false);
    } else if (open()) {
      typeToSearch(event, "");
    }
  }

  function popupKey(event: KeyboardEvent) {
    if (event.key === "Tab") {
      closePopup(false);
      return;
    }
    if (event.target === input) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closePopup();
      return;
    }
    const entries = rows();
    const index = entries.findIndex((entry) => entry === document.activeElement);
    let next: number;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = entries.length - 1; break;
      case "ArrowDown": next = (index + 1) % entries.length; break;
      case "ArrowUp":
        if (index === 0 && searching()) {
          event.preventDefault();
          input.focus();
          return;
        }
        next = index < 0 ? 0 : (index + entries.length - 1) % entries.length;
        break;
      default: typeToSearch(event, query()); return;
    }
    event.preventDefault();
    entries[next]?.focus();
  }

  async function reopen(id: string) {
    if (disabled()) return;
    setOpening(id);
    try {
      await props.threads.open(id);
    } finally {
      setOpening(undefined);
      if (open()) closePopup();
    }
  }

  createEffect(() => {
    if (!open()) return;
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Node && !wrapper.contains(event.target)) closePopup(false);
    };
    document.addEventListener("mousedown", outside);
    onCleanup(() => document.removeEventListener("mousedown", outside));
  });

  return <div class="durable-thread-menu" ref={wrapper}>
    <button type="button" class="durable-thread-trigger" ref={trigger} aria-haspopup="menu" aria-expanded={open()}
      aria-controls={menuId} onKeyDown={triggerKey} onClick={() => open() ? closePopup() : setOpen(true)}>
      {"Threads "}
      <Show when={props.items().length}><span class="durable-thread-count">{props.items().length}</span></Show>
      <i class="fa-solid fa-chevron-down" aria-hidden="true" />
    </button>
    <Show when={open()}>
      <div class="durable-thread-pop" ref={popup} onKeyDown={popupKey}>
        <div class="durable-thread-pop-head" classList={{ searching: searching() }}>
          <Show when={searching()} fallback={<>
            <span class="durable-thread-pop-title">{"Closed threads "}
              <Show when={props.items().length}><span>{props.items().length}</span></Show>
            </span>
            <Show when={props.items().length}>
              <button type="button" class="durable-thread-icon-btn" ref={searchButton} aria-label="Search closed threads"
                title="Search /" onClick={() => startSearch()}>
                <i class="fa-solid fa-magnifying-glass" aria-hidden="true" />
              </button>
            </Show>
          </>}>
            <i class="fa-solid fa-magnifying-glass durable-thread-lens" aria-hidden="true" />
            <input ref={input} type="search" aria-label="Search closed threads" placeholder="Search closed threads"
              autocomplete="off" spellcheck={false} aria-controls={menuId} value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)} onKeyDown={inputKey} />
            <button type="button" class="durable-thread-icon-btn" aria-label="Close search"
              title="Close search (Esc)" onClick={stopSearch}>
              <i class="fa-solid fa-xmark" aria-hidden="true" />
            </button>
          </Show>
        </div>
        <div id={menuId} class="durable-thread-pop-menu" role="menu" aria-label="Closed threads">
          <div class="durable-thread-pop-list">
            <Show when={matches().size} fallback={
              <div class="durable-thread-pop-empty">
                <Show when={props.items().length} fallback={<>
                  <b>No closed threads</b>
                  <span>Close a tab and it waits here, ready to reopen.</span>
                </>}>
                  <b>No matching threads</b>
                  <span>Nothing titled “{query().trim()}”.</span>
                  <button type="button" class="durable-thread-link-btn" onClick={() => { setQuery(""); input.focus(); }}>
                    Clear search
                  </button>
                </Show>
              </div>
            }>
              <For each={[...matches().keys()]}>{(id) => {
                const thread = () => matches().get(id)!;
                const highlight = () => {
                  const needle = query().trim().toLowerCase();
                  if (!needle) return thread().title;
                  const index = thread().title.toLowerCase().indexOf(needle);
                  if (index < 0) return thread().title;
                  const end = index + needle.length;
                  return <>{thread().title.slice(0, index)}<mark>{thread().title.slice(index, end)}</mark>{thread().title.slice(end)}</>;
                };
                return <button type="button" role="menuitem" tabIndex={-1} class="durable-thread-row" title={thread().title}
                  classList={{ opening: opening() === id }} disabled={disabled()} onClick={() => void reopen(id)}>
                  <span class="durable-thread-row-title">{highlight()}</span>
                  <span class="durable-thread-age">
                    <Show when={opening() === id} fallback={<>
                      <span class="durable-thread-when">{formatThreadAge(thread().lastActivityAt, Date.now())}</span>
                      <span class="durable-thread-go">Reopen</span>
                    </>}>
                      <span class="durable-thread-spin" role="img" aria-label="Reopening" />
                    </Show>
                  </span>
                  <Show when={thread().preview}><span class="durable-thread-preview">{thread().preview}</span></Show>
                </button>;
              }}</For>
            </Show>
          </div>
          <div class="durable-thread-pop-foot">
            <button type="button" role="menuitem" tabIndex={-1} class="durable-thread-new-row" disabled={disabled()}
              onClick={() => { void props.threads.start(); closePopup(); }}>
              <i class="fa-solid fa-plus" aria-hidden="true" /> New thread
            </button>
          </div>
        </div>
      </div>
    </Show>
  </div>;
}

export function DurableThreadTabs(props: { agentId: string; threads: ReturnType<typeof createDurableThreads> }) {
  const { threads } = props;
  const mainId = createUniqueId();
  const canChange = () => !threads.busy() && !impersonationStatus()?.active;
  const open = () => threads.items().filter((thread) => !thread.closed);
  const closed = () => threads.items().filter((thread) => thread.closed);

  async function closeTab(thread: DurableThread, button: HTMLButtonElement) {
    const hadFocus = document.activeElement === button;
    await threads.close(thread);
    if (hadFocus && !button.isConnected && document.activeElement === document.body) {
      document.getElementById(mainId + (threads.active() ?? ""))?.focus();
    }
  }

  function navigateTabs(event: KeyboardEvent, current?: string) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const keys = [undefined, ...open().map(({ id }) => id)];
    const index = keys.indexOf(current);
    let next: number;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = keys.length - 1; break;
      case "ArrowLeft": next = (index + keys.length - 1) % keys.length; break;
      case "ArrowRight": next = (index + 1) % keys.length; break;
      default: return;
    }
    event.preventDefault();
    const target = keys[next];
    threads.select(target);
    document.getElementById(mainId + (target ?? ""))?.focus();
  }

  return <>
    <div class="durable-thread-bar">
      <div class="durable-thread-tabs" role="tablist" aria-label="Conversation and threads">
        <div class="durable-thread-item" role="presentation" classList={{ selected: !threads.active() }}>
          <button id={mainId} type="button" role="tab" class="durable-thread-tab" aria-selected={!threads.active()}
            tabIndex={threads.active() ? -1 : 0} onClick={() => threads.select()} onKeyDown={navigateTabs}>
            <i class="fa-solid fa-thumbtack" aria-hidden="true" /> Main
          </button>
        </div>
        <For each={open().map(({ id }) => id)}>{(id) => {
          const thread = () => open().find((item) => item.id === id)!;
          const active = () => threads.active() === id;
          return <div class="durable-thread-item" role="presentation" classList={{ selected: active() }}>
            <button id={mainId + id} type="button" class="durable-thread-tab" role="tab"
              aria-selected={active()} tabIndex={active() ? 0 : -1} title={thread().title}
              onClick={() => threads.select(id)} onKeyDown={(event) => navigateTabs(event, id)}>
              <span class="durable-thread-label">{thread().title}</span>
            </button>
            <span class="durable-thread-end">
              <Show when={!active() && durableUnread(props.agentId, thread().lastActivityAt, id)}>
                <span class="durable-thread-dot" role="img" aria-label="Unread messages" />
              </Show>
              <button type="button" class="durable-thread-close" title="Close thread" tabIndex={active() ? 0 : -1}
                disabled={!canChange()} aria-label={`Close ${thread().title}`} onClick={(event) => void closeTab(thread(), event.currentTarget)}>
                <i class="fa-solid fa-xmark" aria-hidden="true" />
              </button>
            </span>
          </div>;
        }}</For>
      </div>
      <button type="button" class="durable-thread-action" title="New thread" aria-label="New thread"
        disabled={!canChange()} onClick={() => void threads.start()}><i class="fa-solid fa-plus" aria-hidden="true" /></button>
      <ClosedThreadMenu items={closed} canChange={canChange} threads={threads} />
    </div>
    <Show when={threads.error()}><div role="alert" class="durable-thread-error">{threads.error()}</div></Show>
  </>;
}
