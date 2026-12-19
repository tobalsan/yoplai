import { Icon } from "../ui/Icon";
import { createSignal, createEffect, createMemo, createContext, useContext, For, Index, onCleanup, Show, on, untrack, Switch, Match } from "solid-js";
import { toolLabel } from "@mage/shared/tool-labels";
import { toolLabelTemplates } from "../../lib/tool-labels";
import type { FullToolResultMessage, ContentBlock, FileBlock, ModelMeta, ActiveToolCall } from "../../api/types";
import type { CompactStatus } from "./createChatSession";
import { formatTimestamp } from "../../lib/format";
import { extractBlockText } from "../../lib/history";
import { renderMarkdown } from "../../lib/markdown";
import { formatFileSize, getFileIcon } from "../../lib/attachments";
import { McpAppView } from "./McpAppView";
import { CapturedFrameView } from "./FrameView";
import { appsAvailable } from "../../lib/capabilities";
import { groupActivityItems, lastFiveWords } from "../../lib/chat-activity";
import type { AppViews } from "./appViews";
import { Viewer } from "../viewer/Viewer";
import { isExtensionFrameView } from "./chat-history";

export const ChatReadOnlyContext = createContext(false);

export function CompactionSummary(props: { text: string; timestamp: number }) {
  return (
    <div class="message compaction-summary">
      <details>
        <summary>Compaction summary</summary>
        <AssistantText class="content compaction-summary-text markdown-content" text={props.text} />
      </details>
      <div class="message-time">{formatTimestamp(props.timestamp)}</div>
    </div>
  );
}


export function CompactStatusView(props: { status: CompactStatus | undefined }) {
  return (
    <Show when={props.status}>
      {(status) => (
        <div class={`message compact-status ${status().state}`}>
          <div class="content">{status().text}</div>
        </div>
      )}
    </Show>
  );
}

