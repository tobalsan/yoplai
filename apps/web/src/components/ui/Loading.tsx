import "./Loading.css";

/**
 * Quiet status line for waits we cannot avoid (reading local CLIs, first loads).
 * It stays invisible for the first moments so fast loads never flash it.
 */
export function Loading(props: { label: string; class?: string; /** Set false inside a control that already names the wait. */ announce?: boolean }) {
  return <span class={`ui-loading${props.class ? ` ${props.class}` : ""}`} role={props.announce === false ? undefined : "status"}>
    <span class="ui-loading__dot" aria-hidden="true" />
    <span class="ui-loading__text">{props.label}</span>
  </span>;
}
