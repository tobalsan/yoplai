import { Show } from "solid-js";
import "./RemoteAgentMark.css";

export function RemoteAgentMark(props: { gateway?: string }) {
  return (
    <Show when={props.gateway}>
      <span class="remote-agent-mark" title={`Runs on ${props.gateway} (linked gateway)`}>
        @{props.gateway}
      </span>
    </Show>
  );
}
