import type { JSX } from "solid-js";
import type { createChatAttachmentRuntime } from "../../lib/chat-runtime";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { PendingAttachments } from "./PendingAttachments";

export function ComposerSurface(props: {
  ref?: (element: HTMLDivElement) => void;
  files: ReturnType<typeof createChatAttachmentRuntime>;
  attachDisabled?: boolean;
  onAttach: () => void;
  tools?: JSX.Element;
  actions: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <div class="input-pill" ref={props.ref}>
      <PendingAttachments files={props.files} />
      {props.children}
      <div class="composer-tools">
        <Button variant="ghost" class="pill-btn attach-btn" aria-label="Attach files"
          disabled={props.attachDisabled} onClick={props.onAttach}>
          <Icon name="paperclip" aria-hidden="true" />
        </Button>
        {props.tools}
        <div class="composer-actions">{props.actions}</div>
      </div>
    </div>
  );
}

export function ComposerSend(props: {
  label: string;
  type?: "button" | "submit";
  disabled: boolean;
  onClick?: () => void;
}) {
  return (
    <Button class="pill-btn send-btn" type={props.type ?? "button"}
      aria-label={props.label} disabled={props.disabled} onClick={props.onClick}>
      <Icon name="arrow-up" class="send-icon" size={17} strokeWidth={2.25} aria-hidden="true" />
    </Button>
  );
}
