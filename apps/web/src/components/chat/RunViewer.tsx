import { A } from "@solidjs/router";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import type { FeedDetail, FeedItem } from "@yoplai/shared/types";
import { fetchRunDetail, fetchRunWindow, type RunFeedWindow } from "../../api/feed";
import { showToast } from "../../lib/toast";
import { createAppViews } from "./appViews";
import { FeedTranscript } from "./FeedTranscript";
import { createFeedWindow, FEED_PAGE_SIZE } from "./feed-window";
import chatViewStyles from "./ChatView.css?inline";

export function RunViewer(props: { agentId: string; run: string }) {
  const lifetime = new AbortController();
  const signal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
  const [meta, setMeta] = createSignal<RunFeedWindow["run"]>();
  const feed = createFeedWindow(async (selector) => {
    const window = await fetchRunWindow(props.agentId, props.run, selector, FEED_PAGE_SIZE, signal());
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
        const toolCalls = value.toolCalls.map((call) => ({
          ...call, view: undefined, result: call.result && { ...call.result, view: undefined },
        }));
        setDetails((previous) => new Map(previous).set(item.id, { ...value, toolCalls }));
      }, () => requested.delete(item.id));
    },
  };
  const appViews = createAppViews(() => null, () => []);
  const copyCode = async (event: MouseEvent) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("button[data-copy-code]");
    if (!button?.dataset.copyCode) return;
    try {
      await navigator.clipboard.writeText(JSON.parse(button.dataset.copyCode));
      showToast("Code copied", "success");
    } catch {
      showToast("Could not copy code. Try again.", "error");
    }
  };

  return <div class="chat-view hero-sent run-view">
    <style>{chatViewStyles}</style>
    <main class="chat-main">
      <header class="run-banner">
        <Show when={meta()}>{(run) => <span>
          <i class="fa-regular fa-clock" aria-hidden="true" />{" "}
          <b>{run().name}</b> · {run().surface === "job" ? "scheduled run" : "webhook run"}, {new Date(run().startedAt).toLocaleString()}. Read-only: Main only shows its one-line result.
        </span>}</Show>
        <A href={`/chat/${encodeURIComponent(props.agentId)}`}>Back to Main</A>
      </header>
      <div class="chat-body">
        <div class="messages" onClick={(event) => void copyCode(event)}>
          <Show when={feed.hasBefore()}><button type="button" onClick={() => void feed.loadBefore()}>Load earlier messages</button></Show>
          <FeedTranscript agentId={props.agentId} feed={feed} details={detail} sending={false}
            mode="simple" appViews={appViews} onUserMessage={async () => {}} showUserActions />
          <Show when={feed.hasAfter()}><button type="button" onClick={() => void feed.loadAfter()}>Load later messages</button></Show>
        </div>
      </div>
    </main>
    <style>{`
      .run-banner { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 16px; margin: 12px max(18px, calc((100% - var(--transcript-width)) / 2 + 18px)); padding: 12px; background: var(--surface-1); border: 1px solid var(--border-subtle); border-radius: var(--radius-md); color: var(--text-secondary); font-size: 13px; }
      .run-banner a { color: var(--accent); margin-inline-start: auto; }
      @media (max-width: 768px) { .run-banner { margin-inline-start: 64px; } }
    `}</style>
  </div>;
}
