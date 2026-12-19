import { Icon } from "../../components/ui/Icon";
import { Show, createSignal, createUniqueId, onCleanup, onMount } from "solid-js";

export function VisibilityHelp(props: { mcp: boolean }) {
  const id = createUniqueId();
  const [open, setOpen] = createSignal(false);
  let region!: HTMLDivElement;
  const close = () => setOpen(false);
  onMount(() => {
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !region.contains(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    });
  });
  return (
    <div ref={region} class="visibility-help" onMouseEnter={() => setOpen(true)} onMouseLeave={close}>
      <button type="button" aria-expanded={open()} aria-describedby={open() ? id : undefined}
        onFocus={() => setOpen(true)} onBlur={close} onClick={() => setOpen(true)}>
        <Icon name="circle-question-mark" aria-hidden="true" /> What these mean
      </button>
      <Show when={open()}>
        <dl id={id} role="tooltip" class="visibility-tooltip">
          <dt>Standard</dt><dd>Shown on agent pages as usual.</dd>
          <dt>Featured</dt><dd>Listed first on agent pages. People are prompted to connect it.</dd>
          <dt>Hidden</dt><dd>Only superadmins see it on agent pages.</dd>
          <Show when={props.mcp}>
            <dt>What's listed</dt><dd>Shared servers, plus HTTP servers in each agent's mcp.json.</dd>
          </Show>
        </dl>
      </Show>
    </div>
  );
}
