import { Icon } from "../ui/Icon";
import { A } from "@solidjs/router";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import type { FeedDetail, FeedItem, FeedToolCall } from "@mage/shared/types";
import { fetchRunDetail, fetchRunWindow, type RunFeedWindow } from "../../api/feed";
import { RunTranscript } from "./RunTranscript";
import { createFeedWindow, FEED_PAGE_SIZE } from "./feed-window";
import chatViewStyles from "./ChatView.css?inline";

const runTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function withoutView(call: FeedToolCall): FeedToolCall {
  return { ...call, view: undefined, result: call.result && { ...call.result, view: undefined } };
}

export function RunViewer(props: { agentId: string; run: string }) {
  const lifetime = new AbortController();
  const signal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
  const [meta, setMeta] = createSignal<RunFeedWindow["run"]>();
  const feed = createFeedWindow(async (selector) => {
    const window = await fetchRunWindow(props.agentId, props.run, selector, FEED_PAGE_SIZE, signal());
    if (!window.run) throw new Error("This gateway cannot open runs.");
    if (!lifetime.signal.aborted) setMeta(window.run);
    return { ...window, live: null };
  });
  onMount(() => void feed.openTail());
  onCleanup(() => {
    lifetime.abort();
    feed.dispose();
  });

  const requested = new Set<string>();
  const [details, setDetails] = createSignal(new Map<string, FeedDetail>());
  const detail = {
    get: (item: FeedItem) => details().get(item.id),
    load(item: FeedItem) {
      if (item.role !== "assistant" || !item.toolCallCount || requested.has(item.id)) return;
      requested.add(item.id);
      void fetchRunDetail(props.agentId, props.run, item.id, signal()).then((value) => {
        if (lifetime.signal.aborted) return;
        const toolCalls = value.toolCalls.map(withoutView);
        const parts = value.parts?.map((part) => part.type === "tool" ? { ...part, call: withoutView(part.call) } : part);
        setDetails((previous) => new Map(previous).set(item.id, { ...value, toolCalls, parts }));
      }, () => requested.delete(item.id));
    },
  };
  return <div class="chat-view hero-sent run-view">
    <style>{chatViewStyles}</style>
    <main class="chat-main">
      {/* Same read-only header as older chats: label, title, one action. */}
      <header class="run-banner">
        <div class="run-heading">
          <Show when={meta()} fallback={<span>Run, read-only</span>}>{(run) => <>
            <span>{run().surface === "job" ? "Scheduled run" : "Webhook run"} · {runTime.format(run().startedAt)} · read-only</span>
            <h1>{run().name}</h1>
          </>}</Show>
        </div>
        <A class="run-back" href={`/chat/${encodeURIComponent(props.agentId)}`}>
          <Icon name="arrow-left" aria-hidden="true" />Back to Main
        </A>
      </header>
      <RunTranscript agentId={props.agentId} feed={feed} details={detail} showUserActions />
    </main>
    <style>{`
      .run-banner { display: flex; align-items: center; justify-content: space-between; gap: 12px 16px; padding: 16px max(18px, calc((100% - var(--transcript-width)) / 2 + 18px)); border-bottom: 1px solid var(--surface-2); }
      .run-heading { min-width: 0; }
      .run-heading span { color: var(--text-secondary); font-size: 13px; }
      .run-heading h1 { margin: 4px 0 0; color: var(--text-primary); font-size: 16px; font-weight: 600; overflow-wrap: anywhere; }
      .run-back { flex: none; display: inline-flex; align-items: center; gap: 8px; min-height: 36px; padding: 0 14px; border: 1px solid var(--border-default); border-radius: 8px; color: var(--text-primary); font-size: 13px; text-decoration: none; }
      .run-back:hover { background: var(--surface-2); }
      .run-back:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
      .run-back .lucide { width: 12px; height: 12px; color: var(--ink-muted, var(--text-secondary)); }
      @media (max-width: 768px) { .run-banner { padding-inline: 16px; } }
    `}</style>
  </div>;
}
