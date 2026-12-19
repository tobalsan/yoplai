import { Icon } from "../ui/Icon";
import { createEffect, createMemo, createResource, createSignal, createUniqueId, For, on, onCleanup, Show, type Accessor } from "solid-js";
import { agentActivity } from "../../lib/agent-activity";
import { durableUnread, markDurableSeen, seedDurableSeen } from "../../lib/durable-activity";
import { impersonationStatus } from "../ImpersonationBanner";
import { ThreadWorking } from "./ThreadWorking";
import { durableThreadApi, type ThreadApi, type ThreadRow } from "./thread-scope";

export function createDurableThreads(
  agentId: Accessor<string | undefined>, active: Accessor<string | undefined>, selectThread: (id?: string) => void, onRemoved?: (id: string) => void,
  api: ThreadApi = durableThreadApi,
) {
  const [actionError, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [savingOrder, setSavingOrder] = createSignal(false);
  const [draft, setDraft] = createSignal<{ agent: string; selected: boolean; from?: string }>();
  const hasDraft = createMemo(() => !!draft() && draft()?.agent === agentId());
  const draftActive = createMemo(() => hasDraft() && !!draft()?.selected && (!active() || active() === draft()?.from));
  const shown = (threadId?: string) => active() === threadId && !draftActive();
  createEffect(on([agentId, active], ([agent, thread], previous) => {
    if (agent !== previous?.[0]) setDraft(undefined);
    else setDraft((current) => current?.selected ? { ...current, from: undefined, selected: !thread } : current);
  }, { defer: true }));
  function select(id?: string) {
    if (id === active()) setDraft((current) => current?.selected ? { ...current, selected: false } : current);
    return selectThread(id);
  }
  const canStart = () => api.canStart?.() ?? true;
  function openDraft() {
    const agent = agentId();
    if (!agent || busy() || impersonationStatus()?.active || !canStart()) return;
    setDraft({ agent, selected: true, from: active() });
    selectThread();
  }
  const [threads, { refetch, mutate }] = createResource<{ agentId: string; items: ThreadRow[]; loadFailed?: boolean; unknown?: boolean }, string, { quiet: boolean }>(
    agentId,
    async (id, { value, refetching }) => {
      try { return { agentId: id, items: await api.list(id) }; }
      catch {
        const known = value?.agentId === id && !value.unknown;
        return { agentId: id, items: known ? value.items : [], unknown: !known,
          loadFailed: typeof refetching !== "object" || !refetching.quiet };
      }
    },
  );
  // Reading `latest` before the first read would hold the route's transition until the list arrives.
  const read = () => threads.state === "ready" || threads.state === "refreshing" ? threads.latest : undefined;
  /** The first read of the list has finished, well or badly. */
  const settled = () => read()?.agentId === agentId();
  /** The list is a real read, so an ID missing from it is really gone. */
  const known = () => settled() && !read()?.unknown;
  const items = () => {
    const result = read();
    return result?.agentId === agentId() ? result?.items ?? [] : [];
  };
  const error = () => {
    const result = read();
    return actionError() || (result?.agentId === agentId() && result?.loadFailed ? "Could not load threads." : "");
  };
  const openTabs = createMemo(() => items().filter((item) => !item.closed).sort((a, b) =>
    (a.order ?? a.createdAt) - (b.order ?? b.createdAt) || a.id.localeCompare(b.id)));
  createEffect(() => {
    agentId();
    setError("");
  });

  // Finished-reply times come from the agent activity snapshot, refreshed whenever a run starts or ends.
  // They stay 0 while a run is going, so a tab lights up when its reply lands, not when the run starts.
  const activity = () => {
    const id = agentId();
    return id ? agentActivity(id) : undefined;
  };
  const working = (threadId?: string) => {
    if (api.workingSource === "room") {
      return threadId !== undefined && Boolean(items().find(({ id }) => id === threadId)?.working);
    }
    const entry = activity();
    if (threadId !== undefined) return entry?.working?.threads.includes(threadId) ?? false;
    return entry?.working?.main ?? Boolean(entry?.running && !entry.workingThread);
  };
  const replies = () => api.unreadMarks ? activity()?.replies : undefined;
  const replyAt = (threadId?: string) => {
    const known = replies();
    return threadId === undefined ? known?.main : known?.threads[threadId];
  };
  createEffect(() => {
    const id = agentId();
    const known = replies();
    if (!id || !known) return;
    const current = active();
    // The open tab always gets a mark, even before its first reply, so that reply can light it up later.
    if (!draftActive()) seedDurableSeen(id, replyAt(current) ?? 0, current);
    // A background tab with no reply still needs a baseline for its first reply.
    for (const [threadId, at] of [[undefined, known.main] as const, ...Object.entries(known.threads)]) {
      if (shown(threadId)) markDurableSeen(id, at, threadId);
      else seedDurableSeen(id, at, threadId);
    }
  });
  const unread = (threadId?: string) => {
    const id = agentId();
    const at = replyAt(threadId);
    return !!id && !shown(threadId) && !!at && durableUnread(id, at, threadId);
  };

  async function change(action: (id: string) => Promise<ThreadRow>, next?: (thread: ThreadRow) => void, onError: (message: string) => void = setError, onMissing?: () => void) {
    const id = agentId();
    if (!id || busy() || impersonationStatus()?.active) return;
    setError("");
    setBusy(true);
    try {
      const thread = await action(id);
      if (agentId() === id) {
        mutate({
          agentId: id,
          items: [...items().filter((item) => item.id !== thread.id), thread],
        });
        next?.(thread);
      }
      return thread;
    } catch (error) {
      if (agentId() === id) {
        if (error instanceof Error && "status" in error && error.status === 404) onMissing?.();
        onError(error instanceof Error ? error.message : "The thread could not be updated.");
      }
    } finally {
      if (agentId() === id) void refetch();
      setBusy(false);
    }
  }

  return {
    items, active, select, error, busy, openTabs, hasDraft, draftActive, openDraft,
    unread, working,
    settled, known,
    rootLabel: api.rootLabel,
    tablistLabel: api.tablistLabel,
    allThreadsInMenu: api.allThreadsInMenu,
    canRename: !!api.rename,
    canRemove: !!api.remove,
    canStart,
    canReorder: !!api.reorder,
    closeDraft: () => setDraft(undefined),
    /** A quiet refresh keeps a failed read silent and the last list on screen. */
    refresh: (quiet = false) => { if (agentId() && !savingOrder()) void refetch({ quiet }); },
    async move(id: string, index: number) {
      const agent = agentId();
      const ordered = openTabs();
      const from = ordered.findIndex((thread) => thread.id === id);
      if (!agent || !api.reorder || busy() || savingOrder() || impersonationStatus()?.active || from < 0 || index < 0 || index >= ordered.length || from === index) return;
      const ids = ordered.map((thread) => thread.id);
      ids.splice(index, 0, ...ids.splice(from, 1));
      const slots = new Map(ids.map((id, order) => [id, order]));
      setSavingOrder(true);
      mutate({ agentId: agent, items: items().map((item) => item.closed ? item : { ...item, order: slots.get(item.id)! }) });
      await api.reorder(agent, ids).catch(() => undefined);
      if (agentId() === agent) void refetch({ quiet: true });
      setSavingOrder(false);
    },
    start: (messageId: string) => change((id) => api.start(id, messageId), (thread) => select(thread.id)),
    createFromDraft: (onError: (message: string) => void) => change((id) => api.start(id), undefined, onError),
    rename(thread: ThreadRow, title: string) { return change((id) => api.rename!(id, thread.id, title)); },
    close(thread: ThreadRow) { return change((id) => api.close(id, thread), () => { if (active() === thread.id) select(); }); },
    async remove(thread: ThreadRow, beforeRemove?: () => Promise<void>) {
      const id = agentId();
      if (!id || !api.remove || busy() || impersonationStatus()?.active) return false;
      setBusy(true);
      try {
        await api.remove(id, thread.id);
        if (agentId() === id) await beforeRemove?.();
        if (agentId() !== id) return false;
        mutate({ agentId: id, items: items().filter((item) => item.id !== thread.id) });
        void refetch();
        onRemoved?.(thread.id);
        return true;
      } finally {
        setBusy(false);
      }
    },
    open(id: string, onMissing?: () => void) {
      const thread = items().find((item) => item.id === id);
      if (!onMissing && thread && !thread.closed) select(id);
      else return change((agent) => api.reopen(agent, id), () => select(id), setError, onMissing);
    },
  };
}

export function filterThreads(items: readonly ThreadRow[], query: string) {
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

const phoneQuery = "(max-width: 720px)";

function createPhone() {
  const query = typeof window.matchMedia === "function" ? window.matchMedia(phoneQuery) : undefined;
  const [phone, setPhone] = createSignal(!!query?.matches);
  if (query) {
    const change = () => setPhone(query.matches);
    query.addEventListener?.("change", change);
    onCleanup(() => query.removeEventListener?.("change", change));
  }
  return phone;
}

function ClosedThreadMenu(props: {
  items: Accessor<ThreadRow[]>;
  /** The menu lists every thread, not just closed ones (phone), and marks the one on screen. */
  all: Accessor<boolean>;
  current: Accessor<string | undefined>;
  canChange: Accessor<boolean>;
  threads: Pick<ReturnType<typeof createDurableThreads>, "open" | "remove" | "openDraft" | "canRemove" | "canStart" | "working">;
}) {
  const menuId = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [searching, setSearching] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [opening, setOpening] = createSignal<string>();
  const [confirming, setConfirming] = createSignal<{ id: string; height: number }>();
  const [deleting, setDeleting] = createSignal<string>();
  const [failed, setFailed] = createSignal<string>();
  const disabled = () => !props.canChange() || opening() !== undefined || deleting() !== undefined;
  const matches = createMemo(() => new Map(
    filterThreads(props.items(), query()).map((thread) => [thread.id, thread]),
  ));
  let wrapper!: HTMLDivElement;
  let trigger!: HTMLButtonElement;
  let popup!: HTMLDivElement;
  let searchButton!: HTMLButtonElement;
  let input!: HTMLInputElement;
  let footer!: HTMLButtonElement;
  let headerCount: HTMLSpanElement | undefined;

  function closePopup(refocus = true) {
    setConfirming(undefined);
    setFailed(undefined);
    setOpen(false);
    setSearching(false);
    setQuery("");
    if (refocus) trigger.focus();
  }

  function startSearch(initial = "") {
    setConfirming(undefined);
    setQuery(initial);
    setSearching(true);
    input.focus();
    input.setSelectionRange(initial.length, initial.length);
  }

  function stopSearch() {
    setConfirming(undefined);
    setSearching(false);
    setQuery("");
    searchButton?.focus();
  }

  const rows = () => Array.from(popup.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));
  const row = (id: string) => document.getElementById(menuId + "-" + id);

  function confirm(id: string) {
    if (disabled() || !props.threads.canRemove) return;
    setFailed(undefined);
    setConfirming({ id, height: row(id)?.offsetHeight ?? 0 });
    document.getElementById(menuId + "-delete-" + id)?.focus();
  }

  function cancel(refocus = false) {
    const id = confirming()?.id;
    setConfirming(undefined);
    if (refocus && id !== undefined) row(id)?.focus();
  }

  async function remove(thread: ThreadRow, button: HTMLButtonElement) {
    if (disabled()) return;
    const { id } = thread;
    const visiblePopup = popup;
    const item = button.closest<HTMLElement>(".durable-thread-pop-item")!;
    const visibleIds = [...matches().keys()];
    const index = visibleIds.indexOf(id);
    setDeleting(id);
    let removed = false;
    try {
      removed = await props.threads.remove(thread, async () => {
        if (!item.isConnected || !item.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        const height = item.offsetHeight + "px";
        await item.animate([{ height, opacity: 1, overflow: "hidden" }, { height: "0px", opacity: 0, overflow: "hidden" }],
          { duration: 200, easing: "ease-out", fill: "forwards" }).finished.catch(() => {});
      });
    } catch {
      setFailed(id);
    } finally {
      setDeleting(undefined);
    }
    if (!open() || popup !== visiblePopup) return;
    if (confirming()?.id === id) setConfirming(undefined);
    if (!removed) {
      if (document.activeElement === document.body || item.contains(document.activeElement)) {
        (document.getElementById(menuId + "-retry-" + id) ?? row(id))?.focus();
      }
      return;
    }
    if (headerCount?.isConnected && headerCount.animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      headerCount.animate([{ transform: "translateY(-3px)", opacity: 0.3 }, { transform: "none", opacity: 1 }],
        { duration: 220, easing: "ease-out" });
    }
    if (document.activeElement === document.body || item.contains(document.activeElement)) {
      const next = visibleIds.slice(index + 1).map(row).find(Boolean);
      const previous = visibleIds.slice(0, index).reverse().map(row).find(Boolean);
      (next ?? previous ?? footer).focus({ preventScroll: true });
    }
  }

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
      cancel();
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
      if (!deleting()) cancel();
      setOpen(true);
      (rows()[0] ?? searchButton)?.focus();
    } else if (open() && event.key === "Escape") {
      event.preventDefault();
      if (confirming()) {
        event.stopPropagation();
        if (!deleting()) cancel(true);
      } else closePopup();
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
      if (confirming()) {
        event.stopPropagation();
        if (!deleting()) cancel(true);
      } else closePopup();
      return;
    }
    if (deleting()) return;
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && confirming()) cancel(true);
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
    cancel();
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
      <Icon name="chevron-down" aria-hidden="true" />
    </button>
    <Show when={open()}>
      <div class="durable-thread-pop" ref={popup} onKeyDown={popupKey}>
        <div class="durable-thread-pop-head" classList={{ searching: searching() }}>
          <Show when={searching()} fallback={<>
            <span class="durable-thread-pop-title">{props.all() ? "Threads " : "Closed threads "}
              <Show when={props.items().length}><span ref={headerCount}>{props.items().length}</span></Show>
            </span>
            <Show when={props.items().length}>
              <button type="button" class="durable-thread-icon-btn" ref={searchButton} aria-label={props.all() ? "Search threads" : "Search closed threads"}
                title="Search /" onClick={() => startSearch()}>
                <Icon name="search" aria-hidden="true" />
              </button>
            </Show>
          </>}>
            <Icon name="search" class="durable-thread-lens" aria-hidden="true" />
            <input ref={input} type="search" aria-label={props.all() ? "Search threads" : "Search closed threads"}
              placeholder={props.all() ? "Search threads" : "Search closed threads"}
              autocomplete="off" spellcheck={false} aria-controls={menuId} value={query()}
              onInput={(event) => { cancel(); setQuery(event.currentTarget.value); }} onKeyDown={inputKey} />
            <button type="button" class="durable-thread-icon-btn" aria-label="Close search"
              title="Close search (Esc)" onClick={stopSearch}>
              <Icon name="x" aria-hidden="true" />
            </button>
          </Show>
        </div>
        <div id={menuId} class="durable-thread-pop-menu" role="menu" aria-label={props.all() ? "Threads" : "Closed threads"}>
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
              <For each={[...matches().keys()]}>{(id, position) => {
                const thread = () => matches().get(id)!;
                const section = () => {
                  if (!props.all()) return undefined;
                  const before = matches().get([...matches().keys()][position() - 1]);
                  return !before || before.closed !== thread().closed ? (thread().closed ? "Closed" : "Open") : undefined;
                };
                const here = () => props.all() && props.current() === id;
                const highlight = () => {
                  const needle = query().trim().toLowerCase();
                  if (!needle) return thread().title;
                  const index = thread().title.toLowerCase().indexOf(needle);
                  if (index < 0) return thread().title;
                  const end = index + needle.length;
                  return <>{thread().title.slice(0, index)}<mark>{thread().title.slice(index, end)}</mark>{thread().title.slice(end)}</>;
                };
                return <>
                  <Show when={section()}>{(label) => <div class="durable-thread-pop-section" role="presentation">{label()}</div>}</Show>
                  <div class="durable-thread-pop-item">
                    <Show when={confirming()?.id === id} fallback={<>
                      <button id={menuId + "-" + id} type="button" role="menuitem" tabIndex={-1}
                        class="durable-thread-row" title={thread().title} classList={{ opening: opening() === id, current: here() }}
                        aria-current={here() ? "true" : undefined}
                        disabled={disabled()} onClick={() => void reopen(id)}
                        onKeyDown={(event) => {
                          if (props.threads.canRemove && !event.isComposing && (event.key === "Backspace" || event.key === "Delete")) {
                            event.preventDefault();
                            event.stopPropagation();
                            confirm(id);
                          }
                        }}>
                        <span class="durable-thread-row-title">
                          <Show when={here()}><Icon name="check" class="durable-thread-here" role="img" aria-label="Open now" /></Show>
                          <span class="durable-thread-row-text">{highlight()}</span>
                          <Show when={props.threads.working(id)}><ThreadWorking /></Show>
                        </span>
                        <span class="durable-thread-age">
                          <Show when={opening() === id} fallback={<>
                            <span class="durable-thread-when">{formatThreadAge(thread().lastActivityAt, Date.now())}</span>
                            <span class="durable-thread-go">{thread().closed ? "Reopen" : "Open"}</span>
                          </>}>
                            <span class="durable-thread-spin" role="img" aria-label="Reopening" />
                          </Show>
                        </span>
                        <Show when={thread().preview}><span class="durable-thread-preview">{thread().preview}</span></Show>
                      </button>
                      <Show when={props.threads.canRemove && !disabled()}>
                        <button type="button" class="durable-thread-delete" tabIndex={-1}
                          aria-label={`Delete ${thread().title}`} title="Delete thread (⌫)" onClick={() => confirm(id)}>
                          <Icon name="trash" aria-hidden="true" />
                        </button>
                      </Show>
                    </>}>
                      <div class="durable-thread-confirm" role="group" aria-label={`Delete ${thread().title}`}
                        style={{ "--durable-thread-confirm-height": confirming()!.height + "px" }}>
                        <span class="durable-thread-confirm-q">Delete for good?</span>
                        <button type="button" class="durable-thread-confirm-btn cancel" disabled={deleting() === id}
                          onClick={() => cancel(true)}>Cancel</button>
                        <button id={menuId + "-delete-" + id} type="button" class="durable-thread-confirm-btn delete"
                          disabled={disabled()} aria-busy={deleting() === id}
                          onClick={(event) => void remove(thread(), event.currentTarget)}>
                          <Show when={deleting() === id} fallback="Delete">
                            <span class="durable-thread-spin" role="img" aria-label="Deleting" />
                          </Show>
                        </button>
                      </div>
                    </Show>
                  </div>
                  <Show when={failed() === id}>
                    <div class="durable-thread-item-error" role="alert">
                      <Icon name="circle-exclamation-point" aria-hidden="true" />
                      <span>Couldn’t delete this thread.</span>
                      <button id={menuId + "-retry-" + id} type="button" disabled={disabled()} onClick={() => confirm(id)}>Try again</button>
                    </div>
                  </Show>
                </>;
              }}</For>
            </Show>
          </div>
          <div class="durable-thread-pop-foot">
            <button type="button" role="menuitem" tabIndex={-1} class="durable-thread-new-row" ref={footer} disabled={disabled() || !props.threads.canStart()}
              onClick={() => { props.threads.openDraft(); closePopup(); }}>
              <Icon name="plus" aria-hidden="true" /> New thread
            </button>
          </div>
        </div>
      </div>
    </Show>
  </div>;
}

