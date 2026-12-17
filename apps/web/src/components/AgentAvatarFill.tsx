import { createSignal, Show } from "solid-js";
import { decodeRibbonAvatar } from "@mage/shared/ribbon-avatar";
import { defaultRibbonAvatar, ribbonAvatarUrl, type RibbonState } from "../lib/ribbon-avatar";

export function AgentAvatarFill(props: {
  avatar?: string | null;
  agentId: string;
  draggable?: boolean;
  class?: string;
  emojiClass?: string;
  label?: string;
  state?: RibbonState;
}) {
  const [failed, setFailed] = createSignal<string>();
  const ribbon = () => decodeRibbonAvatar(props.avatar);
  const image = () => props.avatar && /^(\/|https?:\/\/|data:image\/)/i.test(props.avatar) ? props.avatar : undefined;
  const fallback = () => ribbonAvatarUrl(ribbon() ?? defaultRibbonAvatar(props.agentId), { state: props.state, agentId: props.agentId });
  return <Show
    when={props.avatar && !image() && !ribbon() && !props.avatar.startsWith("ribbon:v1:")}
    fallback={<img src={image() && failed() !== image() ? image() : fallback()} alt={props.label ?? ""}
      class={props.class} draggable={props.draggable} onError={() => setFailed(image())} />}
  >
    <span class={props.emojiClass} role={props.label ? "img" : undefined} aria-label={props.label}>{props.avatar}</span>
  </Show>;
}
