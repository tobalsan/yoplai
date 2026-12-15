import { basename } from "node:path";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function oneLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function truncate(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join("").trimEnd() + "…" : text;
}

function prose(value: unknown): string {
  if (typeof value !== "string") return "";
  let fence: string | undefined;
  for (const raw of value.split(/\r?\n/)) {
    const marker = /^(`{3,}|~{3,})(.*)$/.exec(raw.trim());
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2]) fence = undefined;
      continue;
    }
    if (fence) continue;
    const line = oneLine(raw).replace(/^(?:(?:#{1,6}|[-*+]|\d+[.)])\s+)+/, "");
    if (!line || /^[{[|]/.test(line) || /\s\|\s|\|$/.test(line)) continue;
    try {
      JSON.parse(line);
      continue;
    } catch {
      return truncate(line, 120);
    }
  }
  return "";
}

function shellSummary(value: unknown): string {
  let command = oneLine(value);
  const wrapped = /^(?:[\w./-]+\/)?(?:bash|sh|zsh)\s+-(?:lc|c)\s+(['"])([\s\S]*)\1$/.exec(command);
  if (wrapped) command = wrapped[2].trim();

  const tokens = /^(?:[A-Za-z_]\w*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[\w./:@+=,-]*)\s+)*([\w./+-]+)(?:\s+([a-z]+)(?=\s|$))?(?=\s|$)/.exec(command);
  if (!tokens) return "Running command";
  const program = basename(tokens[1]);
  return program ? ["Running", program, tokens[2]].filter(Boolean).join(" ") : "Running command";
}

function toolSummary(name: string, input: Record<string, unknown> = {}): string {
  switch (name.toLowerCase()) {
    case "read": {
      const file = basename(oneLine(input.path ?? input.file_path));
      return file ? `Reading ${file}` : "Reading file";
    }
    case "grep":
    case "websearch":
    case "web_search": {
      const query = truncate(oneLine(input.pattern ?? input.query), 60);
      return query ? `Searching "${query}"` : "Searching";
    }
    case "webfetch":
    case "fetch":
      try {
        return `Fetching ${new URL(oneLine(input.url)).host || "URL"}`;
      } catch {
        return "Fetching URL";
      }
    case "bash":
      return shellSummary(input.command);
    default:
      return `Using ${name}`;
  }
}

export function formatProgressLine(event: unknown): { kind: "text" | "tool"; text: string } | null {
  const raw = record(event);
  const item = record(raw?.item);
  if (raw?.type === "item.started" && item?.type === "command_execution") {
    return { kind: "tool", text: truncate(shellSummary(item.command), 120) };
  }

  const payload = record(raw?.payload);
  const message = record(raw?.message);
  let text = "";
  let tool: Record<string, unknown> | undefined;
  if (raw?.type === "item.completed" && item?.type === "agent_message") {
    text = prose(item.text);
  } else if (raw?.type === "event_msg" && payload?.type === "agent_message") {
    text = prose(payload.message);
  } else if (raw?.type === "text" && record(raw.part)?.type === "text") {
    text = prose(record(raw.part)?.text);
  } else if (raw?.type === "assistant" || (raw?.type === "message_end" && message?.role === "assistant")) {
    const blocks = Array.isArray(message?.content) ? message.content.map(record) : [];
    text = prose(blocks.filter((block) => block?.type === "text").map((block) => block?.text).join("\n"));
    const toolType = raw.type === "assistant" ? "tool_use" : "toolCall";
    tool = blocks.find((block) => block?.type === toolType);
  }

  if (text) return { kind: "text", text };
  const name = oneLine(tool?.name);
  if (!name) return null;
  return { kind: "tool", text: truncate(toolSummary(name, record(tool?.input ?? tool?.arguments)), 120) };
}
