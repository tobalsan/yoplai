import { createEffect, createMemo, createSignal, Match, on, onCleanup, Show, Switch, useContext, type Accessor, type JSX } from "solid-js";
import { Button } from "../ui/Button";
import { loadMcpAppData } from "../../api/mcp-apps";
import type { DashboardFrame } from "./appViews";
import { DashboardAnnotationsContext } from "./dashboardAnnotations";
import { ExtensionFrameViewSchema, isExtensionPageUrl, type ExtensionFrameView } from "@yoplai/shared/types";
import frameViewStyles from "./FrameView.css?inline";
import { RemoteFrameView } from "./RemoteFrameView";
import { RemoteExtensionFrameView } from "./RemoteExtensionFrameView";

type FrameTarget = DashboardFrame | (ExtensionFrameView & { kind: "extension"; extensionId: string; gateway?: string });

export type FrameViewProps = {
  target: FrameTarget;
  mode: "inline" | "panel";
  onExpand?: () => void;
  onCollapse?: () => void;
  /** Replaces the built-in toolbar with a header above the frame. */
  renderHeader?: (chatHref?: Accessor<string | undefined>) => JSX.Element;
  /** A remote dashboard link of the same gateway. Without it, the frame shows the new dashboard itself. */
  onNavigate?: (next: { id: string; query: string }) => void;
};

/** A frame with a `gateway` uses the linked gateway’s viewer transport. */
export function FrameView(props: FrameViewProps) {
  const remoteDashboard = () => {
    const target = props.target;
    return target.kind === "dashboard" && target.gateway ? target : undefined;
  };
  const remoteExtension = () => {
    const target = props.target;
    return target.kind === "extension" && target.gateway ? { ...target, gateway: target.gateway } : undefined;
  };
  return (
    <Switch fallback={<LocalFrameView {...props} />}>
      <Match when={remoteDashboard()}>
        {(target) => <RemoteFrameView {...props} target={target()} />}
      </Match>
      <Match when={remoteExtension()}>
        {(target) => <RemoteExtensionFrameView target={target()} mode={props.mode} onExpand={props.onExpand} onCollapse={props.onCollapse} />}
      </Match>
    </Switch>
  );
}

function LocalFrameView(props: FrameViewProps) {
  let frame: HTMLIFrameElement | undefined;
  const annotation = useContext(DashboardAnnotationsContext)?.frame(() => props.target.kind === "dashboard" ? frame : undefined);
  const url = () => props.target.kind === "dashboard" ? `/d/${encodeURIComponent(props.target.id)}` : props.target.url;
  const title = () => props.target.title || "Dashboard";
  createEffect(
    on(
      () => props.target,
      () => {
        if (frame && !props.renderHeader) frame.src = url();
      },
      { defer: true }
    )
  );
  return (
    <>
      {props.renderHeader?.()}
      <section
        class="frame-view"
        classList={{ "frame-view-panel": props.mode === "panel" }}
      >
        <Show when={!props.renderHeader}>
          <header class="frame-view-header">
            <i class={props.target.kind === "dashboard" ? "fa-solid fa-table-columns" : "fa-solid fa-window-maximize"} aria-hidden="true" />
            <strong>{title()}</strong>
            <Show when={annotation?.available()}>
              <Button
                variant="ghost"
                icon="fa-solid fa-comment-medical"
                aria-label="Annotate"
                aria-pressed={annotation!.active()}
                title={annotation!.active() ? "Stop annotating (Esc)" : "Annotate: click parts of the dashboard to leave notes for the agent"}
                onClick={() => annotation!.toggle()}
              >
                {null}
              </Button>
            </Show>
            <a
              class="frame-view-open"
              href={url()}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open in browser"
              title="Open in browser"
            >
              <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true" />
            </a>
            <Show when={props.mode === "panel" ? props.onCollapse : props.onExpand}>
              <Button
                variant="ghost"
                icon={
                  props.mode === "panel"
                    ? "fa-solid fa-down-left-and-up-right-to-center"
                    : "fa-solid fa-up-right-and-down-left-from-center"
                }
                aria-label={props.mode === "panel" ? "Collapse" : "Expand"}
                title={props.mode === "panel" ? "Collapse" : "Expand"}
                onClick={() =>
                  props.mode === "panel" ? props.onCollapse?.() : props.onExpand?.()
                }
              >
                {null}
              </Button>
            </Show>
          </header>
        </Show>
        <iframe
          ref={frame}
          title={`${title()} ${props.target.kind === "dashboard" ? "dashboard" : "view"}`}
          src={url()}
          sandbox="allow-scripts allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox"
          referrerpolicy="no-referrer"
        />
        <style>{frameViewStyles}</style>
      </section>
    </>
  );
}

