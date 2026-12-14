import { For, Show } from "solid-js";
import type { SubagentLogEvent } from "../api/types";
import { renderMarkdown } from "../lib/markdown";
import "./SubagentLogEntries.css";

type MonitorHistoryItem = {
  tone: "user" | "assistant" | "tool" | "system" | "error";
  title?: string;
  body: string;
  meta?: string;
  bodyFormat?: "markdown" | "mono";
};

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function getRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function titleFromType(type: string) {
  return type.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function toMonitorHistoryItem(
  event: SubagentLogEvent
): MonitorHistoryItem | null {
  const text = (
    event.text ??
    event.diff?.summary ??
    event.tool?.name ??
    ""
  ).trim();
  if (!text) return null;

  if (event.type === "stderr" || event.type === "error") {
    return { tone: "error", title: "Error", body: text, bodyFormat: "mono" };
  }

  if (event.type === "tool_call" || event.type === "tool_output") {
    return {
      tone: "tool",
      title: event.type === "tool_call" ? "Tool call" : "Tool output",
      meta: [event.tool?.name, event.tool?.id].filter(Boolean).join(" · "),
      body: text,
      bodyFormat: "mono",
    };
  }

  const parsed = parseJsonRecord(text);
  if (!parsed) {
    return {
      tone: event.type === "user" ? "user" : "assistant",
      body: text,
    };
  }

  const payload = getRecord(parsed.payload);
  if (parsed.type === "event_msg" && payload?.type === "user_message") {
    const message = typeof payload.message === "string" ? payload.message : "";
    return message ? { tone: "user", body: message } : null;
  }

  const item = getRecord(parsed.item);
  if (item?.type === "command_execution") {
    const command = typeof item.command === "string" ? item.command : "";
    const output =
      typeof item.aggregated_output === "string"
        ? item.aggregated_output.trim()
        : "";
    const status = typeof item.status === "string" ? item.status : "";
    const exitNumber =
      typeof item.exit_code === "number" ? item.exit_code : undefined;
    const exitCode = exitNumber !== undefined ? `exit ${exitNumber}` : status;
    return {
      tone:
        status === "completed" && exitNumber !== undefined && exitNumber !== 0
          ? "error"
          : "tool",
      title: status === "in_progress" ? "Running command" : "Command finished",
      meta: [command, exitCode].filter(Boolean).join(" · "),
      body:
        output || command || titleFromType(String(parsed.type ?? event.type)),
      bodyFormat: "mono",
    };
  }

  if (parsed.type === "thread.started") {
    const threadId =
      typeof parsed.thread_id === "string" ? parsed.thread_id : "";
    return {
      tone: "system",
      title: "Thread started",
      body: threadId || "Subagent session initialized.",
    };
  }

  if (parsed.type === "turn.started") {
    return {
      tone: "system",
      title: "Turn started",
      body: "Processing prompt.",
    };
  }

  if (parsed.type === "turn.completed") {
    return {
      tone: "system",
      title: "Turn completed",
      body: "Subagent turn finished.",
    };
  }

  const parsedType =
    typeof parsed.type === "string" ? parsed.type : String(event.type);
  return {
    tone: "system",
    title: titleFromType(parsedType),
    body: "Runtime event received.",
  };
}

function toMonitorHistory(events: SubagentLogEvent[]) {
  return events
    .map(toMonitorHistoryItem)
    .filter((item): item is MonitorHistoryItem => item !== null);
}

function MonitorHistoryBody(props: { item: MonitorHistoryItem }) {
  if (props.item.bodyFormat === "mono") {
    return <pre class="canvas-monitor-history-mono">{props.item.body}</pre>;
  }
  return (
    <div
      class="canvas-monitor-history-markdown"
      innerHTML={renderMarkdown(props.item.body, { breaks: true })}
    />
  );
}

export function SubagentLogEntries(props: { events: SubagentLogEvent[] }) {
  return <For each={toMonitorHistory(props.events)}>{(item) =>
    <div class={`canvas-monitor-history-entry ${item.tone}`}>
      <Show when={item.title}>{(title) => <div class="canvas-monitor-history-title">{title()}</div>}</Show>
      <Show when={item.meta}>{(meta) => <div class="canvas-monitor-history-meta">{meta()}</div>}</Show>
      <MonitorHistoryBody item={item} />
    </div>
  }</For>;
}
