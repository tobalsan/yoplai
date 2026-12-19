import { For, Show } from "solid-js";
import type { SubagentLogEvent } from "../api/types";
import { renderMarkdown } from "../lib/markdown";
import "./SubagentLogEntries.css";

type LogEntry = {
  title: string;
  body: string;
  error?: boolean;
  markdown?: boolean;
};

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "numeric", minute: "2-digit", second: "2-digit",
});

function getRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    return getRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

function toolCallText(name: string | undefined, text: string) {
  if (!name || name === text) return text;
  const args = parseJsonRecord(text);
  for (const key of ["path", "file_path", "command", "pattern", "query", "url"]) {
    if (typeof args?.[key] === "string") return `${name} ${args[key]}`;
  }
  return text ? `${name}\n${text}` : name;
}

function titleFromType(type: string) {
  return type.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function toLogEntry(event: SubagentLogEvent): LogEntry | null {
  const text = (event.text ?? event.diff?.summary ?? event.tool?.name ?? "").trim();
  if (event.type === "tool_call") {
    return { title: "Tool call", body: toolCallText(event.tool?.name, text) };
  }
  if (event.type === "tool_output") return { title: "Tool output", body: text };
  if (!text) return null;
  if (event.type === "stderr" || event.type === "error") {
    return { title: "Error", body: text, error: true };
  }
  if (event.type === "user") return { title: "Task", body: text };
  if (event.type === "assistant") return { title: "Message", body: text, markdown: true };

  const parsed = parseJsonRecord(text);
  if (!parsed) return { title: titleFromType(event.type), body: text };

  const payload = getRecord(parsed.payload);
  if (parsed.type === "event_msg" && payload?.type === "user_message") {
    const message = typeof payload.message === "string" ? payload.message : "";
    return message ? { title: "Task", body: message } : null;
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
      error: status === "completed" && exitNumber !== undefined && exitNumber !== 0,
      title: status === "in_progress" ? "Running command" : "Command finished",
      body: [[command, exitCode].filter(Boolean).join(" · "), output].filter(Boolean).join("\n")
        || titleFromType(String(parsed.type ?? event.type)),
    };
  }

  if (parsed.type === "thread.started") {
    const threadId =
      typeof parsed.thread_id === "string" ? parsed.thread_id : "";
    return {
      title: "Thread started",
      body: threadId || "Subagent session initialized.",
    };
  }

  if (parsed.type === "turn.started") {
    return {
      title: "Turn started",
      body: "Processing prompt.",
    };
  }

  if (parsed.type === "turn.completed") {
    return {
      title: "Turn completed",
      body: "Subagent turn finished.",
    };
  }

  const parsedType =
    typeof parsed.type === "string" ? parsed.type : String(event.type);
  return {
    title: titleFromType(parsedType),
    body: "Runtime event received.",
  };
}

export function SubagentLogEntries(props: { events: SubagentLogEvent[] }) {
  return <For each={props.events}>{(event) => {
    const entry = toLogEntry(event);
    if (!entry) return null;
    const timestamp = Date.parse(event.ts ?? "");
    const time = Number.isFinite(timestamp)
      ? clock.formatToParts(timestamp).filter(({ type }) => type !== "dayPeriod").map(({ value }) => value).join("").trim()
      : "";
    return <div class="subagent-log-entry" classList={{ "subagent-log-error": entry.error }}>
      <Show when={time}><time datetime={event.ts}>{time}</time></Show>
      <b class="subagent-log-kind">{entry.title}</b>
      <Show when={entry.body}>
        <Show when={entry.markdown} fallback={<pre class="subagent-log-content">{entry.body}</pre>}>
          <div class="subagent-log-message" innerHTML={renderMarkdown(entry.body, { breaks: true })} />
        </Show>
      </Show>
    </div>;
  }}</For>;
}