export function DurableThreadTabs(props: {
  agentId?: string;
  threads: Pick<ReturnType<typeof createDurableThreads>,
    "items" | "active" | "select" | "unread" | "error" | "busy" | "openTabs" | "move" | "hasDraft" | "draftActive" | "openDraft" | "closeDraft" | "close" | "open" | "remove" | "rename">
    & Partial<Pick<ReturnType<typeof createDurableThreads>, "rootLabel" | "tablistLabel" | "allThreadsInMenu" | "canRename" | "canRemove" | "canReorder" | "canStart" | "working">>;
}) {
  // A bar given no scope facts is the agent chat's: Main, rename, delete and reorder.
  const threads = { rootLabel: "Main", tablistLabel: "Conversation and threads", allThreadsInMenu: false, canRename: true, canRemove: true, canReorder: true, canStart: () => true, working: (_threadId?: string) => false, ...props.threads };
  const phone = createPhone();
  const menuAll = () => threads.allThreadsInMenu && phone();
  const mainId = createUniqueId();
  const draftId = createUniqueId();
  const canChange = () => !threads.busy() && !impersonationStatus()?.active;
  const open = threads.openTabs;
  const mainActive = () => !threads.draftActive() && !threads.active();
  const visibleTab = createMemo(() => {
    if (threads.draftActive()) return draftId;
    const id = threads.active();
    return open().some((thread) => thread.id === id) ? id : undefined;
  });
  createEffect(on(visibleTab, (id) => {
    if (id) document.getElementById(mainId + id)?.parentElement?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }));
  const menuItems = () => threads.items().filter((thread) => menuAll() || thread.closed)
    .sort((a, b) => Number(a.closed) - Number(b.closed) || b.lastActivityAt - a.lastActivityAt);
  const dragType = "application/x-mage-thread-tab";
  const [dragged, setDragged] = createSignal<string>();
  const [dropIndex, setDropIndex] = createSignal<number>();
  const [renaming, setRenaming] = createSignal<string>();
  function endDrag() {
    setDragged(undefined);
    setDropIndex(undefined);
  }

  async function closeTab(thread: ThreadRow, button: HTMLButtonElement) {
    const hadFocus = document.activeElement === button;
    await threads.close(thread);
    if (hadFocus && !button.isConnected && document.activeElement === document.body) {
      document.getElementById(mainId + (threads.active() ?? ""))?.focus();
    }
  }

  function startRename(id: string) {
    if (canChange() && threads.canRename) setRenaming(id);
  }

  function finishRename(thread: ThreadRow, input: HTMLInputElement, save: boolean, refocus: boolean) {
    if (renaming() !== thread.id) return;
    setRenaming(undefined);
    const title = input.value.trim();
    if (save && title && title !== thread.title) void threads.rename(thread, title);
    if (refocus) queueMicrotask(() => document.getElementById(mainId + thread.id)?.focus());
  }

  function navigateTabs(event: KeyboardEvent, current?: string) {
    if (event.key === "F2" && current && current !== draftId) {
      event.preventDefault();
      startRename(current);
      return;
    }
    const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (direction && threads.canReorder && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      if (current && current !== draftId) {
        void threads.move(current, open().findIndex(({ id }) => id === current) + direction);
        queueMicrotask(() => document.getElementById(mainId + current)?.focus());
      }
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const keys = [undefined, ...open().map(({ id }) => id), ...(threads.hasDraft() ? [draftId] : [])];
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
    if (target === draftId) threads.openDraft();
    else threads.select(target);
    document.getElementById(mainId + (target ?? ""))?.focus();
  }

  return <>
    <div class="durable-thread-bar" classList={{ "durable-thread-bar-menu-all": threads.allThreadsInMenu }}>
      <div class="durable-thread-tabs" role="tablist" aria-label={threads.tablistLabel}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropIndex(undefined);
        }}>
        <div class="durable-thread-item durable-thread-main" role="presentation" classList={{ selected: mainActive() }}
          onDragOver={() => setDropIndex(undefined)}>
          <button id={mainId} type="button" role="tab" class="durable-thread-tab" aria-selected={mainActive()}
            aria-label={threads.rootLabel} aria-describedby={threads.working() ? mainId + "-working-main" : undefined}
            tabIndex={mainActive() ? 0 : -1} onClick={() => threads.select()} onKeyDown={navigateTabs}>
            <Show when={threads.working()}><ThreadWorking descriptionId={mainId + "-working-main"} /></Show>
            <span class="durable-thread-label">{threads.rootLabel}</span>
          </button>
          <Show when={threads.unread()}>
            <span class="durable-thread-dot durable-thread-main-dot" role="img" aria-label="Unread messages" />
          </Show>
        </div>
        <For each={open().map(({ id }) => id)}>{(id, index) => {
          const thread = () => open().find((item) => item.id === id)!;
          const active = () => !threads.draftActive() && threads.active() === id;
          const working = () => threads.working(id);
          return <div class="durable-thread-item" role="presentation" classList={{
            selected: active(),
            "durable-thread-drop-before": dropIndex() === index(),
            "durable-thread-drop-after": dropIndex() === open().length && index() === open().length - 1,
          }}
            onDragOver={(event) => {
              if (!dragged() || !event.dataTransfer) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              const rect = event.currentTarget.getBoundingClientRect();
              setDropIndex(index() + Number(event.clientX >= rect.left + rect.width / 2));
            }}
            onDrop={(event) => {
              const key = dragged();
              const target = dropIndex();
              if (!key || target === undefined || event.dataTransfer?.getData(dragType) !== key) return;
              event.preventDefault();
              void threads.move(key, target - Number(open().findIndex((item) => item.id === key) < target));
              endDrag();
            }}>
            <Show when={renaming() === id} fallback={
              <button id={mainId + id} type="button" class="durable-thread-tab" role="tab"
                aria-label={thread().title} aria-describedby={working() ? mainId + "-working-" + id : undefined}
                aria-selected={active()} tabIndex={active() ? 0 : -1}
                title={thread().title + (threads.canRename ? "\nDouble-click to rename" : thread().startedBy ? "\nStarted by " + thread().startedBy!.name : "")}
                aria-keyshortcuts={threads.canReorder ? "Control+Shift+ArrowLeft Control+Shift+ArrowRight F2" : undefined}
                draggable={canChange() && threads.canReorder}
                onDragStart={(event) => {
                  if (!canChange() || !threads.canReorder || !event.dataTransfer) return;
                  setDragged(id);
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData(dragType, id);
                }}
                onDragEnd={endDrag}
                onClick={() => threads.select(id)} onDblClick={() => startRename(id)}
                onKeyDown={(event) => navigateTabs(event, id)}>
                <Show when={working()}><ThreadWorking descriptionId={mainId + "-working-" + id} /></Show>
                <span class="durable-thread-label">{thread().title}</span>
              </button>
            }>
              <input class="durable-thread-rename" type="text" aria-label="Rename thread" maxLength={80}
                autocomplete="off" spellcheck={false} value={thread().title}
                ref={(input) => queueMicrotask(() => { input.focus(); input.select(); })}
                onKeyDown={(event) => {
                  if (event.isComposing) return;
                  if (event.key === "Enter") finishRename(thread(), event.currentTarget, true, true);
                  else if (event.key === "Escape") finishRename(thread(), event.currentTarget, false, true);
                }}
                onBlur={(event) => finishRename(thread(), event.currentTarget, true, false)} />
            </Show>
            <span class="durable-thread-end">
              <Show when={threads.unread(id)}>
                <span class="durable-thread-dot" role="img" aria-label="Unread messages" />
              </Show>
              <button type="button" class="durable-thread-close" title="Close thread" tabIndex={active() ? 0 : -1}
                disabled={!canChange()} aria-label={`Close ${thread().title}`} onClick={(event) => void closeTab(thread(), event.currentTarget)}>
                <Icon name="x" size={13} aria-hidden="true" />
              </button>
            </span>
          </div>;
        }}</For>
        <Show when={threads.hasDraft()}>
          <div class="durable-thread-item" role="presentation" classList={{ selected: threads.draftActive() }}
            onDragOver={() => setDropIndex(undefined)}>
            <button id={mainId + draftId} type="button" class="durable-thread-tab" role="tab"
              aria-selected={threads.draftActive()} tabIndex={threads.draftActive() ? 0 : -1}
              onClick={threads.openDraft} onKeyDown={(event) => navigateTabs(event, draftId)}>
              <span class="durable-thread-label">Draft</span>
            </button>
            <span class="durable-thread-end">
              <button type="button" class="durable-thread-close" title="Close draft" aria-label="Close draft"
                disabled={!canChange()} tabIndex={threads.draftActive() ? 0 : -1}
                onClick={(event) => {
                  const hadFocus = document.activeElement === event.currentTarget;
                  threads.closeDraft();
                  if (hadFocus) document.getElementById(mainId + (threads.active() ?? ""))?.focus();
                }}>
                <Icon name="x" size={13} aria-hidden="true" />
              </button>
            </span>
          </div>
        </Show>
      </div>
      <button type="button" class="durable-thread-action" title="New thread" aria-label="New thread"
        disabled={!canChange() || !threads.canStart()} onClick={threads.openDraft}><Icon name="plus" aria-hidden="true" /></button>
      <ClosedThreadMenu items={menuItems} all={menuAll} current={() => threads.draftActive() ? undefined : threads.active() ?? ""} canChange={canChange} threads={threads} />
    </div>
    <Show when={threads.error()}><div role="alert" class="durable-thread-error">{threads.error()}</div></Show>
  </>;
}
