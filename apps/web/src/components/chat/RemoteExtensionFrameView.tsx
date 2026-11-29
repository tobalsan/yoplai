import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import { ExtensionViewError, prepareExtensionView, releaseExtensionView } from "../../api/extension-views";
import { Button } from "../ui/Button";
import frameViewStyles from "./FrameView.css?inline";

const PREPARE_TIMEOUT_MS = 10_000;
const errors: Record<string, string> = {
  unknown_gateway: "The gateway is no longer linked. Check the link and reload.",
  relay_unavailable: "Linked gateways are unavailable in this app session.",
  too_many_extension_views: "Too many extension views are open. Close another view and reload.",
};

type Props = {
  target: { gateway: string; extensionId: string; url: string; key: string; title: string };
  mode: "inline" | "panel";
  onExpand?: () => void;
  onCollapse?: () => void;
};

export function RemoteExtensionFrameView(props: Props) {
  const [pageUrl, setPageUrl] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  const [loaded, setLoaded] = createSignal(false);
  const [attempt, setAttempt] = createSignal(0);
  const identity = createMemo(() => {
    const { gateway, extensionId, key, url } = props.target;
    return JSON.stringify([gateway, extensionId, key, url]);
  });

  createEffect(on([identity, attempt], () => {
    setPageUrl(undefined);
    setError(undefined);
    setLoaded(false);
    const controller = new AbortController();
    let disposed = false;
    let handle: string | undefined;
    const timer = setTimeout(() => {
      controller.abort();
      if (!disposed) setError("The extension view took too long to prepare. Reload to try again.");
    }, PREPARE_TIMEOUT_MS);

    void prepareExtensionView(props.target, controller.signal)
      .then((view) => {
        if (disposed || controller.signal.aborted) {
          releaseExtensionView(view.handle);
          return;
        }
        handle = view.handle;
        setPageUrl(view.pageUrl);
      })
      .catch((cause: unknown) => {
        if (disposed || controller.signal.aborted) return;
        const message = cause instanceof ExtensionViewError && Object.hasOwn(errors, cause.code) ? errors[cause.code] : undefined;
        setError(message ?? "Could not load the extension view. Reload to try again.");
      })
      .finally(() => clearTimeout(timer));

    onCleanup(() => {
      disposed = true;
      // A pending prepare may already have created a view. Release it when the answer arrives.
      if (handle) releaseExtensionView(handle);
    });
  }));

  const panel = () => props.mode === "panel";
  const toggle = () => panel() ? props.onCollapse : props.onExpand;
  const toggleLabel = () => panel() ? "Collapse" : "Expand";

  return (
    <section class="frame-view" classList={{ "frame-view-panel": panel() }}>
      <header class="frame-view-header">
        <i class="fa-solid fa-window-maximize" aria-hidden="true" />
        <strong>{props.target.title}</strong>
        <Button variant="ghost" icon="fa-solid fa-rotate-right" aria-label="Reload" title="Reload"
          disabled={!pageUrl() && !error()} onClick={() => setAttempt((n) => n + 1)}>{null}</Button>
        <Show when={toggle()}>
          <Button variant="ghost" icon={panel() ? "fa-solid fa-down-left-and-up-right-to-center" : "fa-solid fa-up-right-and-down-left-from-center"}
            aria-label={toggleLabel()} title={toggleLabel()} onClick={() => toggle()?.()}>{null}</Button>
        </Show>
      </header>
      <Show when={error()}>
        <p class="frame-view-error" role="status">{error()}</p>
      </Show>
      <Show when={!loaded() && !error()}>
        <p class="frame-view-notice" role="status">Loading view…</p>
      </Show>
      <Show when={pageUrl()}>
        {(url) => (
          <iframe title={`${props.target.title} view`} src={url()} onLoad={() => setLoaded(true)}
            sandbox="allow-scripts allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox"
            referrerpolicy="no-referrer" />
        )}
      </Show>
      <style>{frameViewStyles}</style>
    </section>
  );
}
