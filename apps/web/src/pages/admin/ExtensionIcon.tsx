import { Show } from "solid-js";

/** Extension icon, or the generic puzzle piece the Edit-Agent list uses. */
export function ExtensionIcon(props: { src?: string }) {
  return (
    <span class="edit-agent-ext-icon">
      <Show
        when={props.src}
        fallback={
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
            <path
              d="M9 3.5a1.5 1.5 0 0 1 3 0V4h1.5A1.5 1.5 0 0 1 15 5.5V7h-1v2a2 2 0 1 1 0 4v2h1v1.5a1.5 1.5 0 0 1-1.5 1.5H13v-1a2 2 0 1 0-4 0v1H7.5A1.5 1.5 0 0 1 6 16.5V15h1v-2a2 2 0 1 0 0-4V7h1V5.5A1.5 1.5 0 0 1 9.5 4H9v-.5Z"
              stroke-linejoin="round"
            />
          </svg>
        }
      >
        {(src) => <img src={src()} alt="" class="edit-agent-ext-icon-img" />}
      </Show>
    </span>
  );
}
