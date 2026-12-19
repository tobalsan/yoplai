import { createSignal, onCleanup } from "solid-js";
import { Icon } from "./ui/Icon";

export function createCopyFeedback(copy: () => Promise<boolean>) {
  const [feedback, setFeedback] = createSignal("");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest = 0;
  onCleanup(() => {
    latest++;
    clearTimeout(timer);
  });
  return {
    feedback,
    async copy() {
      const request = ++latest;
      const success = await copy().catch(() => false);
      if (request !== latest) return;
      setFeedback(success ? "Copied" : "Copy failed");
      clearTimeout(timer);
      timer = setTimeout(() => setFeedback(""), 2000);
    },
  };
}

export function CopyButton(props: {
  label: string;
  copy: () => Promise<boolean>;
}) {
  const { feedback, copy } = createCopyFeedback(() => props.copy());
  return (
    <button
      type="button"
      class="copy-button icon-tip"
      aria-label={props.label}
      data-tip={feedback() || props.label}
      data-tip-active={feedback() ? "" : undefined}
      onClick={copy}
    >
      <Icon name="copy" aria-hidden="true" />
      <span class="copy-button-status" role="status">{feedback()}</span>
    </button>
  );
}
