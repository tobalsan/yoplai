import { Show } from "solid-js";
import { showToast } from "../../lib/toast";
import { createAppViews } from "./appViews";
import { FeedTranscript, type createFeedDetails } from "./FeedTranscript";
import type { createFeedWindow } from "./feed-window";

export async function copyTranscriptCode(event: MouseEvent) {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>("button[data-copy-code]");
  if (!button?.dataset.copyCode) return;
  try {
    await navigator.clipboard.writeText(JSON.parse(button.dataset.copyCode));
    showToast("Code copied", "success");
  } catch {
    showToast("Could not copy code. Try again.", "error");
  }
}

export function RunTranscript(props: {
  agentId: string;
  feed: ReturnType<typeof createFeedWindow>;
  details: ReturnType<typeof createFeedDetails>;
  showUserActions?: boolean;
}) {
  const appViews = createAppViews(() => null, () => []);
  return <div class="chat-body">
    <div class="messages" onClick={(event) => void copyTranscriptCode(event)}>
      <Show when={props.feed.hasBefore()}>
        <button type="button" onClick={() => void props.feed.loadBefore()}>Load earlier messages</button>
      </Show>
      <FeedTranscript agentId={props.agentId} feed={props.feed} details={props.details} sending={false}
        mode="simple" appViews={appViews} onUserMessage={async () => {}} showUserActions={props.showUserActions} />
      <Show when={props.feed.hasAfter()}>
        <button type="button" onClick={() => void props.feed.loadAfter()}>Load later messages</button>
      </Show>
    </div>
  </div>;
}