function formatJson(args: unknown): string {
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

function getToolResultText(result?: FullToolResultMessage): string {
  return (result?.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => extractBlockText((b as { text: unknown }).text))
    .join("\n");
}

function getToolInputSummary(toolName: string, args: unknown): string {
  if (args && typeof args === "object") {
    const record = args as Record<string, unknown>;
    if (typeof record.command === "string") return record.command;
    if (typeof record.path === "string") {
      return record.path.split("/").filter(Boolean).at(-1) ?? record.path;
    }
    if (typeof record.pattern === "string") return record.pattern;
    if (typeof record.query === "string") return record.query;
  }
  return toolName;
}

function truncateInline(value: string, max = 96): string {
  const singleLine = value.replace(/\s+/g, " ").trim();
  return singleLine.length > max
    ? `${singleLine.slice(0, Math.max(0, max - 1))}…`
    : singleLine;
}

function ToolLabelText(props: { label: string }) {
  const parts = () => props.label.split("`");
  return (
    <>
      <For each={parts()}>
        {(part, i) =>
          i() % 2 === 1 && i() < parts().length - 1 ? (
            <code class="tool-label-code">{part}</code>
          ) : (
            <>{i() % 2 === 1 ? `\`${part}` : part}</>
          )
        }
      </For>
    </>
  );
}

function ToolBlock(props: {
  name: string;
  arguments: unknown;
  result?: FullToolResultMessage;
  status?: "running" | "done" | "error";
}) {
  const argsText = () => formatJson(props.arguments);
  const resultText = () => getToolResultText(props.result);
  const failed = () => props.status === "error" || props.result?.isError;
  const summary = () =>
    truncateInline(toolLabel(props.name, props.arguments, toolLabelTemplates()));
  const [collapsed, setCollapsed] = createSignal(true);

  return (
    <div class={`tool-block ${failed() ? "error" : ""}`}>
      <button class="tool-header" onClick={() => setCollapsed(!collapsed())}>
        <Icon
          name="chevron-right" class="collapse-icon"
          classList={{ expanded: !collapsed() }}
          aria-hidden="true"
        />
        <span class="tool-title" title={props.name}>
          <ToolLabelText label={summary()} />
        </span>
      </button>
      <Show when={!collapsed()}>
        <div class="tool-body">
          <Show
            when={props.name === "bash"}
            fallback={
              <>
                <div class="tool-section-label">Input</div>
                <pre class="tool-code">{argsText()}</pre>
                <Show when={props.result}>
                  <div class="tool-section-label">Output</div>
                  <pre class="tool-code">{resultText() || "(no output)"}</pre>
                </Show>
              </>
            }
          >
            <div class="tool-section-label">Shell</div>
            <pre class="tool-code tool-terminal">
              {`$ ${getToolInputSummary(props.name, props.arguments)}${
                props.result ? `\n\n${resultText() || "(no output)"}` : ""
              }`}
            </pre>
          </Show>
          <Show when={props.result?.details?.diff}>
            <div class="tool-section-label">Diff</div>
            <pre class="tool-code">{props.result!.details!.diff}</pre>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function SimpleToolBlock(props: { name: string; arguments?: unknown }) {
  return (
    <div class="activity-line" title={props.name}>
      <ToolLabelText
        label={toolLabel(props.name, props.arguments, toolLabelTemplates())}
      />
    </div>
  );
}

export function McpAppToolRow(props: { agentId: string; gateway?: string; gatewayPending?: boolean; sessionId?: string | null; toolCallId: string; name: string; arguments?: unknown; result?: FullToolResultMessage; appViews: AppViews; onUserMessage?: (viewKey: string, text: string) => Promise<void> }) {
  if (useContext(ChatReadOnlyContext)) return <div class="mcp-app-tool-row"><Show when={getToolResultText(props.result)}><pre class="tool-code">{getToolResultText(props.result)}</pre></Show><p>Interactive view not available in a shared chat</p></div>;
  const view = () => props.appViews.viewOf(props.toolCallId);
  const file = () => {
    const current = view();
    return current ? props.appViews.shownFileOf(current.key) ?? current.latest.result?.view?.file : undefined;
  };
  const role = () => props.appViews.roleOf(props.toolCallId);
  const captured = () => !!view()?.calls.find((call) => call.id === props.toolCallId)?.result?.view;
  const dashboard = () => view()?.latest.result?.view?.resourceUri === "ui://yoplai/dashboard";
  const extensionFrame = () => isExtensionFrameView(view()?.latest.result?.view);
  const settled = () => !!props.result || captured();
  const inPanel = () => props.appViews.activeKey() === view()?.key;
  const hasTab = () => { const key = view()?.key; return !!key && props.appViews.isTab(key); };
  const title = () => {
    const latest = view()?.latest.result?.view;
    return latest?.title ?? latest?.file?.title ?? latest?.file?.filename ?? file()?.title ?? file()?.filename ?? (dashboard() ? "Dashboard" : latest?.server ?? "View");
  };
  const beforeUserOpen = (open: () => void) => props.appViews.beforeUserOpen ? props.appViews.beforeUserOpen(open) : open();
  function reveal() {
    const current = view();
    if (!current) return;
    const focus = (target: HTMLElement | null) => {
      target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      target?.focus();
    };
    if (props.appViews.isTab(current.key)) beforeUserOpen(() => {
      if (!props.appViews.isTab(current.key)) return;
      props.appViews.activate(current.key);
      focus(document.querySelector<HTMLElement>(".chat-side-panel"));
    });
    else focus(document.getElementById(`mcp-app-${current.host.id}`));
  }
  function expand() {
    const key = view()?.key;
    if (key) beforeUserOpen(() => props.appViews.open(key));
  }
  function beforeUserModeChange(change: () => void) {
    const key = view()?.key;
    if (key) beforeUserOpen(() => { if (view()?.key === key) change(); });
  }
  return <div class="mcp-app-tool-row" id={`mcp-app-${props.toolCallId}`} tabIndex={-1}>
    <Switch fallback={<p role="status">Loading view…</p>}>
      <Match when={(props.name === "dashboard_create" || props.name === "dashboard_update") && settled() && !captured()}>
        <pre class="tool-code">{getToolResultText(props.result)}</pre>
      </Match>
      <Match when={role() === "panel-card"}>
        <button type="button" class="mcp-app-panel-card" onClick={reveal}>
          <Show when={file()}><span class="file-icon" aria-hidden="true">{getFileIcon(file()!.mimeType)}</span></Show>
          <Show when={dashboard()}><Icon name="columns-2" aria-hidden="true" /></Show>
          <span>{title()} · {inPanel() ? "shown in the side panel" : "open in a side panel tab"}</span>
        </button>
      </Match>
      <Match when={role() === "link" && (!settled() || captured())}>
        <Show when={settled()} fallback={<p role="status">Updating view…</p>}>
          <button type="button" class="mcp-app-updated" disabled={inPanel()} onClick={reveal}><Icon name="eye" aria-hidden="true" />{title()} updated. {inPanel() ? "Displayed in side panel" : hasTab() ? "Show in side panel" : "Click to see it"}</button>
        </Show>
      </Match>
      <Match when={(dashboard() || extensionFrame()) && captured() && !!props.sessionId}>
        <CapturedFrameView kind={extensionFrame() ? "extension" : "dashboard"} agentId={props.agentId} gateway={props.gateway} gatewayPending={props.gatewayPending} sessionId={props.sessionId!} callId={() => view()!.latest.id} startCallId={props.appViews.shownCallOf(view()!.key)} onShown={(callId) => { const key = view()?.key; if (key) props.appViews.reportShown(key, callId); }} mode="inline" onExpand={expand} />
      </Match>
      <Match when={settled() && appsAvailable() !== undefined && (appsAvailable() === false || !captured() || props.sessionId !== undefined)}>
        <Show when={captured() && appsAvailable() === true && !!props.sessionId}
          fallback={<><pre class="tool-code">{getToolResultText(props.result)}</pre><p role="status">View unavailable</p></>}>
          <McpAppView agentId={props.agentId} sessionId={props.sessionId!} viewKey={view()!.key} callId={() => view()!.latest.id} text={view()?.latest.text ?? getToolResultText(props.result)} mode="inline" startCallId={props.appViews.shownCallOf(view()!.key)} fileOf={props.appViews.fileOf} onShown={(callId) => { const key = view()?.key; if (key) props.appViews.reportShown(key, callId); }} beforeUserModeChange={beforeUserModeChange} onDisplayMode={(mode) => {
            const key = view()?.key;
            if (mode === "fullscreen" && key) props.appViews.open(key);
          }} onUserMessage={props.onUserMessage ? (text) => props.onUserMessage!(view()!.key, text) : undefined} />
        </Show>
      </Match>
    </Switch>
  </div>;
}

function ToolRunSection(props: {
  tools: Extract<ActivityItem, { type: "tool" }>[];
  simple?: boolean;
  running: boolean;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const label = () => {
    const bash = props.tools.filter((t) => t.name === "bash").length;
    const kind =
      bash === props.tools.length ? "bash" : bash === 0 ? "tools" : "mixed";
    if (props.running) {
      return kind === "bash"
        ? "Running commands"
        : kind === "tools"
          ? "Calling tools"
          : "Running commands, calling tools";
    }
    return kind === "bash"
      ? "Ran commands"
      : kind === "tools"
        ? "Called tools"
        : "Ran commands, called tools";
  };
  return (
    <div class="activity-item">
      <button class="activity-line" onClick={() => setExpanded(!expanded())}>
        <Icon
          name="chevron-right" class="collapse-icon"
          classList={{ expanded: expanded() }}
          aria-hidden="true"
        />
        {label()}
      </button>
      <Show when={expanded()}>
        <div class="activity-tool-run">
          <Index each={props.tools.filter((tool) => !tool.parentToolCallId || !props.tools.some((parent) => parent.id === tool.parentToolCallId))}>
            {(tool) => {
              const children = () => props.tools.filter(
                (child) => child.parentToolCallId === tool().id && tool().id
              );
              return (
                <div class="tool-call-group">
                  {props.simple ? (
                    <SimpleToolBlock name={tool().name} arguments={tool().arguments} />
                  ) : (
                    <ToolBlock
                      name={tool().name}
                      arguments={tool().arguments}
                      result={tool().result}
                      status={tool().status}
                    />
                  )}
                  <Show when={children().length}>
                    <details class="nested-tool-calls">
                      <summary>{children().length} nested tool call{children().length === 1 ? "" : "s"}</summary>
                      <Index each={children()}>
                        {(child) => (
                          <ToolBlock
                            name={child().name}
                            arguments={child().arguments}
                            result={child().result}
                            status={child().status}
                          />
                        )}
                      </Index>
                    </details>
                  </Show>
                </div>
              );
            }}
          </Index>
        </div>
      </Show>
    </div>
  );
}

export type ActivityItem =
  | {
      type: "thinking";
      content: string;
      startedAt?: number;
      endedAt?: number;
      active?: boolean;
    }
  | {
      type: "tool";
      id?: string;
      parentToolCallId?: string;
      name: string;
      arguments?: unknown;
      result?: FullToolResultMessage;
      status?: "running" | "done" | "error";
      /** When the tool was called (epoch ms). */
      at?: number;
    };

export function ThinkingLine(
  props: Extract<ActivityItem, { type: "thinking" }>
) {
  const [expanded, setExpanded] = createSignal(false);
  const [ticker, setTicker] = createSignal(lastFiveWords(props.content));
  // Memo dedupes: props.active is re-read on every token, but the timer must
  // only restart when the boolean actually flips.
  const active = createMemo(() => Boolean(props.active));
  createEffect(
    on(active, (active) => {
      if (!active) return;
      setTicker(lastFiveWords(untrack(() => props.content)));
      const timer = window.setInterval(
        () => setTicker(lastFiveWords(props.content)),
        5000
      );
      onCleanup(() => window.clearInterval(timer));
    })
  );
  const duration = () =>
    props.startedAt && props.endedAt
      ? Math.max(0, Math.round((props.endedAt - props.startedAt) / 1000))
      : undefined;
  const label = () =>
    props.active
      ? ticker() || "Thinking"
      : duration() !== undefined
        ? `Thought for ${duration()}s`
        : "Thought";
  return (
    <div class="activity-item">
      <button class="activity-line" onClick={() => setExpanded(!expanded())}>
        <Icon
          name="chevron-right" class="collapse-icon"
          classList={{ expanded: expanded() }}
          aria-hidden="true"
        />
        {label()}
      </button>
      <Show when={expanded()}>
        <div class="activity-thinking-content">{props.content}</div>
      </Show>
    </div>
  );
}

export function ActivityGroup(props: {
  items: ActivityItem[];
  simple?: boolean;
  streaming?: boolean;
  /** Agent is still producing activity in this group. */
  working?: boolean;
}) {
  const [expanded, setExpanded] = createSignal(Boolean(props.streaming));
  createEffect(() => {
    if (props.streaming) setExpanded(true);
    else setExpanded(false);
  });
  const segments = createMemo(
    () => {
      const out: (
        | { kind: "thinking"; index: number }
        | { kind: "tools"; start: number; end: number }
      )[] = [];
      props.items.forEach((item, index) => {
        if (item.type === "thinking") {
          out.push({ kind: "thinking", index });
          return;
        }
        const last = out[out.length - 1];
        if (last?.kind === "tools" && last.end === index) last.end = index + 1;
        else out.push({ kind: "tools", start: index, end: index + 1 });
      });
      return out;
    }
  );
  const summary = () => {
    const tools = props.items.filter((item) => item.type === "tool").length;
    // Wall-clock span from first to last known activity timestamp.
    const starts: number[] = [];
    const ends: number[] = [];
    for (const item of props.items) {
      if (item.type === "thinking") {
        if (item.startedAt) starts.push(item.startedAt);
        if (item.endedAt) ends.push(item.endedAt);
      } else {
        if (item.at) {
          starts.push(item.at);
          ends.push(item.at);
        }
        if (item.result?.timestamp) ends.push(item.result.timestamp);
      }
    }
    const span =
      starts.length && ends.length
        ? Math.max(...ends) - Math.min(...starts)
        : 0;
    const label = props.working
      ? "Working"
      : span > 0
        ? `Worked for ${Math.round(span / 1000)}s`
        : "Worked";
    return tools
      ? `${label} · ${tools} tool call${tools === 1 ? "" : "s"}`
      : label;
  };
  return (
    <div class="activity-group">
      <button
        class="activity-group-header"
        onClick={() => setExpanded(!expanded())}
      >
        <Icon
          name="chevron-right" class="collapse-icon"
          classList={{ expanded: expanded() }}
          aria-hidden="true"
        />
        {summary()}
      </button>
      <Show when={expanded()}>
        <div class="activity-group-items">
          <Index each={segments()}>
            {(segment) => {
              const thinking = () => {
                const seg = segment();
                return (seg.kind === "thinking"
                  ? props.items[seg.index]
                  : undefined) as
                  | Extract<ActivityItem, { type: "thinking" }>
                  | undefined;
              };
              const tools = () => {
                const seg = segment();
                return seg.kind === "tools"
                  ? (props.items.slice(seg.start, seg.end) as Extract<
                      ActivityItem,
                      { type: "tool" }
                    >[])
                  : [];
              };
              return (
                <Switch>
                  <Match when={segment().kind === "thinking" && thinking()}>
                    <ThinkingLine
                      type="thinking"
                      content={thinking()!.content}
                      startedAt={thinking()!.startedAt}
                      endedAt={thinking()!.endedAt}
                      active={thinking()!.active}
                    />
                  </Match>
                  <Match when={segment().kind === "tools"}>
                    <ToolRunSection
                      tools={tools()}
                      simple={props.simple}
                      running={
                        Boolean(props.working) &&
                        segment().kind === "tools" &&
                        (segment() as { end: number }).end ===
                          props.items.length
                      }
                    />
                  </Match>
                </Switch>
              );
            }}
          </Index>
        </div>
      </Show>
    </div>
  );
}


// Render content blocks for full mode
export function ContentBlocks(props: {
  blocks: ContentBlock[];
  timestamp?: number;
  toolResultsMap?: Map<string, FullToolResultMessage>;
  hidesFileCard?: (fileId: string) => boolean;
}) {
  const segments = () =>
    groupActivityItems(
      props.blocks,
      (block) => block.type === "thinking" || block.type === "toolCall"
    );
  return (
    <div class="content-blocks">
      <For each={segments()}>
        {(segment) => {
          if (segment.kind === "activity") {
            return (
              <ActivityGroup
                items={segment.items.map((block) =>
                  block.type === "thinking"
                    ? { type: "thinking" as const, content: block.thinking }
                    : (() => {
                        const tool = block as Extract<
                          ContentBlock,
                          { type: "toolCall" }
                        >;
                        return {
                          type: "tool" as const,
                          id: tool.id,
                          parentToolCallId: tool.parentToolCallId,
                          name: tool.name,
                          arguments: tool.arguments,
                          result: props.toolResultsMap?.get(tool.id),
                        };
                      })()
                )}
              />
            );
          }
          const block = segment.item;
          if (block.type === "text")
            return (
              <AssistantText class="block-text markdown-content" text={block.text} />
            );
          if (block.type === "file") return <TranscriptFileCard file={block} hidesFileCard={props.hidesFileCard} />;
          return null;
        }}
      </For>
    </div>
  );
}

export function FileAttachmentList(props: { files?: FileBlock[] }) {
  const readOnly = useContext(ChatReadOnlyContext);
  return (
    <Show when={props.files && props.files.length > 0}>
      <div class="message-files">
        <For each={props.files ?? []}>
          {(file) => (
            <div class="message-file-pill">
              <span class="file-icon">{getFileIcon(file.mimeType)}</span>
              <span class="file-name" title={file.filename}>
                {file.filename}
              </span>
              <Show when={!readOnly && formatFileSize(file.size)}>
                {(size) => <span class="file-size">{size()}</span>}
              </Show>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}

function isInlineImage(file: FileBlock): boolean {
  return file.direction === "outbound" &&
    ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.mimeType.toLowerCase());
}

export function TranscriptFileCard(props: { file: FileBlock; hidesFileCard?: (fileId: string) => boolean }) {
  const readOnly = useContext(ChatReadOnlyContext);
  return <Show when={readOnly || props.file.direction !== "outbound" || !props.hidesFileCard?.(props.file.fileId)}><FileCard file={props.file} /></Show>;
}

export function FileCard(props: { file: FileBlock }) {
  if (useContext(ChatReadOnlyContext)) return <FileAttachmentList files={[props.file]} />;
  const href = () => `/api/media/download/${props.file.fileId}`;
  const [imageFailed, setImageFailed] = createSignal(false);
  const [lightboxOpen, setLightboxOpen] = createSignal(false);
  createEffect(on(href, () => setImageFailed(false)));
  return (
    <div class="file-output">
      <Show when={isInlineImage(props.file) && !imageFailed()}>
        <button type="button" class="file-image-preview" aria-label={`Open ${props.file.filename}`} onClick={(event) => {
          event.currentTarget.focus();
          setLightboxOpen(true);
        }}>
          <img src={href()} alt={props.file.filename} loading="lazy" onError={() => setImageFailed(true)} />
        </button>
      </Show>
      <Show when={lightboxOpen()}>
        <Viewer items={[{ url: href(), name: props.file.filename, kind: "image" }]} onClose={() => setLightboxOpen(false)} />
      </Show>
      <div class={`file-card ${props.file.direction}`}>
        <span class="file-icon">{getFileIcon(props.file.mimeType)}</span>
        <div class="file-card-body">
          <div class="file-card-name" title={props.file.filename}>
            {props.file.filename}
          </div>
          <div class="file-card-meta">
            {[props.file.mimeType, formatFileSize(props.file.size)]
              .filter(Boolean)
              .join(" · ")}
          </div>
        </div>
        <Show when={props.file.direction === "outbound"}>
          <a class="file-download" href={href()} download="">
            Download
          </a>
        </Show>
      </div>
    </div>
  );
}

// Model meta display
export function ModelMetaDisplay(props: { meta: ModelMeta }) {
  const usage = props.meta.usage;
  const cacheTokens =
    usage &&
    (typeof usage.cacheRead === "number" ? usage.cacheRead : 0) +
      (typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0);
  return (
    <div class="model-meta">
      <span class="meta-model">{props.meta.model ?? "unknown"}</span>
      {usage && (
        <span class="meta-tokens">
          {usage.input}
          {cacheTokens ? `+${cacheTokens} cache` : ""}→{usage.output} tok
        </span>
      )}
    </div>
  );
}

// Active tool indicator during streaming
export function ActiveToolIndicator(props: { tools: ActiveToolCall[] }) {
  return (
    <div class="active-tools">
      <For each={props.tools}>
        {(tool) => (
          <div class={`active-tool ${tool.status}`}>
            <span class="tool-icon">
              {tool.status === "running"
                ? "⟳"
                : tool.status === "error"
                  ? "✗"
                  : "✓"}
            </span>
            <span class="tool-name">{tool.toolName}</span>
          </div>
        )}
      </For>
    </div>
  );
}


export function AssistantText(props: { text: string; class: string; options?: Parameters<typeof renderMarkdown>[1] }) {
  const readOnly = useContext(ChatReadOnlyContext);
  return <div class={props.class} innerHTML={renderMarkdown(props.text, { ...props.options, filesAsText: readOnly })} />;
}

export function renderUserMarkdown(text: string) {
  return renderMarkdown(text, { copyCode: true, filesAsText: true });
}

export function UserText(props: { text: string }) {
  return <div class="content markdown-content" innerHTML={renderUserMarkdown(props.text)} />;
}
