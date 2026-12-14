import type { McpAppView, McpAppViewReference } from "@yoplai/shared/types";
import type { WsSubagentChangedEvent } from "@yoplai/shared/types";
import type { WsDeviceApprovalRequest, WsDeviceApprovalResolved } from "@yoplai/shared";
import type { ActiveTurn } from "./agents";
import { dispatchWsEvent, wsDebug, type WsStreamEvent } from "./ws";
import {
  subscribeToRealtime,
  type RealtimeEvent,
  type RealtimeInterest,
  type RealtimeSubscription,
} from "./realtime-client";

export type SubscriptionCallbacks = {
  onText?: (text: string) => void;
  onThinking?: (text: string) => void;
  onToolCall?: (id: string, name: string, args: unknown, parentToolCallId?: string, view?: McpAppView) => void;
  onToolResult?: (
    id: string,
    name: string,
    content: string,
    isError: boolean,
    details?: { diff?: string },
    parentToolCallId?: string,
    view?: McpAppViewReference
  ) => void;
  onToolStart?: (toolName: string) => void;
  onToolEnd?: (toolName: string, isError: boolean) => void;
  onProgress?: (progress: { label: string; current?: number; total?: number; taskId?: string }) => void;
  onFileOutput?: (file: {
    fileId: string;
    filename: string;
    mimeType: string;
    size: number;
  }) => void;
  onActiveTurn?: (snapshot: ActiveTurn, sessionId?: string) => void;
  onDone?: () => void;
  onHistoryUpdated?: (sessionId?: string) => void;
  onSubagentChanged?: (event: WsSubagentChangedEvent) => void;
  onError?: (error: string) => void;
  onDeviceApprovalRequest?: (request: WsDeviceApprovalRequest) => void;
  onDeviceApprovalResolved?: (resolved: WsDeviceApprovalResolved) => void;
  /** The socket opened. It sends the subscription again after a drop. */
  onConnected?: () => void;
  /** The socket closed and the page did not stop it. */
  onDisconnected?: () => void;
};

export function subscribeToSession(
  agentId: string,
  sessionKey: string,
  callbacks: SubscriptionCallbacks,
  sessionId?: string,
  reconnect = false,
  deviceChat?: string,
): RealtimeSubscription {
  return subscribeToRealtime({
    interests: [{ type: "session", agentId, sessionKey, sessionId, deviceChat },
      ...(callbacks.onSubagentChanged ? [{ type: "subagents" as const }] : [])],
    reconnect,
    onOpen: () => {
      callbacks.onConnected?.();
      callbacks.onHistoryUpdated?.();
    },
    onClose: () => callbacks.onDisconnected?.(),
    onEvent: (event) => {
      if (event.type === "subagent_changed") {
        callbacks.onSubagentChanged?.(event);
        return;
      }
      const message = event as { type: string };
      if (message.type === "device_approval_request") {
        callbacks.onDeviceApprovalRequest?.(event as unknown as WsDeviceApprovalRequest);
        return;
      }
      if (message.type === "device_approval_resolved") {
        callbacks.onDeviceApprovalResolved?.(event as unknown as WsDeviceApprovalResolved);
        return;
      }
      dispatchWsEvent(event as WsStreamEvent, callbacks);
    },
    onError: () => callbacks.onError?.("Subscription connection error"),
  });
}

export type StatusCallbacks = {
  onStatus?: (agentId: string, status: "streaming" | "idle") => void;
  onError?: (error: string) => void;
  onReconnect?: () => void;
};

export type FileChangeCallbacks = {
  onFileChanged?: (projectId: string, file: string) => void;
  onAgentChanged?: (projectId: string) => void;
  onError?: (error: string) => void;
};

export type SubagentChangeCallbacks = {
  onSubagentChanged?: (event: Omit<WsSubagentChangedEvent, "type">) => void;
  onError?: (error: string) => void;
};

const statusSubscribers = new Set<StatusCallbacks>();
let statusCleanup: (() => void) | null = null;

