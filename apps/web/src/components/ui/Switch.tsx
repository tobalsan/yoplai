import type { JSX } from "solid-js";
import "./Switch.css";

export function Switch(props: {
  checked: boolean;
  onChange(next: boolean): void;
  disabled?: boolean;
  busy?: boolean;
  label?: string;
  title?: string;
  thumbIcon?: JSX.Element;
  "aria-label"?: string;
}) {
  return <button type="button" class="ui-switch" role="switch" aria-checked={props.checked}
    aria-label={props["aria-label"] ?? props.label} title={props.title}
    aria-description={props.disabled ? props.title : undefined} aria-busy={props.busy || undefined} disabled={props.disabled || props.busy}
    onClick={() => props.onChange(!props.checked)}>
    <span aria-hidden="true">{props.thumbIcon}</span>
  </button>;
}
