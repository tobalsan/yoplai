import { onCleanup } from "solid-js";
import { registerNova } from "../../lib/nova";

/** The app's working indicator, as the sidebar and mention pills show it. */
export function ThreadWorking(props: { decorative?: boolean; id?: string }) {
  let host!: HTMLSpanElement;
  return <span ref={host} id={props.id} class="durable-thread-nova" role={props.decorative ? undefined : "img"} aria-label={props.decorative ? undefined : "An agent is working"} aria-hidden={props.decorative || undefined}>
    <canvas ref={(canvas) => onCleanup(registerNova(canvas, host))} />
  </span>;
}
