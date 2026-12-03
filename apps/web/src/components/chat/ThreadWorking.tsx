import { onCleanup } from "solid-js";
import { registerNova } from "../../lib/nova";

/** The app's working indicator, as the sidebar and mention pills show it. */
export function ThreadWorking() {
  let host!: HTMLSpanElement;
  return <span ref={host} class="durable-thread-nova" role="img" aria-label="An agent is working">
    <canvas ref={(canvas) => onCleanup(registerNova(canvas, host))} />
  </span>;
}
