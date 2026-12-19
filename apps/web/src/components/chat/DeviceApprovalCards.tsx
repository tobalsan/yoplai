import { createMemo, For, Show, type JSX } from "solid-js";
import type { WsDeviceApprovalRequest } from "@mage/shared";
import { Button } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { ThreadWorking } from "./ThreadWorking";
import type { DeviceApprovalItem } from "./createChatSession";

type ApprovalArguments = { command?: unknown; path?: unknown; content?: unknown; edits?: unknown };

// Control characters (but not new line and tab), format, surrogate, private, unassigned, and line separator characters,
// default-ignorable characters (variation selectors, tag characters, U+034F, U+2061), and the backslash.
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\\]/gu;
const CUT_MARK = "… (cut)";

/** The agent selects these texts. Each hidden character shows as an escape such as \u202E. A backslash shows as two. */
function escapeHidden(value: string): string {
  return value.replace(HIDDEN, (char) => {
    if (char === "\\") return "\\\\";
    const code = (char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
    return code.length > 4 ? `\\u{${code}}` : `\\u${code}`;
  });
}

function text(value: unknown): string {
  if (typeof value === "string") return escapeHidden(value);
  try {
    return escapeHidden(JSON.stringify(value, null, 2) ?? "");
  } catch {
    return escapeHidden(String(value));
  }
}

const ACTIONS = new Map<string, { action: string; icon: IconName }>([
  ["device_bash", { action: "run a command", icon: "terminal" }],
  ["device_write", { action: "write a file", icon: "pencil" }],
  ["device_edit", { action: "edit a file", icon: "pencil" }],
  ["device_read", { action: "read a file", icon: "file-text" }],
]);

function argumentsOf(request: WsDeviceApprovalRequest): ApprovalArguments {
  return request.arguments && typeof request.arguments === "object" ? (request.arguments as ApprovalArguments) : {};
}

function Block(props: { label?: string; value: unknown; limited: boolean }): JSX.Element {
  const shown = () => text(props.value);
  return (
    <div class="device-approval-block">
      <Show when={props.label}><div class="device-approval-label">{props.label}</div></Show>
      <pre class="device-approval-text">{shown()}</pre>
      <Show when={props.limited && shown().includes(CUT_MARK)}>
        <p class="device-approval-warning">This card does not show all of the text. The call uses the full text.</p>
      </Show>
    </div>
  );
}

function Detail(props: { request: WsDeviceApprovalRequest }): JSX.Element {
  const args = () => argumentsOf(props.request);
  const command = () => (
    <>
      <Block value={args().command} limited={false} />
      <Show when={typeof props.request.cwd === "string" && props.request.cwd !== ""}>
        <p class="device-approval-cwd">in <code>{escapeHidden(props.request.cwd)}</code></p>
      </Show>
    </>
  );
  return (
    <Show when={props.request.tool !== "device_bash"} fallback={command()}>
      <Block value={args().path} limited={true} />
      <Show when={args().content !== undefined}>
        <Block label="Content" value={args().content} limited={true} />
      </Show>
      <Show when={args().edits !== undefined}>
        <Block label="Edits" value={args().edits} limited={true} />
      </Show>
    </Show>
  );
}

/** Shows each device call of the open chat that waits for the user. Arguments show as escaped text. */
export function DeviceApprovalCards(props: {
  agentName: string;
  items: DeviceApprovalItem[];
  connectionLost: boolean;
  onAnswer: (approvalId: string, approve: boolean) => void;
  onChangeAccess: () => void;
}) {
  const waiting = createMemo(() => props.items.filter((item) => item.state !== "timeout"));
  return (
    <Show when={props.items.length}>
      <div class="device-approvals">
        <For each={props.items.filter((item) => item.state === "timeout")}>
          {() => <p role="status" class="device-approval-timeout">A device call got no answer in time.</p>}
        </For>
        <Show when={waiting().length}>
          <div class="device-approval-waiting" role="status">
            <ThreadWorking decorative />
            <span>Waiting for your OK…</span>
          </div>
        </Show>
        <For each={waiting()}>
          {(item) => {
            const tool = ACTIONS.get(item.request.tool);
            const title = () => `${escapeHidden(props.agentName)} wants to ${tool?.action ?? "use a tool"} on this Mac`;
            return (
              <section class="device-approval" role="group" aria-label={title()}>
                <div class="device-approval-title">
                  <Icon name={tool?.icon ?? "terminal"} aria-hidden="true" />
                  <span>{title()}</span>
                </div>
                <Detail request={item.request} />
                <Show when={props.connectionLost}>
                  <p class="device-approval-warning">The connection is lost. You cannot answer until it returns.</p>
                </Show>
                <div class="device-approval-actions">
                  <Button
                    data-device-approval-action="allow"
                    disabled={item.state === "answered" || props.connectionLost}
                    onClick={() => props.onAnswer(item.request.approvalId, true)}
                  >
                    Allow
                  </Button>
                  <Button
                    disabled={item.state === "answered" || props.connectionLost}
                    onClick={() => props.onAnswer(item.request.approvalId, false)}
                  >
                    Refuse
                  </Button>
                  <Button data-device-approval-action="access" variant="ghost" onClick={props.onChangeAccess}>
                    Change access
                  </Button>
                </div>
              </section>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
