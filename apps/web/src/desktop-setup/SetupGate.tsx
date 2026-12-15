import { Show, createContext, createEffect, createResource, createSignal, onCleanup, useContext, type JSX } from "solid-js";
import { useLocation, useNavigate } from "@solidjs/router";
import type { DesktopSetupState } from "@yoplai/shared/types";
import { releaseCatalogChanged } from "../api/release-catalog";
import { capabilities, configuredPlatformName } from "../lib/capabilities";
import { chatRouteSession, stripBase } from "../lib/path";
import { MissingItems } from "./MissingItems";
import { readModels, readSetup, saveSetup, type Model, type SetupUpdate } from "./api";

const Setup = createContext<{
  state: () => DesktopSetupState | undefined;
  models: () => Model[] | undefined;
  save: (update: SetupUpdate, when?: () => boolean) => Promise<void>;
  refresh: () => Promise<boolean>;
  refreshModels: () => unknown;
}>();
export const useOptionalSetup = () => useContext(Setup);
export const useSetup = () => useOptionalSetup()!;

export function SetupGate(props: { children: JSX.Element }) {
  const location = useLocation();
  const navigate = useNavigate();
  const enabled = () => capabilities.desktopSetup === true && !capabilities.multiUser;
  const onSetup = () => stripBase(location.pathname) === "/setup";
  const [state, { mutate, refetch }] = createResource(enabled, () => readSetup().catch(() => undefined));
  const pendingChat = () => {
    const chat = state()?.firstChat;
    if (!chat || state()?.completed) return false;
    const route = chatRouteSession(location.pathname, location.search);
    return route.agentId === chat.agentId && route.sessionId === chat.sessionId;
  };
  createEffect(() => {
    if (!enabled()) {
      if (onSetup()) navigate("/", { replace: true });
    } else if (!onSetup() && !state.loading && state()?.wizardExited === false && !pendingChat()) {
      navigate("/setup", { replace: true });
    }
  });
  const exited = () => enabled() && !onSetup() && state()?.wizardExited === true;
  const [models, { refetch: refetchModels }] = createResource(exited, () => readModels().catch(() => undefined));
  // Installing or removing a CLI runtime extension changes the local model list.
  // Without this, pages compare agents against the list read when setup closed.
  const catalogChanged = (event: Event) => {
    if (event instanceof CustomEvent && event.detail == null && exited()) void refetchModels();
  };
  window.addEventListener(releaseCatalogChanged, catalogChanged);
  onCleanup(() => window.removeEventListener(releaseCatalogChanged, catalogChanged));
  let pending = Promise.resolve();
  const enqueue = (action: () => Promise<void>) => {
    const result = pending.then(async () => { if (enabled()) await action(); });
    pending = result.catch(() => undefined);
    return result;
  };
  const [refreshError, setRefreshError] = createSignal(false);
  const refresh = async () => {
    let ok = false;
    await enqueue(async () => {
      try {
        mutate(await readSetup());
        setRefreshError(false);
        ok = true;
      } catch {
        setRefreshError(true);
      }
    });
    return ok;
  };
  const show = () => enabled()
    ? !state.loading && !!state() && (onSetup() || state()?.wizardExited === true || pendingChat())
    : !onSetup();
  // Pages read models inside their own Suspense. A pending read there joins the
  // page's route transition; when models load outside it, Solid leaves that
  // Suspense on its fallback. Hand pages only settled models.
  const settledModels = () => exited() && models.state !== "pending" ? models.latest : undefined;
  return <Setup.Provider value={{ state: () => enabled() ? state() : undefined, models: settledModels,
    save: (update, when) => enqueue(async () => {
      if (!when || when()) mutate(await saveSetup(update));
    }),
    refresh,
    refreshModels: () => exited() ? refetchModels() : undefined,
  }}>
    <Show when={enabled() && !state.loading && !state()}>
      <main class="setup-gate-error"><p role="alert">{configuredPlatformName()} could not read the setup state.</p>
        <button onClick={() => void refetch()}>Retry</button>
      </main>
    </Show>
    <Show when={enabled() && refreshError()}>
      <div class="setup-gate-error"><p role="alert">{configuredPlatformName()} could not refresh the setup state.</p>
        <button onClick={() => void refresh()}>Retry setup refresh</button>
      </div>
    </Show>
    <Show when={show()}>
      <Show when={exited()}><MissingItems /></Show>
      {props.children}
    </Show>
  </Setup.Provider>;
}
