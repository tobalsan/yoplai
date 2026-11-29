import { A, useBeforeLeave, useNavigate } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, createUniqueId, For, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import { fetchAgents } from "../api";
import { API_BASE, apiFetch } from "../api/core";
import { fetchAgentFocus } from "../api/agent-focus";
import { capabilities } from "../lib/capabilities";
import { agentActivity, finishedAgentTurns, markAgentRead } from "../lib/agent-activity";
import { registerNova } from "../lib/nova";
import { AgentAvatarFill } from "./AgentAvatarFill";
import "./DurableAgentList.css";

const orderUrl = API_BASE + "/me/sidebar-order";
const orderLoadError = "Agent order could not be loaded.";

type Press = {
  id: string;
  row: HTMLDivElement;
  pointerId: number;
  x: number;
  y: number;
  pointerY: number;
  touch: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

type Drag = {
  card: HTMLElement;
  items: { row: HTMLElement; top: number; height: number }[];
  from: number;
  to: number;
  originTop: number;
  top: number;
  frame: number;
};

type OrderSave = { ids: string[]; movedId: string; name: string };
type SaveProgress = { pending: number; order: string[]; failed?: OrderSave };

async function readOrder(ids?: string[]): Promise<string[]> {
  const response = await apiFetch(orderUrl, {
    signal: AbortSignal.timeout(15_000),
    ...(ids && { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentIds: ids }) }),
  });
  if (!response.ok) throw new Error("Unable to save or load agent order");
  const result = await response.json() as { agentIds?: unknown };
  if (!Array.isArray(result?.agentIds) || !result.agentIds.every((id): id is string => typeof id === "string")) {
    throw new Error("Invalid sidebar order");
  }
  return result.agentIds;
}

const orderOwner = () => capabilities.multiUser ? capabilities.user?.id : "local";
const orderSavers = new Map<string, ReturnType<typeof createOrderSaver>>();