export function CapturedFrameView(props: {
  kind: FrameTarget["kind"];
  agentId: string;
  /**
   * The linked gateway of the locally resolved chat agent. It is the only source of the
   * gateway: a captured result and the renderer never choose it, and an ID suffix never implies it.
   */
  gateway?: string;
  /** The chat agent is not resolved yet, so the frame cannot choose between a local and a remote host. */
  gatewayPending?: boolean;
  /** The query the user chose for a remote dashboard. A captured result never supplies it. */
  query?: string;
  sessionId: string;
  callId: () => string;
  mode: "inline" | "panel";
  onExpand?: () => void;
  onCollapse?: () => void;
  startCallId?: string;
  onShown?: (callId: string) => void;
}) {
  const [target, setTarget] = createSignal<FrameTarget>();
  // A moved host starts at the last shown call, then loads the latest, so a failed update keeps it.
  const [primed, setPrimed] = createSignal(!props.startCallId || props.startCallId === props.callId());
  const callId = createMemo(() => (primed() ? props.callId() : props.startCallId!));
  const [failed, setFailed] = createSignal(false);
  const extensionGateway = createMemo(() => props.kind === "extension" ? props.gateway : undefined);
  const unsupportedRemotePage = createMemo(() => {
    const current = target();
    return !!props.gateway && current?.kind === "extension" && /[?#]/.test(current.url);
  });
  let identity = "";
  createEffect(() => {
    const controller = new AbortController();
    const gateway = extensionGateway();
    const nextIdentity = JSON.stringify([props.agentId, props.sessionId, gateway]);
    if (identity !== nextIdentity) setTarget(undefined);
    identity = nextIdentity;
    setFailed(false);
    const timer = setTimeout(() => {
      if (!primed()) setPrimed(true);
      else setFailed(true);
      controller.abort();
    }, 10000);
    const id = callId();
    void loadMcpAppData(
      props.agentId,
      props.sessionId,
      id,
      controller.signal
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        if (props.kind === "extension") {
          const frame = ExtensionFrameViewSchema.parse(data.result.structuredContent);
          const extensionId = (data.result.structuredContent as { extensionId?: unknown }).extensionId;
          const pagePath = gateway ? frame.url.split(/[?#]/, 1)[0] : frame.url;
          if (typeof extensionId !== "string" || !isExtensionPageUrl(pagePath, extensionId)) throw new Error("Invalid extension frame");
          setTarget({ ...frame, kind: "extension", extensionId });
        } else {
          // Only the dashboard ID and title come from the result. Other fields, such as a gateway or query, never reach the target.
          const content = data.result.structuredContent as { id?: unknown; title?: unknown } | undefined;
          if (typeof content?.id !== "string" || !content.id) throw new Error("View update unavailable");
          setTarget({ kind: "dashboard", id: content.id, title: typeof content.title === "string" ? content.title : "", revision: id });
        }
        props.onShown?.(id);
        if (!primed()) setPrimed(true);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        // A failed seed falls through to the latest call.
        if (!primed()) setPrimed(true);
        else setFailed(true);
      })
      .finally(() => clearTimeout(timer));
    onCleanup(() => {
      clearTimeout(timer);
      controller.abort();
    });
  });
  const frame = createMemo<FrameTarget | undefined>(() => {
    const current = target();
    if (!current || props.gatewayPending || unsupportedRemotePage()) return undefined;
    if (!props.gateway) return current;
    return current.kind === "dashboard"
      ? { ...current, gateway: props.gateway, ...(props.query !== undefined ? { query: props.query } : {}) }
      : { ...current, gateway: props.gateway };
  });
  return (
    <Show
      when={frame()}
      fallback={
        <p role="status">
          {unsupportedRemotePage() ? "This view is not available for an agent of a linked gateway." : failed() ? `${props.kind === "dashboard" ? "Dashboard" : "View"} unavailable` : `Loading ${props.kind === "dashboard" ? "dashboard" : "view"}…`}
        </p>
      }
    >
      {(current) => (
        <>
          <Show when={failed()}>
            <p role="status">{props.kind === "dashboard" ? "Dashboard" : "View"} update unavailable</p>
          </Show>
          <FrameView
            target={current()}
            mode={props.mode}
            onExpand={props.onExpand}
            onCollapse={props.onCollapse}
          />
        </>
      )}
    </Show>
  );
}