function connectStatusSocket(): void {
  if (statusCleanup || statusSubscribers.size === 0) return;
  statusCleanup = subscribeToRealtime({
    interests: [{ type: "status" }],
    onReconnect: () => {
      for (const subscriber of statusSubscribers) subscriber.onReconnect?.();
    },
    onEvent: (event) => {
      if (event.type === "status") {
        if (wsDebug()) {
          console.log("[ws] status received:", event.agentId, event.status);
        }
        for (const subscriber of statusSubscribers) {
          subscriber.onStatus?.(event.agentId, event.status);
        }
        return;
      }
      if (event.type === "error") {
        for (const subscriber of statusSubscribers) {
          subscriber.onError?.(event.message);
        }
      }
    },
    onError: () => {
      for (const subscriber of statusSubscribers) {
        subscriber.onError?.("Status subscription connection error");
      }
    },
  });
}

function disconnectStatusSocket(): void {
  statusCleanup?.();
  statusCleanup = null;
}

const fileChangeSubscribers = new Set<FileChangeCallbacks>();
const subagentChangeSubscribers = new Set<SubagentChangeCallbacks>();
let projectCleanup: (() => void) | null = null;

function connectProjectSocket(): void {
  if (projectCleanup) return;
  if (
    fileChangeSubscribers.size === 0 &&
    subagentChangeSubscribers.size === 0
  ) {
    return;
  }

  const interests: RealtimeInterest[] = [{ type: "project" }];
  if (subagentChangeSubscribers.size > 0) {
    interests.push({ type: "subagents" });
  }
  projectCleanup = subscribeToRealtime({
    interests,
    onEvent: (event: RealtimeEvent) => {
      if (wsDebug()) {
        console.log("[ws] file event received:", event.type);
      }
      if (event.type === "file_changed") {
        for (const subscriber of fileChangeSubscribers) {
          subscriber.onFileChanged?.(event.projectId, event.file);
        }
        return;
      }
      if (event.type === "agent_changed") {
        for (const subscriber of fileChangeSubscribers) {
          subscriber.onAgentChanged?.(event.projectId);
        }
        return;
      }
      if (event.type === "subagent_changed") {
        for (const subscriber of subagentChangeSubscribers) {
          subscriber.onSubagentChanged?.({
            runId: event.runId,
            ...(event.agentId && { agentId: event.agentId }),
            parent: event.parent,
            status: event.status,
          });
        }
        return;
      }
      if (event.type === "error") {
        for (const subscriber of fileChangeSubscribers) {
          subscriber.onError?.(event.message);
        }
        for (const subscriber of subagentChangeSubscribers) {
          subscriber.onError?.(event.message);
        }
      }
    },
    onError: () => {
      for (const subscriber of fileChangeSubscribers) {
        subscriber.onError?.("File change subscription connection error");
      }
      for (const subscriber of subagentChangeSubscribers) {
        subscriber.onError?.("Subagent subscription connection error");
      }
    },
  });
}

function disconnectProjectSocket(): void {
  projectCleanup?.();
  projectCleanup = null;
}

export function subscribeToStatus(callbacks: StatusCallbacks): () => void {
  statusSubscribers.add(callbacks);
  connectStatusSocket();

  return () => {
    statusSubscribers.delete(callbacks);
    if (statusSubscribers.size === 0) {
      disconnectStatusSocket();
    }
  };
}

export function subscribeToFileChanges(
  callbacks: FileChangeCallbacks
): () => void {
  fileChangeSubscribers.add(callbacks);
  connectProjectSocket();

  return () => {
    fileChangeSubscribers.delete(callbacks);
    if (
      fileChangeSubscribers.size === 0 &&
      subagentChangeSubscribers.size === 0
    ) {
      disconnectProjectSocket();
    }
  };
}

export function subscribeToSubagentChanges(
  callbacks: SubagentChangeCallbacks
): () => void {
  subagentChangeSubscribers.add(callbacks);
  if (projectCleanup) {
    disconnectProjectSocket();
  }
  connectProjectSocket();

  return () => {
    subagentChangeSubscribers.delete(callbacks);
    if (
      fileChangeSubscribers.size === 0 &&
      subagentChangeSubscribers.size === 0
    ) {
      disconnectProjectSocket();
    } else if (subagentChangeSubscribers.size === 0) {
      disconnectProjectSocket();
      connectProjectSocket();
    }
  };
}
