import type { FeedDetail, FeedHit, FeedWindow, WsFeedMessage, WsRoomFeedMessage, WsSubagentChangedEvent } from "@mage/shared/types";
import { addGatewaySuffix } from "@mage/shared/agent-id-wire";
import { normalizeRoomFeed, type RoomScope } from "./rooms";
import { API_BASE, apiFetch } from "./core";
import { subscribeToRealtime } from "./realtime-client";

export type FeedSelector = { before?: string; after?: string; around?: string };

async function readFeed<T>(agentId: string, path: string, signal?: AbortSignal, team = false): Promise<T> {
  const response = await apiFetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}${team ? "/team-runs" : ""}/feed${path}`, { signal });
  if (!response.ok) throw Object.assign(new Error("Unable to read conversation feed"), { status: response.status });
  return response.json();
}

export function fetchFeedWindow(agentId: string, selector: FeedSelector, limit: number, signal?: AbortSignal, threadId?: string) {
  const query = new URLSearchParams({ limit: String(limit), ...selector });
  if (threadId) query.set("thread", threadId);
  return readFeed<FeedWindow>(agentId, `?${query}`, signal);
}

export function fetchFeedDetail(agentId: string, id: string, signal: AbortSignal, threadId?: string) {
  const query = threadId ? `?thread=${encodeURIComponent(threadId)}` : "";
  return readFeed<FeedDetail>(agentId, `/messages/${encodeURIComponent(id)}${query}`, signal);
}

export type RunFeedWindow = FeedWindow & {
  run: { name: string; surface: "job" | "webhook"; startedAt: number; status?: "done" | "unanswered" | "aborted" };
};

export function fetchRunWindow(agentId: string, run: string, selector: FeedSelector, limit: number, signal: AbortSignal) {
  const query = new URLSearchParams({ run, limit: String(limit), ...selector });
  return readFeed<RunFeedWindow>(agentId, `?${query}`, signal);
}

export function fetchTeamRunWindow(agentId: string, run: string, limit: number, signal: AbortSignal) {
  const query = new URLSearchParams({ run, limit: String(limit) });
  return readFeed<FeedWindow>(agentId, `?${query}`, signal, true);
}

export function fetchRunDetail(agentId: string, run: string, id: string, signal: AbortSignal) {
  const query = new URLSearchParams({ run });
  return readFeed<FeedDetail>(agentId, `/messages/${encodeURIComponent(id)}?${query}`, signal);
}

export async function searchFeed(agentId: string, text: string, signal: AbortSignal) {
  const query = new URLSearchParams({ q: text, limit: "20" });
  return (await readFeed<{ hits: FeedHit[] }>(agentId, `/search?${query}`, signal)).hits;
}

export function subscribeToFeed(
  agentId: string,
  limit: number,
  onFrame: (frame: WsFeedMessage) => void,
  onClose: () => void,
  onReconnect?: () => void,
  onSubagentChanged?: (event: WsSubagentChangedEvent) => void,
) {
  const stop = subscribeToRealtime({
    interests: [{ type: "feed", agentId, limit }, ...(onSubagentChanged ? [{ type: "subagents" as const }] : [])],
    onClose,
    onReconnect,
    onEvent: (event) => {
      if (event.type === "subagent_changed") onSubagentChanged?.(event);
      if (event.type === "feed_snapshot" || event.type === "feed_delta" || event.type === "feed_end") {
        if (!("agentId" in event)) return;
        onFrame(event);
        if (event.type === "feed_end") stop();
      }
    },
  });
  return stop;
}

export function subscribeToRoomFeed(
  room: RoomScope,
  limit: number,
  onFrame: (frame: WsRoomFeedMessage) => void,
  onClose: () => void,
  onRejected: () => void,
) {
  const roomId = room.gateway === undefined ? room.id : addGatewaySuffix(room.id, room.gateway);
  const stop = subscribeToRealtime({
    interests: [{ type: "room-feed", roomId, ...(room.threadId ? { threadId: room.threadId } : {}), limit }],
    onClose,
    onEvent(event) {
      if (event.type === "error") {
        onRejected();
        return;
      }
      if ("roomId" in event && (event.type === "feed_snapshot" || event.type === "feed_delta" || event.type === "feed_end")) {
        if (event.type === "feed_end") {
          onFrame(event);
          stop();
        } else onFrame(normalizeRoomFeed(event, room.gateway));
      }
    },
  });
  return stop;
}
