import { onCleanup } from "solid-js";
import { registerNova } from "../../lib/nova";

const label = "An agent is working";

/** The app's working indicator, as the sidebar and mention pills show it. */
export function ThreadWorking(props: { decorative?: boolean; descriptionId?: string }) {
  let host!: HTMLSpanElement;
  return <>
    {props.descriptionId && <span id={props.descriptionId} hidden>{label}</span>}
    <span ref={host} class="durable-thread-nova" role={props.decorative ? undefined : "img"} aria-label={props.decorative ? undefined : label} aria-hidden={props.decorative || undefined}>
      <canvas ref={(canvas) => onCleanup(registerNova(canvas, host))} />
    </span>
  </>;
}
