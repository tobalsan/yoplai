import { Icon } from "../ui/Icon";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { SubagentRun } from "@mage/shared/types";
import type { SubagentLogEvent } from "../../api/types";
import { fetchChatSubagentLogs } from "../../api/subagents";
import { SubagentLogEntries } from "../SubagentLogEntries";
import type { ChatSubagents } from "./chat-subagents";

export function ChatSubagentLog(props: { chat: ChatSubagents; run: SubagentRun }) {
  const [events, setEvents] = createSignal<SubagentLogEvent[]>();
  const [failed, setFailed] = createSignal(false);
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());
  let cursor = 0;
  let fetching = false;
  let queued = false;
  async function refresh() {
    if (lifetime.signal.aborted) return;
    if (fetching) {
      queued = true;
      return;
    }
    fetching = true;
    try {
      const result = await fetchChatSubagentLogs(props.chat.agentId, props.run.id, cursor,
        AbortSignal.any([lifetime.signal, AbortSignal.timeout(4500)]));
      if (lifetime.signal.aborted) return;
      cursor = result.cursor;
      setEvents((current) => result.events.length ? [...(current ?? []), ...result.events] : current ?? []);
      setFailed(false);
    } catch {
      if (!lifetime.signal.aborted) setFailed(true);
    } finally {
      fetching = false;
      if (queued) {
        queued = false;
        void refresh();
      }
    }
  }
  createEffect(() => {
    props.chat.logRevision();
    void refresh();
  });
  return <div class="panel-surface">
    <header class="panel-surface-header">
      <h2 aria-label={`${props.run.label} · Log`}>
        {props.run.label}{" "}<span class="subagent-log-title-suffix">· Log</span>
      </h2>
      <button type="button" class="chat-toolbar-button" aria-label="Close log" onClick={() => props.chat.openLog(undefined)}>
        <Icon name="x" aria-hidden="true" />
      </button>
    </header>
    <div class="panel-surface-body subagent-log-entries">
      <Show when={failed()}><div class="feed-subagent-error" role="alert">Couldn’t load the subagent log.</div></Show>
      <Show when={events()?.length} fallback={<Show when={!failed()}>
        <p role="status">{events() ? "No log entries yet." : "Loading log…"}</p>
      </Show>}>
        <SubagentLogEntries events={events() ?? []} />
      </Show>
    </div>
  </div>;
}
