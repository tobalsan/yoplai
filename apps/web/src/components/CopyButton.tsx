import { createSignal, onCleanup } from "solid-js";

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
      <svg
        aria-hidden="true"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.7"
      >
        <rect x="8" y="8" width="12" height="13" rx="2" />
        <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
      </svg>
      <span class="copy-button-status" role="status">{feedback()}</span>
    </button>
  );
}
