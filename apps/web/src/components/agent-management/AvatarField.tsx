import { Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { encodeRibbonAvatar, type RibbonAvatar } from "@mage/shared/ribbon-avatar";
import { defaultRibbonAvatar, surpriseRibbonAvatar } from "../../lib/ribbon-avatar";
import { AgentAvatarFill } from "../AgentAvatarFill";
import { RibbonAvatarDialog } from "./RibbonAvatarDialog";
import { Button } from "../ui/Button";
import "./agent-management.css";

export type AvatarDraft = { ribbon?: RibbonAvatar; file?: File; existing?: string };

export function preventFileNavigation() {
  onMount(() => {
    const prevent = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files") || event.dataTransfer?.files.length) event.preventDefault();
    };
    document.addEventListener("dragover", prevent);
    document.addEventListener("drop", prevent);
    onCleanup(() => {
      document.removeEventListener("dragover", prevent);
      document.removeEventListener("drop", prevent);
    });
  });
}

export function AvatarPreview(props: { image?: string; agentId: string; label?: string }) {
  return <AgentAvatarFill avatar={props.image} agentId={props.agentId} label={props.label ?? "Avatar preview"}
    class="agent-avatar-preview" emojiClass="agent-avatar-emoji" draggable={false} />;
}

export function AvatarField(props: { value: AvatarDraft; agentId: string; upload?: boolean; inlineEditor?: boolean; disabled?: boolean; onChange: (draft: AvatarDraft) => void }) {
  let input: HTMLInputElement | undefined;
  const [dragOver, setDragOver] = createSignal(false);
  const [customizing, setCustomizing] = createSignal(false);
  const close = () => setCustomizing(false);
  const [preview, setPreview] = createSignal<string>();
  createEffect(() => {
    const file = props.value.file;
    setPreview(undefined);
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setPreview(typeof reader.result === "string" ? reader.result : undefined);
    reader.readAsDataURL(file);
    onCleanup(() => reader.abort());
  });
  const accept = (file?: File) => {
    if (file?.type.startsWith("image/") && !props.disabled && props.upload !== false) props.onChange({ file });
  };
  const renderPreview = () => <AvatarPreview agentId={props.agentId}
    image={preview() ?? props.value.existing ?? (props.value.ribbon && encodeRibbonAvatar(props.value.ribbon))} />;
  return <div class="agent-avatar-field" classList={{ "is-drag-over": dragOver() }}
    onDragOver={(event) => {
      event.preventDefault();
      if (event.dataTransfer?.types.includes("Files") && !props.disabled && props.upload !== false) setDragOver(true);
    }}
    onDragLeave={(event) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragOver(false);
    }}
    onDrop={(event) => {
      event.preventDefault();
      setDragOver(false);
      accept(event.dataTransfer?.files[0]);
    }}>
    <Show when={props.inlineEditor} fallback={renderPreview()}>
      <button type="button" class="agent-avatar-customize" aria-label="Customize avatar" disabled={props.disabled}
        onClick={() => setCustomizing(true)}>{renderPreview()}</button>
    </Show>
    <div class="agent-avatar-actions">
      <Show when={props.inlineEditor} fallback={<Button disabled={props.disabled} onClick={() => setCustomizing(true)}>Customize avatar</Button>}>
        <Button size="sm" icon="shuffle" disabled={props.disabled}
          onClick={() => props.onChange({ ribbon: surpriseRibbonAvatar(props.value.ribbon ?? defaultRibbonAvatar(props.agentId)) })}>
          Shuffle face
        </Button>
      </Show>
      <Show when={props.upload !== false}>
        <Button size={props.inlineEditor ? "sm" : undefined} icon={props.inlineEditor ? "upload" : undefined}
          disabled={props.disabled} onClick={() => input?.click()}>Upload image</Button>
        <Show when={props.value.file || (props.value.existing && /^(\/|https?:\/\/|data:image\/)/i.test(props.value.existing))}>
          <Button variant="ghost" size={props.inlineEditor ? "sm" : undefined} disabled={props.disabled} onClick={() => props.onChange({})}>Remove image</Button>
        </Show>
        <input type="file" ref={input} hidden aria-label="Avatar image" accept="image/png,image/jpeg,image/webp,image/gif"
          onChange={(event) => { accept(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} />
      </Show>
    </div>
    <Show when={customizing()}>
      <RibbonAvatarDialog value={props.value.ribbon ?? null} defaultAvatar={defaultRibbonAvatar(props.agentId)}
        onClose={close} onSave={(ribbon) => {
          props.onChange(ribbon ? { ribbon } : {});
          close();
        }} />
    </Show>
    <Show when={dragOver()}><span class="agent-avatar-drop-hint">Drop image</span></Show>
  </div>;
}
