import { Icon } from "../ui/Icon";
import { batch, createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { AgentMemory } from "@mage/shared/types";
import { formatTimestamp } from "../../lib/format";

const groups = [
  { kind: "open", title: "Open loops", icon: undefined },
  { kind: "decision", title: "Decisions", icon: "check" },
  { kind: "digest", title: "Summaries", icon: "text-align-start" },
] as const;
const openGroup = groups.slice(0, 1);
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const shortTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
type Topic = AgentMemory["topics"][number];
const topicKey = ({ id, title }: Topic) => JSON.stringify([id, title]);
type Drop = { topic: Topic } & (
  { phase: "confirming" } | { phase: "dropping" | "done" | "collapsing"; index: number }
);

export function memoryFraction(gauge?: AgentMemory["gauge"]) {
  return gauge?.ceilingTokens ? Math.max(0, Math.min(1, gauge.inputTokens / gauge.ceilingTokens)) : 0;
}

export function MemoryPanel(props: {
  agentName: string;
  data?: AgentMemory;
  fetchedAt?: number;
  loading: boolean;
  error?: boolean;
  retry(): void;
  jump(id: string): void;
  openThread(id: string): void;
  dropTopic(id: string, title: string): Promise<void>;
}) {
  const [expanded, setExpanded] = createSignal<string>();
  const [drop, setDrop] = createSignal<Drop>();
  const [dismissed, setDismissed] = createSignal(new Set<string>());
  const [dropError, setDropError] = createSignal<string>();
  let panel!: HTMLElement;
  let openHeading: HTMLHeadingElement | undefined;
  const [decisions, setDecisions] = createSignal(false);
  const [summaries, setSummaries] = createSignal(false);
  const [plan, setPlan] = createSignal(true);
  let animation: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const fraction = () => memoryFraction(props.data?.gauge);
  const full = () => fraction() >= 0.7;
  const busy = () => {
    const active = drop();
    return active !== undefined && active.phase !== "confirming";
  };
  const circles = () => Array.from(panel.querySelectorAll<HTMLButtonElement>(".memory-topic-circle"));
  const openTopics = createMemo(() => props.data?.topics.filter((topic) => topic.kind === "open"
    && !dismissed().has(topicKey(topic))) ?? []);
  const openRows = createMemo(() => {
    const topics = [...openTopics()];
    const active = drop();
    // A refresh can remove the confirmed topic before its feedback finishes.
    if (active && active.phase !== "confirming" && !topics.some((topic) => topicKey(topic) === topicKey(active.topic))) {
      topics.splice(active.index, 0, active.topic);
    }
    return topics;
  });
  const openCount = () => new Set(openRows().map(({ id }) => id)).size;
  const focusWithinPanel = (button?: HTMLButtonElement) => (button ?? (openHeading?.isConnected ? openHeading : panel)).focus();
  const focusCircle = (id: string) => queueMicrotask(() => {
    if (!panel.isConnected) return;
    focusWithinPanel(circles().find((button) => button.dataset.topicId === id));
  });
  const cancel = () => {
    const active = drop();
    if (active?.phase !== "confirming") return;
    setDrop(undefined);
    focusCircle(active.topic.id);
  };
  async function markDone(key: string) {
    const active = drop();
    if (active?.phase !== "confirming" || topicKey(active.topic) !== key) return;
    const index = openTopics().findIndex((topic) => topicKey(topic) === key);
    if (index < 0) { cancel(); return; }
    const pending = { topic: active.topic, index };
    setDrop({ ...pending, phase: "dropping" });
    try {
      await props.dropTopic(active.topic.id, active.topic.title);
    } catch {
      if (disposed) return;
      batch(() => { setDropError(key); setDrop(undefined); });
      focusCircle(active.topic.id);
      return;
    }
    if (disposed) return;
    const finish = () => {
      batch(() => {
        setDismissed((keys) => new Set(keys).add(key));
        if (expanded() === key) setExpanded(undefined);
        setDrop(undefined);
      });
      const remaining = circles();
      focusWithinPanel(remaining[index] ?? remaining.at(-1));
    };
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }
    setDrop({ ...pending, phase: "done" });
    animation = setTimeout(() => {
      setDrop({ ...pending, phase: "collapsing" });
      animation = setTimeout(finish, 240);
    }, 750);
  }
  onCleanup(() => { disposed = true; clearTimeout(animation); });
  createEffect(() => {
    const active = drop();
    if (active?.phase !== "confirming") return;
    const key = topicKey(active.topic);
    if (!openTopics().some((topic) => topicKey(topic) === key)) {
      cancel();
      return;
    }
    const outside = (event: MouseEvent) => {
      const row = event.target instanceof Element && event.target.closest<HTMLElement>("[data-memory-topic]");
      if (!row || !panel.contains(row) || row.dataset.memoryTopic !== key) cancel();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", escape, true);
    onCleanup(() => {
      document.removeEventListener("click", outside, true);
      document.removeEventListener("keydown", escape, true);
    });
  });
  return (
    <section ref={panel} class="memory-panel" aria-label={`What ${props.agentName} remembers`} aria-busy={props.loading} tabIndex={-1}>
      <Show when={props.error}>
        <div class="memory-error" role="status">Memory could not be loaded. <button type="button" onClick={props.retry}>Try again</button></div>
      </Show>
      <Show when={!props.data && !busy() && props.loading}><p role="status">Loading memory…</p></Show>
      <Show when={props.data}>
        <div class="memory-gauge" classList={{ "memory-full": full() }}>
          <div class="memory-gauge-top">
            <strong>{full() ? "Getting full" : "Plenty of room"}</strong>
            <Show when={props.fetchedAt}>{(time) => <time dateTime={new Date(time()).toISOString()}>Updated {shortTime.format(time())}</time>}</Show>
          </div>
          <p>When working memory fills up, {props.agentName} tidies it and keeps the conversation going.</p>
          <div class="memory-gauge-track" aria-hidden="true"><span style={{ width: `${fraction() * 100}%` }} /></div>
        </div>
      </Show>
      <For each={props.data ? groups : busy() ? openGroup : []}>{(group) => {
        const isOpen = group.kind === "open";
        const rows = createMemo(() => new Map((isOpen ? openRows() : props.data?.topics.filter((topic) => topic.kind === group.kind) ?? [])
          .map((topic) => [topicKey(topic), topic])));
        const [expandedGroup, setExpandedGroup] = group.kind === "decision" ? [decisions, setDecisions] : [summaries, setSummaries];
        return <div class="memory-group">
          <Show when={isOpen} fallback={
            <button type="button" class="memory-disclosure" aria-expanded={expandedGroup()} onClick={() => setExpandedGroup(!expandedGroup())}>
              <Icon name={expandedGroup() ? "chevron-down" : "chevron-right"} aria-hidden="true" />
              {group.title} <span class="memory-count">{rows().size}</span>
            </button>
          }>
            <h3 ref={openHeading} tabIndex={-1}>Open loops <span class="memory-count">{openCount()}</span></h3>
          </Show>
          <Show when={isOpen || expandedGroup()}>
          <Show when={rows().size} fallback={<p class="memory-empty">No {group.title.toLowerCase()} yet.</p>}>
            <For each={[...rows().keys()]}>{(key) => {
              const initial = rows().get(key)!;
              const topic = () => rows().get(key) ?? initial;
              const phase = () => {
                const active = drop();
                return isOpen && active && topicKey(active.topic) === key ? active.phase : undefined;
              };
              const showConfirm = () => phase() === "confirming" || phase() === "dropping";
              const done = () => phase() === "done" || phase() === "collapsing";
              const confirm = () => batch(() => {
                if (dropError() === key) setDropError(undefined);
                setDrop({ topic: topic(), phase: "confirming" });
              });
              return <div class="memory-topic" data-memory-topic={key} classList={{
                "memory-topic-open": isOpen,
                "memory-topic-done": done(),
                "memory-topic-collapsing": phase() === "collapsing",
              }}>
                <div class="memory-topic-inner">
                  <div class="memory-topic-heading" classList={{ "memory-topic-confirming": showConfirm() }}>
                    <Show when={isOpen}>
                      <button type="button" class="memory-topic-circle" data-topic-id={topic().id}
                        aria-label={`${done() ? "Marked done" : "Mark done"}: ${topic().title}`} aria-expanded={showConfirm()}
                        disabled={busy()}
                        onClick={() => showConfirm() ? cancel() : confirm()}>
                        <span aria-hidden="true" />
                      </button>
                    </Show>
                    <button type="button" class="memory-topic-toggle" aria-expanded={expanded() === key}
                      onClick={() => setExpanded(expanded() === key ? undefined : key)}>
                      <Show when={group.icon}>{(name) => <Icon name={name()} aria-hidden="true" />}</Show>
                      <span title={topic().title}>{topic().title}</span>
                      <Show when={!showConfirm() && topic().updatedAt !== null}><time>{shortDate.format(topic().updatedAt!)}</time></Show>
                    </button>
                    <Show when={showConfirm()}>
                      <div class="memory-topic-actions">
                        <button type="button" class="memory-topic-cancel" disabled={phase() === "dropping"} onClick={cancel}>Cancel</button>
                        <button type="button" class="memory-topic-mark-done" aria-label="Mark done" aria-busy={phase() === "dropping"}
                          aria-disabled={phase() === "dropping"} ref={(el) => queueMicrotask(() => { if (el.isConnected) el.focus(); })}
                          onClick={() => void markDone(key)}>
                          <span class="memory-topic-mark-label">Mark done</span>
                          <Show when={phase() === "dropping"}><span class="durable-thread-spin" aria-hidden="true" /></Show>
                        </button>
                      </div>
                    </Show>
                  </div>
                  <Show when={expanded() === key}>
                    <div class="memory-topic-content">
                      <p>{topic().note}</p>
                      <Show when={topic().refs[0]}>{(ref) =>
                        <blockquote>
                          <cite>{ref().sender ?? (ref().role === "assistant" ? props.agentName : "You")} · {formatTimestamp(ref().timestamp)}</cite>
                          <p>{ref().text}</p>
                        </blockquote>
                      }</Show>
                      <div class="memory-refs">
                        <For each={topic().refs}>{(ref) =>
                          <button type="button" aria-label={`Jump to message ${ref.id}`} onClick={() => props.jump(ref.id)}>#{ref.id}</button>
                        }</For>
                        <Show when={topic().threadId}>{(threadId) =>
                          <button type="button" aria-label={`Open thread for ${topic().title}`} onClick={() => props.openThread(threadId())}>
                            <Icon name="git-branch" aria-hidden="true" /> Open thread
                          </button>
                        }</Show>
                      </div>
                    </div>
                  </Show>
                  <Show when={dropError() === key}>
                    <div class="memory-topic-error" role="status">
                      Couldn't mark this done. <button type="button" disabled={busy()} onClick={confirm}>Try again</button>
                    </div>
                  </Show>
                </div>
              </div>;
            }}</For>
          </Show>
          </Show>
        </div>;
      }}</For>
      <Show when={props.data}>{(memory) => <div class="memory-plan">
        <button type="button" class="memory-disclosure" aria-expanded={plan()} onClick={() => setPlan(!plan())}>
          <Icon name={plan() ? "chevron-down" : "chevron-right"} aria-hidden="true" /> Plan
        </button>
        <Show when={plan()}>
          <Show when={memory().plan.goals.length || memory().plan.nextSteps.length} fallback={<p class="memory-empty">No plan yet.</p>}>
            <Show when={memory().plan.goals.length}>
              <h4>Goals</h4>
              <ul><For each={memory().plan.goals}>{(goal) => <li>{goal}</li>}</For></ul>
            </Show>
            <Show when={memory().plan.nextSteps.length}>
              <Show when={memory().plan.goals.length}><h4>Next steps</h4></Show>
              <ol><For each={memory().plan.nextSteps}>{(step) => <li>{step}</li>}</For></ol>
            </Show>
          </Show>
        </Show>
      </div>}</Show>
    </section>
  );
}