// The mobile sidebar can unmount between a drop and its save response.
function createOrderSaver(owner: string | undefined) {
  let progress: SaveProgress = { order: [], pending: 0 };
  let queued: OrderSave | undefined;
  const listeners = new Set<(progress: SaveProgress) => void>();
  const publish = (next: SaveProgress) => {
    progress = next;
    listeners.forEach((listener) => listener(next));
  };
  async function drain(write: OrderSave | undefined, confirmed: string[]) {
    while (write) {
      try {
        if (orderOwner() !== owner) throw new Error("Sidebar account changed");
        // The response preserves hidden linked-agent slots omitted from the PUT.
        confirmed = await readOrder(write.ids);
      } catch {
        queued = undefined;
        publish({ order: confirmed, pending: 0, failed: write });
        return;
      }
      write = queued;
      queued = undefined;
      publish(write ? { order: write.ids, pending: 1 } : { order: confirmed, pending: 0 });
    }
  }
  return {
    current: () => progress,
    subscribe(listener: (progress: SaveProgress) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    submit(write: OrderSave, confirmed: string[]) {
      const busy = progress.pending > 0;
      if (busy) queued = write;
      publish({ ...progress, order: write.ids, pending: busy ? 2 : 1 });
      if (!busy) void drain(write, confirmed);
    },
  };
}

function saverForViewer() {
  const owner = orderOwner();
  if (!owner) return createOrderSaver(owner);
  const existing = orderSavers.get(owner);
  if (existing) return existing;
  const saver = createOrderSaver(owner);
  orderSavers.set(owner, saver);
  return saver;
}

const saveFailureMessage = (failed?: OrderSave) =>
  failed ? `Couldn't save the new order. ${failed.name} went back to its place.` : "";

export function DurableAgentList(props: {
  selectedId?: string;
  readingId?: string;
  now: number;
  relativeTime: (timestamp: number, now: number) => string;
  Menu: (props: { label: string; children: JSX.Element }) => JSX.Element;
  dismissMenu: () => void;
  announceFinish: (text: string) => void;
}) {
  const navigate = useNavigate();
  let focusLookup: AbortController | undefined;
  useBeforeLeave(() => focusLookup?.abort());
  onCleanup(() => focusLookup?.abort());

  async function openAgent(event: MouseEvent, id: string, gateway?: string) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    focusLookup?.abort();
    if (id === props.selectedId || gateway) return;

    event.preventDefault();
    const lookup = new AbortController();
    focusLookup = lookup;
    const thread = await fetchAgentFocus(id, lookup.signal).catch(() => null);
    if (lookup.signal.aborted) return;
    focusLookup = undefined;
    const query = thread ? "?" + new URLSearchParams({ thread }) : "";
    navigate(`/chat/${encodeURIComponent(id)}${query}`);
  }

  const saves = saverForViewer();
  const initialSave = saves.current();
  const [error, setError] = createSignal("");
  const [saveError, setSaveError] = createSignal(saveFailureMessage(initialSave.failed));
  const [announcement, setAnnouncement] = createSignal("");
  const hintId = createUniqueId();
  const [agents, { refetch }] = createResource(async () => {
    try {
      const items = await fetchAgents();
      if (Array.isArray(items)) return items;
    } catch { /* Show the read failure and retry on focus. */ }
    setError("Agents could not be loaded.");
    return [];
  }, { initialValue: [] });
  createEffect(on(finishedAgentTurns, (finished) => {
    if (!finished.length) return;
    const names = new Map(agents.latest.map(({ id, name }) => [id, name]));
    props.announceFinish(finished.map(({ id, unread }) =>
      (names.get(id) ?? id) + " finished." + (unread && props.readingId !== id ? " New message." : "")
    ).join(" "));
  }, { defer: true }));
  const [order, setOrder] = createSignal(initialSave.pending ? initialSave.order : []);
  let savedOrder: string[] = [];
  const [ready, setReady] = createSignal(initialSave.pending > 0);
  const [visible, setVisible] = createSignal(document.visibilityState === "visible");
  let list!: HTMLDivElement;
  let press: Press | undefined;
  let drag: Drag | undefined;
  let suppressClick = false;
  const animations = new WeakMap<HTMLElement, Animation[]>();
  const [pendingSaves, setPendingSaves] = createSignal(initialSave.pending);
  let orderRead = 0;
  async function refreshOrder() {
    if (pendingSaves() || drag) return;
    const request = ++orderRead;
    try {
      const ids = await readOrder();
      if (request !== orderRead) return;
      savedOrder = ids;
      setOrder(ids);
      setReady(true);
      setError((previous) => previous === orderLoadError ? "" : previous);
    } catch {
      if (request === orderRead) setError(orderLoadError);
    }
  }
  void refreshOrder();

  const displayed = createMemo(() => {
    const remaining = new Map(agents().map((agent) => [agent.id, agent]));
    const ordered = [];
    for (const id of order()) {
      const agent = remaining.get(id);
      if (!agent) continue;
      ordered.push(agent);
      remaining.delete(id);
    }
    return [...ordered, ...remaining.values()];
  }, [], {
    equals: (before, after) => before.length === after.length && before.every((agent, index) => agent === after[index]),
  });
  const displayedIds = createMemo(() => displayed().map(({ id }) => id));
  const agentsById = createMemo(() => new Map(agents().map((agent) => [agent.id, agent])));

  const refreshAgents = () => { void refetch(); };
  const onFocus = () => { refreshAgents(); void refreshOrder(); };
  const onVisibility = () => setVisible(document.visibilityState === "visible");
  createEffect(() => {
    const id = props.readingId;
    if (id && visible()) markAgentRead(id);
  });
  window.addEventListener("focus", onFocus);
  window.addEventListener("chat-projects-changed", refreshAgents);
  document.addEventListener("visibilitychange", onVisibility);
  onCleanup(() => {
    orderRead++;
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("chat-projects-changed", refreshAgents);
    document.removeEventListener("visibilitychange", onVisibility);
  });

  const rows = () => Array.from(list.children) as HTMLElement[];
  const snapshot = () => {
    const tops = new Map(rows().map((row) => [row, row.getBoundingClientRect().top]));
    if (press && drag) tops.set(press.row, drag.top);
    return tops;
  };
  const rowFor = (id: string) => rows().find((row) => row.dataset.agentId === id);

  function reveal(row: HTMLElement) {
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }

  function flip(first: Map<HTMLElement, number>, id: string, landed = false) {
    const elements = rows();
    const styles = getComputedStyle(list);
    const motion = (name: "shift" | "land") => ({
      duration: parseFloat(styles.getPropertyValue(`--t-${name}`)) || 0,
      easing: styles.getPropertyValue(`--ease-${name}`) || "ease",
    });
    const shift = motion("shift");
    const land = motion("land");
    for (const row of elements) animations.get(row)?.forEach((animation) => animation.cancel());
    const lead = rowFor(id);
    if (landed) lead?.classList.remove("landed");
    const distances = elements.map((row) => {
      const top = row.getBoundingClientRect().top;
      return (first.get(row) ?? top) - top;
    });
    elements.forEach((row, index) => {
      const delta = distances[index];
      const moving = row === lead ? land : shift;
      if (!moving.duration) return;
      const running: Animation[] = [];
      if (delta || row === lead) {
        const zIndex = row === lead ? "2" : "auto";
        running.push(row.animate([
          { transform: `translateY(${delta}px)`, zIndex },
          { transform: "none", zIndex },
        ], moving));
      }
      const link = row === lead && row.querySelector<HTMLElement>(".durable-agent-link");
      if (link) {
        running.push(link.animate([
          { transform: "scale(var(--lift-scale))", backgroundColor: "var(--dnd-lift-bg)", boxShadow: "var(--dnd-lift-shadow)" },
          { transform: "scale(1)", backgroundColor: getComputedStyle(link).backgroundColor, boxShadow: "none" },
        ], land));
      }
      if (running.length) animations.set(row, running);
    });
    if (landed && lead) lead.classList.add("landed");
  }

  function move(id: string, index: number, first = snapshot()) {
    const ids = displayedIds();
    const from = ids.indexOf(id);
    if (!ready() || drag || from === index || from < 0 || index < 0 || index >= ids.length) return false;
    const next = [...ids];
    next.splice(from, 1);
    next.splice(index, 0, id);
    const name = displayed()[from].name;
    orderRead++;
    setOrder(next);
    const row = rowFor(id);
    if (row) {
      row.querySelector("a")?.focus({ preventScroll: true });
      reveal(row);
    }
    flip(first, id, true);
    setAnnouncement(`${name} moved to position ${index + 1} of ${ids.length}.`);
    saves.submit({ ids: next, movedId: id, name }, savedOrder);
    return true;
  }

  onCleanup(saves.subscribe(({ order: next, pending, failed }) => {
    orderRead++;
    setPendingSaves(pending);
    if (pending || !failed) {
      if (!pending) savedOrder = next;
      setOrder(next);
      setSaveError(saveFailureMessage(failed));
      if (!failed) setError((previous) => previous === orderLoadError ? "" : previous);
      return;
    }
    const first = snapshot();
    const focused = document.activeElement;
    clearDrag();
    savedOrder = next;
    setOrder(next);
    if (focused instanceof HTMLAnchorElement && list.contains(focused)) focused.focus({ preventScroll: true });
    setAnnouncement("");
    setSaveError(saveFailureMessage(failed));
    const row = rowFor(failed.movedId);
    if (row) reveal(row);
    flip(first, failed.movedId, true);
  }));

  function positionDrag() {
    if (!press || !drag) return;
    const { items, from, card, originTop } = drag;
    const source = items[from];
    const box = list.getBoundingClientRect();
    const wanted = originTop + press.pointerY - press.y;
    drag.top = Math.max(box.top - 6, Math.min(wanted, box.bottom - source.height + 6));
    card.style.translate = `0 ${drag.top - originTop}px`;

    const center = drag.top - box.top + list.scrollTop + source.height / 2;
    let to = from;
    items.forEach(({ top, height }, index) => {
      const midpoint = top + height / 2;
      if ((index < from && index < to && center < midpoint)
        || (index > from && center > midpoint)) to = index;
    });
    if (to === drag.to) return;
    drag.to = to;
    const gap = items[1].top - items[0].top - items[0].height;
    const stride = source.height + gap;
    items.forEach(({ row, top, height }, index) => {
      let shift = 0;
      if (index === from) {
        const target = items[to];
        shift = target.top - top + (to > from ? target.height - height : 0);
      } else if (from < index && index <= to) shift = -stride;
      else if (to <= index && index < from) shift = stride;
      row.style.transform = shift ? `translateY(${shift}px)` : "";
    });
  }

  function autoScroll() {
    if (!press || !drag) return;
    const box = list.getBoundingClientRect();
    const edge = 44;
    const above = box.top + edge - press.pointerY;
    const below = press.pointerY - (box.bottom - edge);
    const speed = above > 0 ? -Math.min(1, above / edge) : Math.min(1, Math.max(0, below / edge));
    const before = list.scrollTop;
    if (speed) list.scrollTop += speed * 12;
    if (list.scrollTop !== before) positionDrag();
    drag.frame = requestAnimationFrame(autoScroll);
  }

  function startDrag() {
    if (!press?.row.isConnected) return;
    const { row, pointerId } = press;
    const items = rows().map((row) => ({ row, top: row.offsetTop, height: row.offsetHeight }));
    const from = items.findIndex((item) => item.row === row);
    if (from < 0 || items.length < 2) return;
    props.dismissMenu();
    const box = row.getBoundingClientRect();
    orderRead++;
    for (const { row } of items) animations.get(row)?.forEach((animation) => animation.cancel());
    const card = row.querySelector(".durable-agent-link")!.cloneNode(true) as HTMLElement;
    card.classList.remove("active");
    card.classList.add("durable-agent-drag-card");
    card.setAttribute("aria-hidden", "true");
    card.inert = true;
    Object.assign(card.style, { top: `${box.top}px`, left: `${box.left}px`, width: `${box.width}px` });
    document.body.append(card);
    drag = { card, items, from, to: from, originTop: box.top, top: box.top, frame: 0 };
    suppressClick = true;
    row.setPointerCapture(pointerId);
    row.classList.add("is-source");
    list.classList.add("is-dragging");
    document.documentElement.classList.add("durable-agent-grabbing");
    positionDrag();
    drag.frame = requestAnimationFrame(autoScroll);
  }

  function clearDrag() {
    const down = press;
    clearTimeout(down?.timer);
    press = undefined;
    if (!drag || !down) return;
    const { card, items, to, frame } = drag;
    drag = undefined;
    cancelAnimationFrame(frame);
    if (down.row.hasPointerCapture?.(down.pointerId)) down.row.releasePointerCapture(down.pointerId);
    card.remove();
    down.row.classList.remove("is-source");
    list.classList.remove("is-dragging");
    document.documentElement.classList.remove("durable-agent-grabbing");
    items.forEach(({ row }) => { row.style.transform = ""; });
    return { id: down.id, to };
  }

  function finishDrag(commit: boolean) {
    const first = drag && snapshot();
    const ended = clearDrag();
    if (!ended || !first) return;
    if (commit && move(ended.id, ended.to, first)) return;
    flip(first, ended.id);
  }

  function pointerDown(event: PointerEvent, id: string, row: HTMLDivElement) {
    if (!ready() || displayedIds().length < 2 || event.button !== 0 || !event.isPrimary || press) return;
    const touch = event.pointerType !== "mouse";
    press = { id, row, pointerId: event.pointerId, x: event.clientX, y: event.clientY, pointerY: event.clientY, touch };
    if (touch) press.timer = setTimeout(startDrag, 300);
  }

  function pointerMove(event: PointerEvent) {
    if (!press || event.pointerId !== press.pointerId) return;
    press.pointerY = event.clientY;
    if (drag) {
      positionDrag();
      return;
    }
    const distance = Math.hypot(event.clientX - press.x, event.clientY - press.y);
    if (press.touch) {
      if (distance > 8) finishDrag(false);
    } else if (distance > 4) startDrag();
  }

  const pointerUp = (event: PointerEvent) => {
    if (event.pointerId === press?.pointerId) finishDrag(true);
  };
  const pointerCancel = (event: PointerEvent) => {
    if (event.pointerId === press?.pointerId) finishDrag(false);
  };
  const windowBlur = () => finishDrag(false);
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !press) return;
    if (drag) event.preventDefault();
    finishDrag(false);
  };
  const resetClick = (event: PointerEvent) => { if (event.isPrimary && !press) suppressClick = false; };
  const ignoreDragClick = (event: MouseEvent) => {
    if (!suppressClick || event.detail === 0) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const touchMove = (event: TouchEvent) => { if (drag && event.cancelable) event.preventDefault(); };
  const contextMenu = (event: MouseEvent) => { if (press?.touch) event.preventDefault(); };
  window.addEventListener("pointermove", pointerMove);
  window.addEventListener("pointerup", pointerUp);
  window.addEventListener("pointercancel", pointerCancel);
  window.addEventListener("blur", windowBlur);
  window.addEventListener("keydown", escape);
  window.addEventListener("pointerdown", resetClick, true);
  window.addEventListener("click", ignoreDragClick, true);
  onMount(() => {
    list.addEventListener("touchmove", touchMove, { passive: false });
    list.addEventListener("contextmenu", contextMenu);
  });
  createEffect(() => {
    displayed();
    if (press) finishDrag(false);
  });
  onCleanup(() => {
    clearDrag();
    window.removeEventListener("pointermove", pointerMove);
    window.removeEventListener("pointerup", pointerUp);
    window.removeEventListener("pointercancel", pointerCancel);
    window.removeEventListener("blur", windowBlur);
    window.removeEventListener("keydown", escape);
    window.removeEventListener("pointerdown", resetClick, true);
    window.removeEventListener("click", ignoreDragClick, true);
    list.removeEventListener("touchmove", touchMove);
    list.removeEventListener("contextmenu", contextMenu);
  });

  return (
    <section class="sidebar-sessions durable-agent-list" aria-label="Your agents" aria-busy={agents.loading}>
      <div class="sessions-header">Agents</div>
      <Show when={saveError() || error()}>{(message) =>
        <div role="alert" class="durable-agent-error">{message()}</div>
      }</Show>
      <span class="durable-agent-sr-only" id={hintId}>Drag an agent, or press Option and the up or down arrow, to reorder.</span>
      <span class="durable-agent-sr-only" role="status" aria-live="polite">{announcement()}</span>
      <div class="sessions-list" role="list" aria-describedby={hintId} aria-busy={pendingSaves() > 0} ref={list}>
        <For each={displayedIds()}>{(id) => {
          const agent = () => agentsById().get(id);
          const name = () => agent()?.name ?? id;
          const gateway = () => agent()?.gateway;
          const gatewayTitle = () => {
            const host = gateway();
            return host ? `Runs on ${host} (linked gateway)` : undefined;
          };
          const index = () => displayedIds().indexOf(id);
          const entry = () => agentActivity(id);
          const timestamp = () => entry()?.lastMessageAt ?? entry()?.lastResponseAt ?? 0;
          const [phase, setPhase] = createSignal<"idle" | "working" | "closing" | "released">("idle");
          const [thread, setThread] = createSignal<string>();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const working = () => phase() === "working" || phase() === "closing";
          const canShowUnread = () => !!entry()?.unread && !entry()?.running && props.readingId !== id;
          const unread = () => !working() && canShowUnread();
          createEffect(on(entry, (activity) => {
            if (activity?.running) {
              clearTimeout(timer);
              setThread(activity.workingThread);
              setPhase("working");
            } else if (activity && phase() === "working") {
              const styles = window.getComputedStyle(list);
              const close = parseFloat(styles.getPropertyValue("--t-close"));
              const fade = parseFloat(styles.getPropertyValue("--t-fade")) || 280;
              if (close === 0 || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
                setPhase("idle");
              } else {
                setPhase("closing");
                timer = setTimeout(() => {
                  setPhase("released");
                  timer = setTimeout(() => setPhase("idle"), fade);
                }, Number.isNaN(close) ? 240 : close);
              }
            } else if (!activity) {
              clearTimeout(timer);
              setPhase("idle");
            }
          }));
          onCleanup(() => clearTimeout(timer));
          const status = () => working() ? (thread() ? `, Working in ${thread()}` : ", Working")
            : unread() ? ", New messages" : "";
          const subtitle = createMemo(() => {
            if (working()) return thread() ? { text: "Working in ", where: thread() } : { text: "Working…" };
            const activity = entry();
            if (activity?.threadReply) return { where: activity.threadReply.thread + ":", tail: " " + activity.threadReply.text };
            if (activity?.excerpt) return activity.ownExcerpt ? { who: "You:", tail: " " + activity.excerpt } : { text: activity.excerpt };
            return { text: agent()?.role?.trim() || agent()?.description || "" };
          });
          const selected = () => props.selectedId === id;
          return (
            <div class="session-row-wrap durable-agent-row" role="listitem" data-agent-id={id} classList={{
                unread: unread(), closing: phase() === "closing", released: phase() === "released",
                "to-unread": phase() === "closing" && canShowUnread(),
              }}
              onPointerDown={(event) => {
                if (!(event.target as Element).closest(".session-actions")) pointerDown(event, id, event.currentTarget);
              }}>
              <A href={`/chat/${encodeURIComponent(id)}`} class="session-row durable-agent-link" classList={{ active: selected() }}
                aria-current={selected() ? "page" : undefined} title={name()} draggable={false}
                onClick={(event) => void openAgent(event, id, gateway())}
                onKeyDown={(event) => {
                  if (!ready() || !event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
                  event.preventDefault();
                  move(id, index() + (event.key === "ArrowUp" ? -1 : 1));
                }}
              >
                <span class="durable-agent-avatar" title={gatewayTitle()}>
                  <span class="session-avatar"><AgentAvatarFill avatar={agent()?.avatar} agentId={id} draggable={false} /></span>
                  <Show when={gateway()}>
                    <span class="durable-agent-remote" aria-hidden="true"><i class="fa-solid fa-cloud" /></span>
                  </Show>
                </span>
                <span class="durable-agent-copy">
                  <span class="durable-agent-name" title={gatewayTitle()}>{name()}</span>
                  <Show when={gateway()}>{(host) => <span class="durable-agent-sr-only">, on {host()}</span>}</Show>
                  <span class="durable-agent-description">
                    {subtitle().text}
                    <Show when={subtitle().where}>{(where) => <span class="durable-agent-where">{where()}</span>}</Show>
                    <Show when={subtitle().who}>{(who) => <span class="durable-agent-who">{who()}</span>}</Show>
                    {subtitle().tail}
                  </span>
                </span>
                <span class="durable-agent-sr-only">{status()}</span>
                <span class="durable-agent-meta">
                  <Show when={!working() && timestamp() > 0}>
                    <time class="durable-agent-time" dateTime={new Date(timestamp()).toISOString()}>{props.relativeTime(timestamp(), props.now)}</time>
                  </Show>
                  <Show when={unread()}><span class="durable-agent-dot" aria-hidden="true" /></Show>
                  <Show when={working()}>
                    <span class="durable-agent-energy" aria-hidden="true">
                      <canvas ref={(canvas) => onCleanup(registerNova(canvas, list))} />
                    </span>
                  </Show>
                </span>
              </A>
              <props.Menu label={`${name()} menu`}>
                <button class="session-action" type="button" disabled={!ready() || index() === 0}
                  onClick={() => void move(id, index() - 1)}>Move up</button>
                <button class="session-action" type="button" disabled={!ready() || index() === displayedIds().length - 1}
                  onClick={() => void move(id, index() + 1)}>Move down</button>
              </props.Menu>
            </div>
          );
        }}</For>
      </div>
    </section>
  );
}
