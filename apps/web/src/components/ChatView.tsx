import { createAgentJobs } from "./chat/agent-jobs";
import { JobsPanel } from "./chat/JobsPanel";
import { createAgentExtensions } from "./chat/agent-extensions";
import { ExtensionsPanel } from "./chat/ExtensionsPanel";
import { useRequester } from "../lib/requester";
import { Icon } from "./ui/Icon";
import { createPanelHost, PanelButtons, PanelSurface, type PanelDefinition } from "./ui/PanelHost";
import { createFileDrop } from "./chat/file-drop";
import { ComposerAttachmentNotices } from "./chat/PendingAttachments";
import { ComposerSend, ComposerSurface } from "./chat/ComposerSurface";
import { DURABLE_MAIN_SESSION_ID, isDurableChatId, targetsDurableMain } from "@mage/shared/types";
import { AgentSettingsSidebar } from "./agent-management/AgentSettingsSidebar";
import { createDiscardPrompt } from "./agent-management/discard";
import { stripBase } from "../lib/path";
import { createFirstChat } from "../desktop-setup/first-chat";
import { setupRepairHref } from "../desktop-setup/repair";
import { useOptionalSetup } from "../desktop-setup/SetupGate";
import type { FileAttachment, McpAppViewReference, SubagentRun } from "@mage/shared/types";
import { decodeRouteParam } from "../lib/path";
import { createChatSession } from "./chat/createChatSession";
import { RemoteAgentMark } from "./RemoteAgentMark";
import { useIsPhone } from "../lib/viewport";
import { Tooltip } from "./ui/Tooltip";
import { ContextUsageRing } from "./chat/ContextUsageRing";
import { durableModeVersion, getDurableMode, useDurableMode } from "../api/durable-mode";
import { saveAgentFocus } from "../api/agent-focus";
import { dropMemoryTopic, fetchMemory, sendThreadMessage } from "../api/durable";
import { AgentGatewayUnavailableError, fetchAgentDashboards } from "../api/agents";
import type { AgentArtifact } from "../api/artifacts";
import { ArtifactsPanel } from "./chat/ArtifactsPanel";
import { artifactChatHref } from "./chat/artifactChatHref";
import { createArtifactList } from "./chat/artifactList";
import { MemoryPanel, memoryFraction } from "./chat/MemoryPanel";
import { DurableThreadTabs, createDurableThreads } from "./chat/DurableThreadTabs";
import { watchThreadFeed } from "./chat/thread-feed";
import "./chat/DurableShell.css";
import { fetchFeedDetail, fetchFeedWindow, subscribeToFeed } from "../api/feed";
import { createFeedWindow, FEED_PAGE_SIZE } from "./chat/feed-window";
import { FeedTranscript, createFeedDetails, feedAppViewCalls } from "./chat/FeedTranscript";
import { isExtensionFrameView } from "./chat/chat-history";
import { captureFeedScroll, centerFeedElement, centerFeedMessage, clearFeedCentering, findFeedMessage } from "./chat/feed-scroll";
import { LegacyChatViewer } from "./chat/LegacyChatViewer";
import { RunViewer } from "./chat/RunViewer";
import { ChatTranscript } from "./chat/ChatTranscript";
import { DeviceApprovalCards } from "./chat/DeviceApprovalCards";
import { DeviceAccessPanel, DEVICE_ACCESS_LABEL, deviceLinkMessage, deviceLinkStatus } from "./chat/DeviceAccessPanel";
import { createDeviceAccess } from "./chat/deviceAccess";
import { createAppViews, chatAppViewCalls, appViewKey } from "./chat/appViews";
import { load as loadPanelTabs } from "./chat/appViewStorage";
import { ChatSidePanel, canSplitPanel } from "./chat/ChatSidePanel";
import { ChatPanelTabs } from "./chat/ChatPanelTabs";
import { createChatSubagents } from "./chat/chat-subagents";
import { SubagentRunningStrip } from "./chat/SubagentRunningStrip";
import { ChatSubagentLog } from "./chat/ChatSubagentLog";
import { fetchAgentModels } from "../api/agent-management";
import { createDashboardAnnotations, DashboardAnnotationsContext, noteTarget } from "./chat/dashboardAnnotations";
import chatViewStyles from "./chat/ChatView.css?inline";
import {
  createSignal,
  createEffect,
  createResource,
  createMemo,
  startTransition,
  lazy,
  For,
  onCleanup,
  onMount,
  Show,
  on,
  untrack,
  type Accessor,
  type Resource,
} from "solid-js";

import { PageToolbar } from "./PageToolbar";
import { useParams, useBeforeLeave, useNavigate, useSearchParams, useLocation, A } from "@solidjs/router";
import { ArchivedSessionBanner } from "./ArchivedSessionBanner";
import { ScheduleAlertsBanner } from "./ScheduleAlertsBanner";
import { refreshToolLabels } from "../lib/tool-labels";
import {
  uploadFiles,
  getSessionKey,
  startNewChat,
  fetchAgent,
  fetchAgentSuggestions,
  fetchAgentSessions,
} from "../api";
import { fetchChatProject } from "../api/chat-projects";
import { detailLevel as viewMode } from "../lib/detail-level";
import type {
  Agent,
} from "../api/types";
import {
  capabilities,
  configuredPlatformName,
  loadCapabilities,
} from "../lib/capabilities";
import {
  attachmentToFileBlock,
  classifyFile,
  FILE_INPUT_ACCEPT,
} from "../lib/attachments";
import { createChatAttachmentRuntime, type PendingFile } from "../lib/chat-runtime";
import { impersonationStatus } from "./ImpersonationBanner";
import { SuggestionCards } from "./SuggestionCards";
import { showToast } from "../lib/toast";
import { ChatSettingsMenu } from "./ChatSettingsMenu";
import { Button } from "./ui/Button";
import { agentActivity, agentExitPhase, markAgentRead } from "../lib/agent-activity";
import { registerNova } from "../lib/nova";
import { AgentAvatarFill } from "./AgentAvatarFill";
import { createWebhookAttention } from "../extensions/webhooks/attention";

const WebhooksBody = lazy(async () => ({
  default: (await import("../pages/WebhooksConfig")).WebhooksBody,
}));

// Greeting one-liners for the empty-chat hero; one is picked at random
// per new chat session.
const HERO_ONE_LINERS = [
  "What are we building today?",
  "Where do you want to start?",
  "What's on your mind?",
  "Ready when you are.",
  "What can I help you ship?",
  "Got something to untangle?",
  "Let's make something good.",
  "What's the mission?",
  "First thought, best thought.",
  "What are you curious about?",
  "Drop the big question.",
  "What needs doing?",
  "Say the word.",
  "New session, fresh ideas.",
  "What's brewing?",
  "Pick a thread to pull.",
  "What should we tackle first?",
  "Blank slate, endless options.",
  "What's the puzzle today?",
  "Ask me anything.",
  "Let's get to work.",
  "What's on the docket?",
  "Bring me your hardest problem.",
  "What are we exploring?",
  "Start anywhere. I'll keep up.",
  "What's the goal today?",
  "Give me the gist.",
  "What's next on the list?",
  "Fire away.",
  "What's the plan, boss?",
];

const pickHeroOneLiner = () =>
  HERO_ONE_LINERS[Math.floor(Math.random() * HERO_ONE_LINERS.length)];


export { ThinkingLine } from "./chat/ChatBlocks";

export function ChatView() {
  const routeParams = useParams<{ agentId: string }>();
  const params = {
    get agentId() { return decodeRouteParam(routeParams.agentId); },
  };
  const location = useLocation<{ linkedMain?: { id: string; name: string; deadline: number } }>();
  const linkedMain = () => {
    const target = location.state?.linkedMain;
    return target?.id === params.agentId ? target : undefined;
  };
  const [agent, { mutate: setAgent, refetch: refetchAgent }] = createResource<Agent, string>(() => params.agentId, (id, { refetching }) => {
    const target = linkedMain();
    if (!target) return fetchAgent(id);
    // Spend the rest of the sidebar click's budget on the first detail request.
    const remaining = target.deadline - Date.now();
    const signal = AbortSignal.timeout(!refetching && remaining > 0 ? Math.min(remaining, 2_000) : 2_000);
    return fetchAgent(id, signal).catch((error) => {
      if (signal.aborted) throw new AgentGatewayUnavailableError("Failed to fetch agent");
      throw error;
    });
  });
  createEffect(on(durableModeVersion, () => { void refetchAgent(); }, { defer: true }));
  const [searchParams] = useSearchParams();
  const unavailable = createMemo(() => {
    const target = linkedMain();
    if (target && agent.state === "errored" && agent.error instanceof AgentGatewayUnavailableError) return target;
  });
  const explicitSessionId = () =>
    typeof searchParams.session === "string" && searchParams.session.trim()
      ? searchParams.session
      : undefined;
  const olderId = () => {
    const id = searchParams.session;
    return typeof id === "string" && id !== DURABLE_MAIN_SESSION_ID ? id : undefined;
  };
  const legacy = createMemo(() => {
    const sessionId = olderId();
    if (sessionId === undefined || agent.error) return;
    const current = agent.latest;
    if (current?.id === params.agentId && current.durable && !current.gateway) {
      return { agentId: current.id, sessionId };
    }
  });
  // After a rollback the old shell lists the Durable chats read-only. They open in the viewer, never in the live chat.
  const durableChat = createMemo(() => {
    const sessionId = searchParams.session;
    if (!isDurableChatId(sessionId) || agent.error) return;
    const current = agent.latest;
    if (current?.id === params.agentId && !current.durable && !current.gateway) {
      return { agentId: current.id, sessionId };
    }
  });
  // Capabilities lists local IDs, including ones that look like linked agents.
  // Only linked chats can start their live controller before agent details arrive.
  const linked = () => params.agentId.includes("@") && !capabilities.agents.includes(params.agentId);
  const ready = () => (olderId() === undefined && !isDurableChatId(searchParams.session)) || linked() ||
    (!agent.error && (!agent.loading || agent.latest?.id === params.agentId));
  // Composers belong to the chat route, so a run visit keeps drafts and attachments.
  const composers = new Map<string, Composer>();
  onCleanup(() => composers.forEach(({ files }) => files.clearFiles()));
  const run = createMemo(() => typeof searchParams.run === "string" ? { agentId: params.agentId, key: searchParams.run } : undefined);
  return (
    <Show when={run()} keyed fallback={
      <Show when={ready()} fallback={<p role="status">{agent.error ? "This chat is not available." : "Loading chat…"}</p>}>
        <Show when={legacy()} keyed fallback={
          <Show when={durableChat()} keyed fallback={
            <Show when={unavailable()} fallback={
              <Show when={!linkedMain() || agent()?.id === params.agentId}>
                <LiveChatView params={params} agent={agent} setAgent={setAgent} explicitSessionId={explicitSessionId} linked={linked} composers={composers} />
              </Show>
            }>
              {(target) => <section class="page-loading">
                <h1>{target().name} · Main</h1>
                <p role="status">Connect to the gateway to load chat history.</p>
                <Button onClick={() => void refetchAgent()}>Retry connection</Button>
              </section>}
            </Show>
          }>
            {(chat) => <LegacyChatViewer agentId={chat.agentId} sessionId={chat.sessionId} durable />}
          </Show>
        }>
          {(chat) => <LegacyChatViewer agentId={chat.agentId} sessionId={chat.sessionId} />}
        </Show>
      </Show>
    }>
      {(current) => <RunViewer agentId={current.agentId} run={current.key} />}
    </Show>
  );
}

function newComposer() {
  const [text, setText] = createSignal("");
  return { text, setText, files: createChatAttachmentRuntime() };
}
type Composer = ReturnType<typeof newComposer>;

function LiveChatView({ params, agent, setAgent, explicitSessionId, linked, composers }: {
  params: { agentId: string };
  agent: Resource<Agent>;
  setAgent: (agent: Agent) => void;
  explicitSessionId: Accessor<string | undefined>;
  linked: Accessor<boolean>;
  composers: Map<string, Composer>;
}) {
  const codeCopyTimers = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>();
  onCleanup(() => codeCopyTimers.forEach((timer) => clearTimeout(timer)));
  const handleCodeCopy = (event: MouseEvent) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("button[data-copy-code]");
    if (!button) return;
    const text: string = JSON.parse(button.dataset.copyCode!);
    const status = button.querySelector("span")!;
    const showFeedback = (success: boolean) => {
      status.textContent = success ? "Copied" : "Copy failed";
      clearTimeout(codeCopyTimers.get(button));
      const timer = setTimeout(() => {
        status.textContent = "⧉";
        codeCopyTimers.delete(button);
      }, 2000);
      codeCopyTimers.set(button, timer);
    };
    try {
      void navigator.clipboard.writeText(text).then(() => showFeedback(true), () => showFeedback(false));
    } catch {
      showFeedback(false);
    }
  };
  void refreshToolLabels();
  const navigate = useNavigate();
  const location = useLocation<{ mainAgentHome?: boolean; draftMessage?: string; feedSearch?: number }>();
  const modeEnabled = useDurableMode();
  const isPhone = useIsPhone();
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [settingsDirty, setSettingsDirty] = createSignal(false);
  const [settingsSaving, setSettingsSaving] = createSignal(false);
  let settingsButton: HTMLButtonElement | undefined;
  let moreButton: HTMLButtonElement | undefined;
  const focusSettingsTrigger = () => (isPhone() ? moreButton : settingsButton)?.focus();
  const closeSettings = () => {
    setSettingsDirty(false);
    setSettingsOpen(false);
  };
  const discardSettings = createDiscardPrompt(() => settingsOpen() && settingsDirty(), "Discard unsaved changes?");
  const afterSettings = (action: () => void) => {
    if (settingsSaving()) return;
    discardSettings.request(() => {
      closeSettings();
      action();
    });
  };
  const requestSettingsClose = () => afterSettings(focusSettingsTrigger);
  createEffect(() => {
    if (!settingsOpen()) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || discardSettings.pending()) return;
      event.preventDefault();
      requestSettingsClose();
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });
  const refreshAgentSettingsIdentity = () => {
    const id = params.agentId;
    void fetchAgent(id).then((updated) => {
      if (params.agentId === id) setAgent(updated);
    }, () => undefined);
    window.dispatchEvent(new Event("chat-projects-changed"));
  };
  // The gateway of a captured dashboard comes from the resolved agent, never from an ID suffix or a tool result.
  const chatGateway = () => (agent.loading || agent.error ? undefined : agent()?.gateway);
  const [durableSendNotice, setDurableSendNotice] = createSignal<{ scope: string; message: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const sessionKey = () => getSessionKey(params.agentId);
  const durableMain = createMemo(() => agent()?.id === params.agentId && modeEnabled() &&
    targetsDurableMain(agent()?.durable === true, explicitSessionId()));
  const shell = durableMain;
  const threadId = createMemo(() => shell() && typeof searchParams.thread === "string" ? searchParams.thread || undefined : undefined);
  const [focusVisible, setFocusVisible] = createSignal(document.visibilityState === "visible");
  const updateFocusVisibility = () => setFocusVisible(document.visibilityState === "visible");
  document.addEventListener("visibilitychange", updateFocusVisibility);
  onCleanup(() => document.removeEventListener("visibilitychange", updateFocusVisibility));
  createEffect(() => {
    if (!durableMain() || threads.draftActive() || !focusVisible() || impersonationStatus()?.active) return;
    saveAgentFocus(params.agentId, threadId() ?? null);
  });
  createEffect(() => {
    if (!durableMain() || threads.draftActive() || !focusVisible() || impersonationStatus()?.active) return;
    const current = feed();
    if (current?.status() === "ready" && !current.live()) markAgentRead(params.agentId, current.items(), threadId());
  });
  const selectedSessionId = () => {
    const thread = threadId();
    return thread ? "thread:" + thread : explicitSessionId();
  };
  const switchThread = (id?: string) => {
    if (id === threadId()) return;
    const query = new URLSearchParams(location.search);
    if (id) query.set("thread", id);
    else query.delete("thread");
    navigate(location.pathname + (query.size ? `?${query}` : ""), { scroll: false });
  };
  const dashboardFromUrl = () => typeof searchParams.dashboard === "string" ? searchParams.dashboard : undefined;
  if (dashboardFromUrl() && searchParams.new === "1" && !explicitSessionId()) startNewChat(params.agentId);
  const [memoryRead, { refetch: refreshMemory, mutate: mutateMemory }] = createResource(() => shell() ? params.agentId : undefined, async (id) => {
    try { return { id, data: await fetchMemory(id), fetchedAt: Date.now(), error: false }; }
    catch { return { id, data: undefined, fetchedAt: undefined, error: true }; }
  });
  const memory = () => memoryRead.latest?.id === params.agentId ? memoryRead.latest : undefined;
  const memoryUse = () => memoryFraction(memory()?.data?.gauge);
  const memoryRing = () => <span class="memory-ring" aria-hidden="true"
    classList={{ "memory-full": memoryUse() >= 0.7 }}
    style={{ "--memory-fill": `${memoryUse() * 100}%` }} />;
  const [artifactQuery, setArtifactQuery] = createSignal("");
  const [artifactsHomeSelected, setArtifactsHomeSelected] = createSignal(true);
  const artifactList = createArtifactList(() => ({ agentId: params.agentId, gateway: agent()?.gateway }), artifactQuery);
  createEffect(on(() => params.agentId, () => setArtifactQuery(""), { defer: true }));

  // Register agent panels here in toolbar and phone tab order.
  const artifactsPanel: PanelDefinition = {
    id: "artifacts",
    label: "Artifacts",
    title: () => `${agentName()}'s artifacts`,
    icon: () => <Icon name="shapes" aria-hidden="true" />,
    homeTab: true,
    onOpen: () => {
      setArtifactsHomeSelected(true);
      void artifactList.refresh();
    },
    content: () => <ArtifactsPanel agentName={agentName()} query={artifactQuery()} setQuery={setArtifactQuery}
      list={artifactList} onOpen={openCapturedArtifact} onShowInChat={showArtifactInChat} />,
  };
  const memoryPanel: PanelDefinition = {
    id: "memory",
    label: "Memory",
    title: () => `What ${agent()?.name ?? "the agent"} remembers`,
    icon: memoryRing,
    detail: () => memoryUse() >= 0.7 ? "Getting full" : undefined,
    onOpen: () => void refreshMemory(),
    content: () => <MemoryPanel agentName={agent()?.name ?? "the agent"}
      data={memory()?.data} fetchedAt={memory()?.fetchedAt} loading={memoryRead.loading} error={memory()?.error}
      retry={() => void refreshMemory()} jump={jumpToMemoryRef} openThread={(id) => void threads.open(id)} dropTopic={dropTopic} />,
  };
  const extensionsAgent = createMemo(() => {
    if (agent.state !== "ready" && agent.state !== "refreshing") return;
    if (agent.latest?.id === params.agentId) return agent.latest;
  });
  const extensionsGateway = createMemo(() => extensionsAgent()?.gateway);
  const extensionsRequester = useRequester(extensionsGateway);
  const extensions = createAgentExtensions(createMemo(() => extensionsAgent()?.id), extensionsGateway, extensionsRequester);
  const extensionsPanel: PanelDefinition = {
    id: "extensions",
    label: "Extensions",
    title: () => "Extensions",
    icon: () => <Icon name="puzzle" aria-hidden="true" />,
    detail: () => {
      const count = extensions.onCount();
      if (extensions.state() === "ready" && count !== undefined) return `${count} on`;
    },
    attention: extensions.attention,
    onOpen: () => void extensions.refresh(),
    content: () => <ExtensionsPanel agentName={agent.latest?.name ?? "the agent"} extensions={extensions}
      hasPanel={(id) => panels.panels().some((panel) => panel.id === id)} openPanel={panels.open} />,
  };
  const jobsAgentId = createMemo(() => extensionsRequester().isExtensionEnabled("scheduler") ? extensionsAgent()?.id : undefined);
  const jobs = createAgentJobs(jobsAgentId, extensionsGateway, extensionsRequester, () => panels.isOpen("jobs"));
  const jobsPanel: PanelDefinition = {
    id: "jobs",
    label: "Jobs",
    title: () => "Jobs",
    icon: () => <Icon name="calendar-clock" aria-hidden="true" />,
    detail: jobs.nextHint,
    attention: jobs.attention,
    dirty: jobs.dirty,
    onOpen: jobs.refresh,
    content: () => <JobsPanel agentName={agent.latest?.name ?? "the agent"} state={jobs} />,
  };
  const webhooksAgentId = createMemo(() => extensionsRequester().isExtensionEnabled("webhooks") ? extensionsAgent()?.id : undefined);
  const [webhooksDirty, setWebhooksDirty] = createSignal(false);
  const [webhooksRefresh, setWebhooksRefresh] = createSignal(0);
  const refreshOpenWebhooks = () => {
    if (!panels.isOpen("webhooks")) return false;
    setWebhooksRefresh((version) => version + 1);
    return true;
  };
  const webhooks = createWebhookAttention(webhooksAgentId, extensionsGateway, () => agentWorking(), refreshOpenWebhooks);
  const refreshChangedWebhooks = (id: string, gateway: string | undefined) => queueMicrotask(() => {
    if (webhooksAgentId() === id && extensionsGateway() === gateway && !refreshOpenWebhooks()) webhooks.refresh();
  });
  const webhooksPanel: PanelDefinition = {
    id: "webhooks",
    label: "Webhooks",
    title: () => "Webhooks",
    icon: () => <Icon name="webhook" aria-hidden="true" />,
    attention: () => webhooks.waitingCount() ? `${webhooks.waitingCount()} waiting for approval` : undefined,
    dirty: webhooksDirty,
    content: () => <WebhooksBody agentId={params.agentId} refreshVersion={webhooksRefresh()}
      onListChange={webhooks.replaceList} onDirtyChange={setWebhooksDirty}
      onRefreshNeeded={refreshChangedWebhooks} onFormBackdropClick={panels.dismissOverlayAt} />,
  };
  const devicePanel: PanelDefinition = {
    id: "device",
    label: DEVICE_ACCESS_LABEL,
    title: () => DEVICE_ACCESS_LABEL,
    icon: () => <Icon name="laptop" aria-hidden="true" />,
    leading: true,
    warningLabel: () => !threads.draftActive() && device.link()?.connected && device.settings()?.mode === "full"
      ? "Full access" : undefined,
    attention: () => deviceAttention(),
    detail: () => {
      const current = device.settings();
      if (!current || threads.draftActive() || deviceAttention()) return;
      const mode = current.mode === "full" ? "Nothing asks first, commands too"
        : current.mode === "workspace" ? "Trusts " + current.workspaceFolder : "Ask every time";
      return mode + (threadId() ? " · this thread" : " · this chat");
    },
    onOpen: () => device.read(),
    content: () => <DeviceAccessPanel device={device} agentName={agentName()} gateway={extensionsGateway() ?? ""}
      scope={deviceScope()} draft={threads.draftActive()} />,
  };
  const panels = createPanelHost(() => [
    ...(extensionsGateway() ? [devicePanel] : []),
    extensionsPanel,
    ...(jobsAgentId() ? [jobsPanel] : []),
    ...(webhooksAgentId() ? [webhooksPanel] : []),
    ...(shell() ? [artifactsPanel, memoryPanel] : []),
  ], "agent-chat");
  useBeforeLeave((event) => {
    if (event.defaultPrevented) return;
    if (settingsOpen() && settingsSaving()) { event.preventDefault(); return; }
    if (panels.dirty() || (settingsOpen() && settingsDirty())) {
      event.preventDefault();
      afterSettings(() => panels.close(() => event.retry(true)));
    } else if (settingsOpen()) closeSettings();
  });
  const dropTopic = async (id: string, title: string) => {
    const agentId = params.agentId;
    await dropMemoryTopic(agentId, id, title);
    if (params.agentId !== agentId) return;
    mutateMemory((current) => {
      if (current?.id !== agentId || !current.data) return current;
      const topics = current.data.topics.filter((topic) => topic.kind !== "open" || topic.id !== id || topic.title !== title);
      return { ...current, data: { ...current.data, topics } };
    });
    // Let any same-tick resource refresh start before replacing it with a post-drop read.
    queueMicrotask(() => { if (params.agentId === agentId && shell()) void refreshMemory(); });
  };
  const threads = createDurableThreads(() => shell() ? params.agentId : undefined, threadId, switchThread, (removedId) => {
    mutateMemory((current) => {
      if (current?.id !== params.agentId || !current.data) return current;
      const topics = current.data.topics.map((topic) => topic.threadId === removedId ? { ...topic, threadId: undefined } : topic);
      return { ...current, data: { ...current.data, topics } };
    });
    if (panels.isOpen("memory")) void refreshMemory();
  });
  createEffect(on(() => params.agentId, () => panels.close(), { defer: true }));
  const [suggestions] = createResource(
    () => [params.agentId, explicitSessionId()] as const,
    ([agentId]) => fetchAgentSuggestions(agentId)
  );

  // Get project ID from query params or session
  const currentProjectId = createMemo(() => {
    // First try query param
    if (typeof searchParams.project === "string" && searchParams.project.trim()) {
      return searchParams.project;
    }
    // Otherwise use resolved session's projectId if available
    // We'll need to fetch sessions to get this
    return undefined;
  });

  const [allSessions, { refetch: refetchSessions }] = createResource(
    () => explicitSessionId(),
    async (sessionId) => {
      if (!sessionId) return { items: [] };
      return fetchAgentSessions({ includeArchived: true });
    }
  );

  const sessionProjectId = createMemo(() => {
    const sid = explicitSessionId();
    if (!sid || !allSessions()) return undefined;
    const session = allSessions()?.items.find(s => s.sessionId === sid);
    return session?.projectId ?? undefined;
  });

  const isSessionArchived = createMemo(() => {
    const sid = explicitSessionId();
    if (!sid || !allSessions()) return false;
    const session = allSessions()?.items.find(s => s.agentId === params.agentId && s.sessionId === sid);
    return session?.archived != null;
  });

  const projectId = () => currentProjectId() ?? sessionProjectId();

  const [project] = createResource(
    projectId,
    async (id) => {
      if (!id) return null;
      try {
        return await fetchChatProject(id);
      } catch {
        return null;
      }
    }
  );

  const sessionPrefix = () => `${params.agentId}:${sessionKey()}:`;
  const draftScope = () => sessionPrefix() + "draft";
  const currentSession = () => threads.draftActive() ? draftScope() : sessionPrefix() + (selectedSessionId() ?? "");
  const [sendingDraft, setSendingDraft] = createSignal<Composer>();
  // Only Durable composers outlive a run visit; a plain chat keeps one composer for this view.
  const localComposer = newComposer();
  onCleanup(() => localComposer.files.clearFiles());
  const composer = createMemo(() => {
    if (!shell()) return localComposer;
    // The explicit Main selector and the bare route are the same Main composer.
    const sessionId = selectedSessionId();
    const scope = threads.draftActive() ? draftScope()
      : sessionPrefix() + (sessionId === DURABLE_MAIN_SESSION_ID ? "" : sessionId ?? "");
    const current = composers.get(scope) ?? newComposer();
    composers.set(scope, current);
    return current;
  });
  const draftSending = () => sendingDraft() === composer();
  const input = () => composer().text();
  const setInput = (text: string) => composer().setText(text);
  const pendingFiles = () => composer().files.pendingFiles();
  const uploadingFiles = () => composer().files.uploadingFiles();
  const setUploadError = (message: string) => composer().files.setUploadError(message);
  // The Draft tab belongs to this view, so a run visit disposes it just like closing the tab.
  createEffect(on(() => threads.hasDraft() ? draftScope() : undefined, (scope) => {
    if (!scope) return;
    onCleanup(() => {
      composers.get(scope)?.files.clearFiles();
      composers.delete(scope);
    });
  }));
  const durableSendError = () => {
    const notice = durableSendNotice();
    return notice?.scope === currentSession() ? notice.message : undefined;
  };
  const setDurableSendError = (message: string) => setDurableSendNotice(message ? { scope: currentSession(), message } : undefined);
  createEffect(on(currentSession, () => {
    setDurableSendError("");
    setUploadError("");
  }, { defer: true }));
  // Live views to open, in arrival order and one per view. They wait for the agent (it fixes the tab key)
  // and the history (it restores saved tabs first). Each stays queued until the conversation holds its result.
  // `after` is the number of history requests started when the view arrived.
  const [openRequests, setOpenRequests] = createSignal<{ session: string; views: Map<string, { view: McpAppViewReference; after: number }>; last: McpAppViewReference }>();
  function requestOpen(view: McpAppViewReference) {
    if (view.server !== "yoplai" || (
      view.resourceUri !== "ui://yoplai/dashboard" && !isExtensionFrameView(view) &&
      !(view.file && ["html", "markdown", "pdf"].includes(classifyFile(view.file)))
    )) return;
    const scope = currentSession();
    setOpenRequests((current) => {
      const views = current?.session === scope ? new Map(current.views) : new Map<string, { view: McpAppViewReference; after: number }>();
      views.set(appViewKey(view), { view, after: session.historyRequests() });
      return { session: scope, views, last: view };
    });
  }
  const feedScope = createMemo(() => durableMain() && !threads.draftActive() ? params.agentId : undefined);
  const feedChat = createMemo(on([feedScope, threadId], ([agentId, thread]) => {
    if (!agentId) return;
    const requests = new AbortController();
    const read = (selector = {}) => fetchFeedWindow(agentId, selector, FEED_PAGE_SIZE,
      AbortSignal.any([requests.signal, AbortSignal.timeout(15_000)]), thread);
    const feed = createFeedWindow(read, preserveFeedScroll);
    const details = createFeedDetails((id, signal) => fetchFeedDetail(agentId, id, signal, thread), preserveFeedScroll);
    const subagents = createChatSubagents(agentId, thread ? `thread:${thread}` : "main", (run) => void jumpToSubagentReport(run), panels.close);
    const scope = currentSession();
    let offlineNotice: ReturnType<typeof durableSendNotice>;
    const watch = thread ? watchThreadFeed(agentId, () => {
      const notice = untrack(durableSendNotice);
      offlineNotice = notice?.scope === scope && notice.message === "gateway_offline" ? notice : undefined;
      return read();
    }, (frame) => {
      feed.onFrame(frame);
      if (frame.type === "feed_snapshot") void subagents.refresh();
      if (offlineNotice) setDurableSendNotice((notice) => notice === offlineNotice ? undefined : notice);
    }) : undefined;
    const stop = thread ? undefined : subscribeToFeed(agentId, FEED_PAGE_SIZE, (frame) => {
      feed.onFrame(frame);
      if (frame.type === "feed_snapshot") void subagents.refresh();
      if (agentId === jobsAgentId()) {
        const items = frame.type === "feed_snapshot" ? frame.items : frame.type === "feed_delta" ? frame.upsert : [];
        for (const item of items) {
          if (item.role === "event" && item.kind === "background" && item.surface === "job") jobs.noteJobEvent(item.run);
        }
      }
    }, feed.disconnected, () => {
      threads.refresh();
      void subagents.refresh();
    }, subagents.changed);
    onCleanup(() => {
      feed.dispose();
      requests.abort();
      watch?.stop();
      stop?.();
    });
    return { feed, details, watch, subagents };
  }));
  const feed = () => feedChat()?.feed;

  const session = createChatSession({
    durableMainEnabled: durableMain,
    draftActive: threads.draftActive,
    durableLive: () => feed()?.live(),
    durableThreadId: threadId,
    onDurableSubagentChanged: (event) => feedChat()?.subagents.changed(event),
    onDurableEvent: (type, id) => {
      if (!shell()) return;
      if (type === "history_updated") {
        threads.refresh();
        if (id === DURABLE_MAIN_SESSION_ID) {
          window.dispatchEvent(new CustomEvent("durable-history-updated", { detail: params.agentId }));
          void refreshMemory();
        }
      }
      if (threadId() && (id === selectedSessionId() || !id)) {
        if (!id && type === "history_updated") void feedChat()?.subagents.refresh();
        feedChat()?.watch?.refresh(type === "history_updated");
      }
    },
    onDurableError: setDurableSendError,
    agentId: () => params.agentId,
    agent,
    sessionKey,
    explicitSessionId: selectedSessionId,
    viewMode,
    projectId: () => searchParams.project ? String(searchParams.project) : undefined,
    isArchived: isSessionArchived,
    isImpersonating: () => !!impersonationStatus()?.active,
    isUploading: uploadingFiles,
    onLiveView: requestOpen,
    uploadPending,
    onArchiveRestored: () => {
      showToast("Chat restored", "success");
      void refetchSessions();
      window.dispatchEvent(new Event("chat-projects-changed"));
    },
    onRemoteReset: async () => {
      clearPendingFiles();
      setUploadError("");
      const query = new URLSearchParams(location.search);
      query.delete("session");
      const search = query.toString();
      const url = `${location.pathname}${search ? `?${search}` : ""}${location.hash}`;
      await startTransition(() => {
        navigate(url, { replace: true, state: location.state });
      });
    },
    onSessionReset: (sessionId) => {
      clearPendingFiles();
      navigate(`/chat/${encodeURIComponent(params.agentId)}?session=${encodeURIComponent(sessionId)}`);
    },
    preservePrependScroll: (prepend) => {
      const requestedSession = currentSession();
      const container = messagesContainerRef;
      const previousHeight = container?.scrollHeight ?? 0;
      const previousTop = container?.scrollTop ?? 0;
      setAutoScrollPinned(false);
      prepend();
      requestAnimationFrame(() => {
        if (container && requestedSession === currentSession()) {
          container.scrollTop = previousTop + container.scrollHeight - previousHeight;
        }
      });
    },
  });
  const device = createDeviceAccess({
    agentId: () => params.agentId,
    gateway: extensionsGateway,
    chat: session.deviceChatName,
    draft: threads.draftActive,
    refreshKey: () => session.deviceApprovals().length,
  });
  const deviceAttention = () => deviceLinkMessage(deviceLinkStatus(device.link()), agentName())
    ?? (device.readFailed() ? "Access settings did not load" : undefined);
  const deviceScope = () => {
    if (!shell()) return "Applies to this chat only. New chats start at Ask every time.";
    if (!threadId()) return "Applies to this chat: Main. Threads start at Ask every time.";
    const title = threads.items().find((thread) => thread.id === threadId())?.title;
    return "Applies to this thread" + (title ? ": " + title : "") + ". Main and other threads keep their own access.";
  };
  const {
    simpleMessages, fullMessages, streamingBlocks, streamingText, streamingFiles,
    activeTools, isStreaming: sessionStreaming, loading: sessionLoading, stopping, pendingQueuedMessages,
    contextUsage, contextWarning,
    compactStatusForCurrentSession,
  } = session;
  const [threadPosting, setThreadPosting] = createSignal<ReadonlySet<string>>(new Set());
  const isStreaming = () => !threads.draftActive() && (!!feed()?.live() || sessionStreaming() || threadPosting().has(currentSession()));
  const loading = () => !threads.draftActive() && (feed() ? feed()?.status() === "loading" : sessionLoading());
  const historyLoaded = () => {
    if (threads.draftActive()) return;
    const window = feed();
    if (!window) return session.historyLoaded();
    const status = window.status();
    if (status === "ready" || status === "not-found") {
      return { scope: currentSession(), sessionId: selectedSessionId(), empty: window.items().length === 0 };
    }
  };
  const setup = useOptionalSetup();
  const firstChat = createFirstChat({
    agentId: () => params.agentId, sessionId: explicitSessionId, chat: session,
    ready: () => !!agent() && historyLoaded()?.scope === currentSession() && !loading(),
  });
  const [subagentModels] = createResource(() => {
    const chat = feedChat()?.subagents;
    if (agent.loading || !chat || ![...chat.byId().values()].some((run) => run.runtime === "pi-sdk")) return false;
    return params.agentId;
  }, () => fetchAgentModels(chatGateway()).catch(() => []));
  const subagentModelName = (run: SubagentRun) =>
    [...(subagentModels.latest ?? []), ...(setup?.models() ?? [])].find((model) =>
      model.provider === run.provider && model.model === run.model
    )?.name;
  const missingModel = () => {
    const current = agent();
    const models = setup?.models();
    return current && !current.gateway && current.model && models && !models.some((model) =>
      (!model.runtime || model.runtime === current.sdk) &&
      model.provider === current.model?.provider && model.model === current.model.model &&
      (!current.model.source || model.source === current.model.source));
  };
  const repairModel = () => setupRepairHref("model", stripBase(location.pathname) + location.search);
  const [panelStorageReady, setPanelStorageReady] = createSignal(false);
  const initialPanelScope = currentSession();
  const appViews = createAppViews(session.appSessionId, () => {
    if (threads.draftActive()) return [];
    const chat = feedChat();
    return chat ? feedAppViewCalls(chat.feed, chat.details) : chatAppViewCalls(session, viewMode());
  }, currentSession, {
    agentId: () => params.agentId,
    ready: panelStorageReady,
  }, chatGateway);

  createEffect(() => {
    if (panelStorageReady()) return;
    if (currentSession() !== initialPanelScope) {
      setPanelStorageReady(true);
      return;
    }
    // Captured dashboards take their gateway from the resolved agent, so restore waits for it.
    if (agent.loading) return;
    const loaded = historyLoaded();
    const sessionId = session.appSessionId();
    if (!loaded || loaded.scope !== currentSession() || !sessionId) return;
    const row = chatViewRef?.querySelector(".chat-main")?.parentElement;
    if (row && canSplitPanel(row.getBoundingClientRect().width)) {
      const saved = loadPanelTabs(params.agentId, sessionId);
      if (saved) appViews.restore(saved, !!feed());
    }
    setPanelStorageReady(true);
  });
  // Opens the queued views from the oldest on, and stops at the first one the conversation does not hold yet:
  // a history response older than a live result drops it until the next response. A view that a history
  // requested after it arrived and after the run ended still lacks, for example one beyond the loaded page,
  // leaves the queue so it does not block the later views. A later change of the conversation runs this again,
  // so the tabs keep arrival order and the last view received ends selected.
  createEffect(() => {
    const requests = openRequests();
    const loaded = session.historyLoaded();
    if (!requests || agent.loading || !panelStorageReady()) return;
    const row = chatViewRef?.querySelector(".chat-main")?.parentElement;
    if (requests.session !== currentSession() || !row || !canSplitPanel(row.getBoundingClientRect().width)) {
      setOpenRequests(undefined);
      return;
    }
    const waiting = new Map(requests.views);
    for (const [id, { view, after }] of requests.views) {
      const key = appViewKey(view, chatGateway());
      if (!appViews.canOpen(key)) {
        if (!loaded?.refresh || loaded.scope !== requests.session || loaded.request <= after) break;
      } else untrack(() => appViews.open(key));
      waiting.delete(id);
    }
    if (waiting.size === requests.views.size) return;
    untrack(() => appViews.activate(appViewKey(requests.last, chatGateway())));
    setOpenRequests(waiting.size ? { ...requests, views: waiting } : undefined);
  });
  createEffect(on(feed, (current) => {
    if (!current) return;
    const seen = new Set<string>();
    createEffect(() => {
      const live = current.live();
      if (!live) seen.clear();
      if (!live || current.detached()) return;
      for (const call of live.toolCalls) {
        const view = call.result?.view ?? call.view;
        if (!view || call.status === "running" || seen.has(view.recordId)) continue;
        seen.add(view.recordId);
        requestOpen(view);
      }
    });
  }));
  onCleanup(appViews.close);
  // Staged dashboard notes belong to this conversation only.
  const annotations = createDashboardAnnotations(() => params.agentId);
  createEffect(on(currentSession, () => annotations.reset(), { defer: true }));
  const annotationPageCount = () => new Set(annotations.notes().map((note) => note.page.id)).size;
  const viewMessageTimes = new Map<string, number[]>();
  createEffect(on(() => `${params.agentId}\n${session.appSessionId() ?? currentSession()}`, () => viewMessageTimes.clear()));
  const handleViewMessage = async (viewKey: string, text: string): Promise<void> => {
    if (threads.draftActive()) throw new Error("Send the first message from the draft tab.");
    const trimmed = text.trim();
    if (!trimmed) throw new Error("Message is empty");
    if (trimmed.length > 4000) throw new Error("Message exceeds 4000 characters");
    const thread = threadId();
    if (thread && uploadingFiles()) throw new Error("An upload is in progress");
    const now = Date.now();
    const times = (viewMessageTimes.get(viewKey) ?? []).filter((time) => now - time < 10 * 60 * 1000);
    if (times.length && now - times[times.length - 1] < 2000) throw new Error("Wait 2 seconds between messages");
    if (times.length >= 10) throw new Error("Limit of 10 messages per 10 minutes");
    times.push(now);
    viewMessageTimes.set(viewKey, times);
    if (feed()) {
      setDurableSendError("");
      jumpToLatest();
    }
    if (thread) await postThread({ agentId: params.agentId, thread, scope: currentSession() }, trimmed);
    else await session.sendFromView(trimmed);
  };
  let focusedHomeSession: string | null = null;
  createEffect(on(historyLoaded, (loaded) => {
    if (!loaded || !location.state?.mainAgentHome || loaded.sessionId || !loaded.empty || focusedHomeSession === loaded.scope) return;
    focusedHomeSession = loaded.scope;
    requestAnimationFrame(() => {
      if (loaded.scope === currentSession() && !document.querySelector('[aria-modal="true"]')) textareaRef?.focus();
    });
  }));
  createEffect(on(session.compactStatuses, () => scrollToBottom(true), { defer: true }));

  // Empty-chat hero state. `heroEmpty` is true when the chat has no content;
  // `heroPhase` tracks hero -> exiting -> off so the composer can slide from
  // its centered hero position to the docked position once, smoothly.
  const heroEmpty = createMemo(
    () =>
      threads.draftActive() || (!loading() &&
      !isStreaming() &&
      (!linked() || historyLoaded()?.scope === currentSession()) &&
      (feed() ? historyLoaded()?.empty === true : simpleMessages().length === 0 && fullMessages().length === 0) &&
      pendingQueuedMessages().length === 0)
  );
  const [hero, setHero] = createSignal<{ scope: string; phase: "hero" | "exiting" }>();
  const heroPhase = () => {
    const shown = hero();
    // A linked chat shows its own empty state only after its transcript loads.
    return shown && (!linked() || shown.scope === currentSession()) ? shown.phase : "off";
  };
  const [heroGone, setHeroGone] = createSignal(false);
  let heroExitTimer: number | undefined;
  createEffect(() => {
    const empty = heroEmpty();
    if (empty) {
      if (heroExitTimer !== undefined) {
        window.clearTimeout(heroExitTimer);
        heroExitTimer = undefined;
      }
      setHeroGone(false);
      setHero({ scope: currentSession(), phase: "hero" });
      return;
    }
    const phase = heroPhase();
    if (phase === "off") setHero(undefined);
    if (phase === "hero") {
      setHero({ scope: currentSession(), phase: "exiting" });
      heroExitTimer = window.setTimeout(() => {
        heroExitTimer = undefined;
        if (!heroEmpty()) {
          setHeroGone(true);
          setHero(undefined);
        }
      }, 450);
    }
  });
  onCleanup(() => {
    if (heroExitTimer !== undefined) window.clearTimeout(heroExitTimer);
  });
  const [heroOneLiner, setHeroOneLiner] = createSignal(HERO_ONE_LINERS[0]);
  createEffect(() => {
    void params.agentId;
    void sessionKey();
    void explicitSessionId();
    setHeroOneLiner(pickHeroOneLiner());
  });

  let chatViewRef: HTMLDivElement | undefined;
  let messagesContainerRef: HTMLDivElement | undefined;
  let textareaRef: HTMLTextAreaElement | undefined;
  let composerZoneRef: HTMLDivElement | undefined;
  let fileInputRef: HTMLInputElement | undefined;


  onMount(() => { void loadCapabilities().catch(() => undefined); });

  const [autoScrollPinned, setAutoScrollPinned] = createSignal(true);
  const SCROLL_THRESHOLD = 40;
  let autoScrollFrame: number | undefined;
  let programmaticScrollUntil = 0;
  let programmaticTop = 0;
  const recordProgrammaticScroll = () => {
    programmaticTop = messagesContainerRef?.scrollTop ?? 0;
    programmaticScrollUntil = performance.now() + 100;
  };

  const checkIsAtBottom = () => {
    if (!messagesContainerRef) return true;
    const { scrollTop, scrollHeight, clientHeight } = messagesContainerRef;
    return scrollHeight - scrollTop - clientHeight <= SCROLL_THRESHOLD;
  };

  const handleScroll = () => {
    const window = feed();
    // A pinned bottom scroll is already queued: this event is layout fallout (e.g. a feed swap clamping to 0).
    if (autoScrollFrame !== undefined && autoScrollPinned()) return;
    if (performance.now() < programmaticScrollUntil &&
      (!window || Math.abs((messagesContainerRef?.scrollTop ?? 0) - programmaticTop) < 1)) return;
    const atBottom = checkIsAtBottom();
    setAutoScrollPinned(atBottom && !window?.detached());
    if (!window || !messagesContainerRef) return;
    if (messagesContainerRef.scrollTop <= SCROLL_THRESHOLD && window.hasBefore()) {
      void window.loadBefore();
    } else if (atBottom && window.hasAfter()) {
      void window.loadAfter();
    }
  };

  const handleUserScrollIntent = () => {
    programmaticScrollUntil = 0;
    if (!checkIsAtBottom()) setAutoScrollPinned(false);
  };

  const scrollToBottom = (force = false) => {
    if (!messagesContainerRef) return;
    if (force) setAutoScrollPinned(true);
    if (!(force || autoScrollPinned())) return;
    if (autoScrollFrame !== undefined) cancelAnimationFrame(autoScrollFrame);
    autoScrollFrame = requestAnimationFrame(() => {
      autoScrollFrame = undefined;
      if (!messagesContainerRef) return;
      if (!(force || autoScrollPinned())) return;
      messagesContainerRef.scrollTop = messagesContainerRef.scrollHeight;
      recordProgrammaticScroll();
    });
  };

  // Embedded views (iframes, images, file previews) size after the first scroll and do not emit scroll events.
  onMount(() => {
    const container = messagesContainerRef;
    if (!container || typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver((entries) => {
      if (composerZoneRef && entries.some(({ target }) => target === composerZoneRef)) {
        container.style.setProperty("--composer-height", `${composerZoneRef.offsetHeight}px`);
      }
      if (!autoScrollPinned() || feed()?.detached()) return;
      container.scrollTop = container.scrollHeight;
      recordProgrammaticScroll();
    });
    const observe = () => {
      resize.disconnect();
      for (const element of [container, ...container.children]) resize.observe(element);
      if (composerZoneRef) resize.observe(composerZoneRef);
    };
    const children = new MutationObserver(observe);
    observe();
    children.observe(container, { childList: true });
    onCleanup(() => {
      children.disconnect();
      resize.disconnect();
    });
  });

  let feedScrollFrame: number | undefined;
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  const [flashing, setFlashing] = createSignal<string>();
  function preserveFeedScroll() {
    const container = messagesContainerRef;
    const current = feed();
    if (!container || feedScrollFrame !== undefined) return;
    if (autoScrollPinned() && !current?.detached()) {
      scrollToBottom();
      return;
    }
    const restore = captureFeedScroll(container);
    if (!restore) return;
    feedScrollFrame = requestAnimationFrame(() => {
      feedScrollFrame = undefined;
      if (current !== feed() || container !== messagesContainerRef) return;
      restore();
      recordProgrammaticScroll();
    });
  }
  function cancelFeedScroll() {
    if (feedScrollFrame !== undefined) cancelAnimationFrame(feedScrollFrame);
    feedScrollFrame = undefined;
  }
  function jumpToLatest() {
    const current = feed();
    if (!current) return;
    cancelFeedScroll();
    clearFeedCentering(messagesContainerRef);
    setAutoScrollPinned(true);
    const jump = current.jumpToLatest();
    scrollToBottom(true);
    return jump.then(() => {
      if (current === feed() && autoScrollPinned() && !current.detached()) scrollToBottom();
    });
  }
  const [flashingSubagent, setFlashingSubagent] = createSignal<string | undefined>(undefined, { equals: false });
  let dispatchFlashTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelDispatchJump: (() => void) | undefined;
  let dispatchJumpGeneration = 0;
  createEffect(on(feed, () => {
    setFlashingSubagent(undefined);
    onCleanup(() => {
      clearTimeout(dispatchFlashTimer);
      cancelDispatchJump?.();
      dispatchJumpGeneration += 1;
    });
  }));

  async function jumpToSubagentDispatch(id: string) {
    const current = feed();
    const container = messagesContainerRef;
    if (!current || !container) return;
    cancelDispatchJump?.();
    const generation = ++dispatchJumpGeneration;
    const flash = () => {
      const row = [...container.querySelectorAll<HTMLElement>("[data-subagent-call]")].find((item) => item.dataset.subagentCall === id);
      if (!row || feed() !== current) return false;
      cancelFeedScroll();
      setAutoScrollPinned(false);
      centerFeedElement(container, row);
      recordProgrammaticScroll();
      clearTimeout(dispatchFlashTimer);
      setFlashingSubagent(id);
      dispatchFlashTimer = setTimeout(() => setFlashingSubagent(undefined), 900);
      return true;
    };
    if (flash()) return;
    await jumpToLatest();
    if (feed() !== current || generation !== dispatchJumpGeneration || flash()) return;
    // A settled answer can still be loading its detail after the tail arrives.
    const observer = new MutationObserver(() => { if (flash()) cancel(); });
    const timer = setTimeout(() => cancel(), 2000);
    function cancel() {
      clearTimeout(timer);
      observer.disconnect();
      if (cancelDispatchJump === cancel) cancelDispatchJump = undefined;
    }
    cancelDispatchJump = cancel;
    observer.observe(container, { childList: true, subtree: true });
  }

  async function jumpToSubagentReport(run: SubagentRun) {
    const current = feed();
    if (!current) return;
    const find = () => current.items().find((item) =>
      item.role === "event" && item.kind === "subagent" && item.run === run.id && item.attempt === run.startedAt);
    let report = find();
    if (!report || !messagesContainerRef || !findFeedMessage(messagesContainerRef, report.id)) {
      await jumpToLatest();
      if (current !== feed()) return;
      report = find();
    }
    if (!report) return;
    setAutoScrollPinned(false);
    current.flashMessage(report.id);
  }

  const [messageHash, setMessageHash] = createSignal(location.hash);
  createEffect(() => setMessageHash(location.hash));
  const onHashChange = () => setMessageHash(window.location.hash);
  window.addEventListener("hashchange", onHashChange);
  onCleanup(() => window.removeEventListener("hashchange", onHashChange));
  const anchorId = () => new URLSearchParams(messageHash()?.slice(1)).get("m");
  createEffect(on([feed, anchorId, () => location.state?.feedSearch], ([window, id]) => {
    cancelFeedScroll();
    clearFeedCentering(messagesContainerRef);
    clearTimeout(flashTimer);
    setFlashing(undefined);
    if (!window) return;
    setAutoScrollPinned(!id);
    if (id) void window.openAround(id);
    else void window.openTail();
  }));
  createEffect(on(() => feed()?.flash(), (anchor) => {
    if (!anchor) return;
    clearTimeout(flashTimer);
    setFlashing(undefined);
    cancelFeedScroll();
    const frame = requestAnimationFrame(() => {
      if (!messagesContainerRef || !centerFeedMessage(messagesContainerRef, anchor.id)) return;
      recordProgrammaticScroll();
      setFlashing(anchor.id);
      flashTimer = setTimeout(() => setFlashing(undefined), 1200);
    });
    onCleanup(() => cancelAnimationFrame(frame));
  }));
  createEffect(on(() => feed()?.status(), (status) => {
    if (status !== "not-found") return;
    cancelFeedScroll();
    scrollToBottom(true);
  }));
  onCleanup(() => {
    cancelFeedScroll();
    clearTimeout(flashTimer);
  });

  const canAttachFiles = () =>
    !loading() &&
    !uploadingFiles() &&
    !isStreaming() &&
    !impersonationStatus()?.active;

  const getFileDropError = () => {
    if (isStreaming()) {
      return "Wait for the current response before attaching files.";
    }
    if (uploadingFiles()) {
      return "Wait for the current upload to finish before attaching files.";
    }
    if (loading()) {
      return "Wait for the chat to finish loading before attaching files.";
    }
    return "";
  };

  const resizeTextarea = () => {
    if (!textareaRef) return;
    textareaRef.style.height = "auto";
    textareaRef.style.height = `${textareaRef.scrollHeight}px`;
  };
  createEffect(on(composer, () => queueMicrotask(resizeTextarea), { defer: true }));

  const prefillSuggestion = (prompt: string) => {
    setInput(prompt);
    requestAnimationFrame(() => {
      resizeTextarea();
      textareaRef?.focus();
    });
  };

  const clearPendingFiles = () => composer().files.clearFiles();
  const addPendingFiles = (files: FileList | File[]) => composer().files.attachFiles(files);
  const drop = createFileDrop({
    root: () => chatViewRef,
    canAttach: canAttachFiles,
    refusal: getFileDropError,
    onFiles: addPendingFiles,
    onRefusal: setUploadError,
  });


  createEffect(() => {
    const window = feed();
    if (window) {
      window.items();
      if (!window.detached()) {
        window.live();
        scrollToBottom();
      }
      return;
    }
    simpleMessages();
    fullMessages();
    streamingText();
    void streamingBlocks().length;
    streamingFiles();
    activeTools();
    scrollToBottom();
  });

  onCleanup(() => {
    if (autoScrollFrame !== undefined) cancelAnimationFrame(autoScrollFrame);
  });

  const threadSendRetries = new Map<string, { text: string; fileKey?: string; id: string }>();
  async function postThread(
    { agentId, thread, scope }: { agentId: string; thread: string; scope: string },
    text: string,
    files?: { attachments: FileAttachment[]; key: string },
  ) {
    if (threadPosting().has(scope)) return;
    const retry = threadSendRetries.get(scope);
    const retrying = retry?.text === text && retry.fileKey === files?.key;
    const request = retrying ? retry : { text, fileKey: files?.key, id: crypto.randomUUID() };
    setThreadPosting((pending) => new Set([...pending, scope]));
    const selected = currentSession() === scope;
    if (selected) {
      setDurableSendError("");
      jumpToLatest();
    }
    const clearPending = selected ? feed()?.addPendingSend(text, agent()?.queueMode) : undefined;
    const clearPosting = () => setThreadPosting((pending) => new Set([...pending].filter((item) => item !== scope)));
    try {
      const { inTurn } = await sendThreadMessage(agentId, thread, text, request.id, files?.attachments);
      clearPending?.setInTurn(inTurn);
      // The original submission may have reached the feed before its HTTP response was lost.
      if (retrying) clearPending?.();
      threadSendRetries.delete(scope);
      const watch = currentSession() === scope ? feedChat()?.watch : undefined;
      if (watch) watch.refresh(true, clearPosting);
      else clearPosting();
    } catch (error) {
      clearPosting();
      clearPending?.();
      threadSendRetries.set(scope, request);
      if (currentSession() === scope) {
        setDurableSendError(error instanceof Error ? error.message : "Could not send the message.");
        feedChat()?.watch?.refresh(true);
      }
      throw error;
    }
  }

  async function uploadPending(
    currentPendingFiles: readonly PendingFile[],
    { agentId, scope } = { agentId: params.agentId, scope: currentSession() },
    keepFiles = false,
  ) {
    const { files } = composer();
    files.setUploadingFiles(true);
    files.setUploadError("");
    try {
      const attachments = await uploadFiles(currentPendingFiles.map((item) => item.file), agentId);
      const inboundFiles = attachments.map((attachment, index) =>
        attachmentToFileBlock(attachment, currentPendingFiles[index])
      );
      if (!keepFiles) currentPendingFiles.forEach(({ id }) => files.removeFile(id));
      return { attachments, inboundFiles };
    } catch (error) {
      if (currentSession() === scope && composer().files === files) {
        files.setUploadError(error instanceof Error ? error.message : "File upload failed");
      }
      return "failed" as const;
    } finally {
      files.setUploadingFiles(false);
    }
  }

  let submittingDurableDraft = false;
  const handleSend = async () => {
    const main = durableMain();
    const draft = threads.draftActive();
    session.flushFinished();

    if (impersonationStatus()?.active) return;
    const draftText = input();
    const text = draftText.trim();
    if (draft && (draftSending() || threads.busy() || text === "/stop" || text === "/compact")) return;
    const stoppingMain = main && text === "/stop";
    if (!stoppingMain && ((main && submittingDurableDraft) || loading() || uploadingFiles())) return;
    const currentPendingFiles = pendingFiles();
    const hasFiles = currentPendingFiles.length > 0;
    const hasNotes = annotations.notes().length > 0;
    if (!text && !hasFiles && !hasNotes) return;
    if (!stoppingMain && isStreaming() && hasFiles) {
      setUploadError("Wait for the current response before attaching files.");
      return;
    }

    // Treat /stop as an interrupt
    if (text === "/stop") {
      setInput("");
      if (textareaRef) textareaRef.style.height = "auto";
      await handleStop(stoppingMain);
      return;
    }

    if (text === "/compact" && !main) {
      setInput("");
      if (textareaRef) textareaRef.style.height = "auto";
      await session.compact().catch(() => undefined);
      return;
    }

    const message = annotations.compose(text);
    const selectedThread = threadId();
    if (selectedThread || draft) {
      const agentId = params.agentId;
      const prefix = sessionPrefix();
      const scope = currentSession();
      const sendingComposer = composer();
      if (threadPosting().has(scope)) return;
      if (draft) setSendingDraft(sendingComposer);
      try {
        const uploaded = hasFiles ? await uploadPending(currentPendingFiles, { agentId, scope }, draft) : undefined;
        if (uploaded === "failed") {
          if (!draft && scope !== currentSession()) currentPendingFiles.forEach(({ id }) => sendingComposer.files.removeFile(id));
          return;
        }
        const files = uploaded && {
          attachments: uploaded.attachments,
          key: JSON.stringify(currentPendingFiles.map(({ file }) => [file.name, file.size, file.lastModified])),
        };
        let target = { agentId, thread: selectedThread!, scope };
        if (draft) {
          if (composers.get(scope) !== sendingComposer || params.agentId !== agentId || !threads.hasDraft()) return;
          const created = await threads.createFromDraft((error) => {
            if (scope === currentSession()) setDurableSendError(error);
          });
          if (!created) return;
          target = { agentId, thread: created.id, scope: prefix + "thread:" + created.id };
          if (composers.get(scope) === sendingComposer) composers.delete(scope);
          composers.set(target.scope, sendingComposer);
          currentPendingFiles.forEach(({ id }) => sendingComposer.files.removeFile(id));
          if (params.agentId === agentId) {
            await startTransition(() => {
              if (threads.draftActive()) threads.select(created.id);
            });
            if (params.agentId === agentId) threads.closeDraft();
          }
        }
        if (sendingComposer.text() === draftText) {
          sendingComposer.setText("");
          if (target.scope === currentSession() && textareaRef) textareaRef.style.height = "auto";
        }
        try {
          await postThread(target, message.text || "Attached file(s).", files);
          if (target.scope === currentSession()) message.sent();
        } catch {
          if (!sendingComposer.text()) sendingComposer.setText(draftText);
          if (hasFiles) sendingComposer.files.attachFiles(currentPendingFiles.map(({ file }) => file));
          if (target.scope === currentSession()) resizeTextarea();
        }
      } finally {
        if (draft) setSendingDraft((current) => current === sendingComposer ? undefined : current);
      }
      return;
    }
    if (main) {
      submittingDurableDraft = true;
      setDurableSendError("");
      jumpToLatest();
    }
    const draftScope = main ? currentSession() : undefined;
    const clearPending = main ? feed()?.addPendingSend(message.text || "Attached file(s).", agent()?.queueMode) : undefined;
    let rejected = false;
    const restoreDraft = () => {
      if (draftScope !== currentSession()) return;
      rejected = true;
      setUploadError("");
      if (!input()) {
        setInput(draftText);
        resizeTextarea();
      }
      if (hasFiles) addPendingFiles(currentPendingFiles.map(({ file }) => file));
    };
    try {
      const result = await session.send({
        text: message.text,
        pendingFiles: currentPendingFiles,
        onAdmitted: clearPending?.setInTurn,
        onDurableFailure: main ? (code) => {
          const rejected = code === "send_rejected";
          clearPending?.(rejected);
          if (rejected) restoreDraft();
        } : undefined,
      });
      if (result.kind === "blocked") clearPending?.();
      if (result.kind === "sent" && (!main || draftScope === currentSession())) {
        message.sent();
        if (!rejected && (!main || input() === draftText)) {
          setInput("");
          if (textareaRef) textareaRef.style.height = "auto";
        }
        if (!main) scrollToBottom(true);
      }
    } catch (error) {
      clearPending?.();
      throw error;
    } finally {
      if (main) submittingDurableDraft = false;
    }
  };

  const handlePaste = (e: ClipboardEvent) => {
    const images = Array.from(e.clipboardData?.files ?? []).filter((file) => file.type.startsWith("image/"));
    if (images.length === 0) return;
    e.preventDefault();
    const pasteError = getFileDropError();
    if (pasteError) {
      setUploadError(pasteError);
      return;
    }
    addPendingFiles(images);
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleStop = async (unbound = false) => {
    if (threads.draftActive()) return;
    const result = await session.stop(unbound || (!!threadId() && threadPosting().has(currentSession()) && !feed()?.live()));
    if (result.error) setUploadError(result.error);
    if (result.status === "already_finished") showToast("Run already finished.");
  };

  const startFreshChat = (agentId: string) => panels.close(() => {
    appViews.close();
    annotations.reset();
    session.startNewChat(agentId);
    clearPendingFiles();
    setUploadError("");
    setInput("");
    navigate(`/chat/${encodeURIComponent(agentId)}`);
    requestAnimationFrame(() => textareaRef?.focus());
  });

  let openedDashboard: string | undefined;
  createEffect(() => {
    const id = dashboardFromUrl();
    if (!id) { openedDashboard = undefined; return; }
    const agentId = params.agentId;
    const link = agentId + "\n" + id;
    const mainLink = !explicitSessionId() && searchParams.new !== "1";
    if (openedDashboard === link || ((agentId.includes("@") || mainLink) && agent.loading)) return;
    openedDashboard = link;
    const gateway = chatGateway();
    const open = (title: string) => {
      if (params.agentId !== agentId || openedDashboard !== link) return;
      panels.close(() => {
        if (params.agentId !== agentId || openedDashboard !== link) return;
        if (!agent.error) {
          feedChat()?.subagents.openLog(undefined);
          appViews.openFrame({ kind: "dashboard", id, title, ...(gateway ? { gateway } : {}) });
        }
        setSearchParams({ dashboard: undefined, new: undefined }, { replace: true });
      });
    };
    if (mainLink && agent()?.durable === true) {
      // Let the shell resolve before opening the dashboard replaces the URL.
      void getDurableMode().then(({ enabled }) =>
        enabled ? fetchAgentDashboards(agentId, undefined, AbortSignal.timeout(3000)) : [],
      ).then(
        (rows) => open(Array.isArray(rows) ? rows.find((row) => row.id === id)?.title ?? "Dashboard" : "Dashboard"),
        () => open("Dashboard"),
      );
    } else untrack(() => open("Dashboard"));
  });
  const activeDashboardTitle = () => {
    const frame = appViews.frame();
    if (frame) return frame.title === "Dashboard" ? "this dashboard" : frame.title;
    const view = appViews.panel()?.latest.result?.view;
    if (view?.resourceUri === "ui://yoplai/dashboard") return view.title ?? "this dashboard";
  };
  function jumpToMemoryRef(id: string) {
    if (threads.draftActive()) threads.select();
    const query = new URLSearchParams(location.search);
    query.delete("thread");
    const target = location.pathname + (query.size ? `?${query}` : "") + `#m=${encodeURIComponent(id)}`;
    navigate(target, { scroll: false, state: { ...location.state, feedSearch: Date.now() } });
  }


  let draftMessageUsed = false;
  createEffect(() => {
    const message = location.state?.draftMessage;
    if (!message || draftMessageUsed || loading() || !agent()) return;
    draftMessageUsed = true;
    navigate(`${location.pathname}${location.search}`, { replace: true, state: { mainAgentHome: location.state?.mainAgentHome } });
    if (simpleMessages().length || fullMessages().length) return;
    prefillSuggestion(message);
  });

  const agentClosing = () => modeEnabled() && agentExitPhase(params.agentId)?.closing === true;
  const agentName = () => agent()?.name ?? "the agent";
  const busyMode = () => agent()?.queueMode ?? (agent()?.durable ? "steer" : "queue");
  const hasDraft = () => !!input().trim() || annotations.notes().length > 0;
  const blockedBusyFiles = () => isStreaming() && pendingFiles().length > 0;
  const busyHint = () => {
    if (blockedBusyFiles()) return "Wait for the current response before attaching files.";
    switch (busyMode()) {
      case "steer": return `${agentName()} reads this before its next step`;
      case "queue": return `Sends when ${agentName()} is done`;
      case "interrupt": return `Stops ${agentName()} and sends this`;
    }
  };
  const agentWorking = () => modeEnabled() ? !!agentActivity(params.agentId)?.running : isStreaming();
  const agentSubtitle = () => agent()?.role?.trim() || agent()?.description;
  const toggleSettings = () => settingsOpen() ? requestSettingsClose() : setSettingsOpen(true);
  const log = () => feedChat()?.subagents.log();
  createEffect(on(panels.active, (active) => {
    if (active) feedChat()?.subagents.openLog(undefined);
  }));
  const homePanel = () => !isPhone() && panels.active()?.homeTab ? panels.active() : undefined;
  const viewsCovered = () => !!(log() || (panels.active() && !homePanel()));
  function openCapturedArtifact(item: AgentArtifact) {
    const open = () => {
      appViews.openCaptured(item);
      setArtifactsHomeSelected(false);
      queueMicrotask(() => chatViewRef?.querySelector<HTMLElement>('.chat-artifact-layer [role="tab"][aria-selected="true"]')?.focus());
    };
    if (isPhone()) panels.close(open);
    else open();
  }
  function showArtifactInChat(item: AgentArtifact) {
    panels.close(() => {
      if (threads.draftActive()) threads.select();
      navigate(artifactChatHref({ ...item, agentId: params.agentId }), {
        scroll: false, state: { ...location.state, feedSearch: Date.now() },
      });
    });
  }
  const showArtifact = (action: () => void) => panels.close(() => {
    feedChat()?.subagents.openLog(undefined);
    action();
  });
  const userAppViews = {
    ...appViews,
    activeKey: () => viewsCovered() || (homePanel() && artifactsHomeSelected()) ? undefined : appViews.activeKey(),
    beforeUserOpen: showArtifact,
  };
  const backLabel = () => projectId() ? "Back to project" : "Go back";
  let toolbarRef!: HTMLDivElement;
  const toolbar = () => (
    <div class="chat-toolbar" ref={toolbarRef}>
      <Tooltip label={backLabel()} placement="bottom">
        <A href={projectId() ? `/p/${projectId()}` : "/agents"} class="chat-toolbar-button" aria-label={backLabel()}>
          <Icon name="arrow-left" />
        </A>
      </Tooltip>
      <div class="agent-info">
        <div class="agent-avatar-wrap">
          <div class="agent-avatar">
            <AgentAvatarFill avatar={agent()?.avatar} agentId={params.agentId} class="avatar-img" emojiClass="avatar-emoji"
              label={agent()?.avatar ? agent()?.name : undefined} state={agentWorking() ? "working" : "idle"} />
          </div>
          <Show when={agentWorking() || agentClosing()}>
            <span class="agent-energy" classList={{ closing: agentClosing() }} aria-hidden="true">
              <canvas ref={(canvas) => onCleanup(registerNova(canvas, toolbarRef))} />
            </span>
          </Show>
          <span class="agent-working-sr" role="status">
            {agentWorking() ? `${agent()?.name ?? "Agent"} is working` : ""}
          </span>
        </div>
        <div class="agent-info-text">
          <div class="agent-identity" role="group"
            aria-label={agent()?.gateway ? `${agent()?.name} @${agent()?.gateway}` : agent()?.name}>
            <span class="agent-name" title={agentSubtitle() || undefined}>{agent()?.name ?? "Loading..."}</span>
            <RemoteAgentMark gateway={agent()?.gateway} />
          </div>
          <Show when={!agent()?.gateway && agentSubtitle()}>
            {(subtitle) => <span class="agent-description-inline">{subtitle()}</span>}
          </Show>
        </div>
      </div>
      <Show when={!isPhone()}>
        <div class="chat-toolbar-tools">
          <PanelButtons host={panels} leading />
          <Tooltip label="Settings" placement="bottom">
            <button type="button" class="chat-toolbar-button" aria-label="Agent settings"
              aria-expanded={settingsOpen()} ref={settingsButton} onClick={toggleSettings}>
              <Icon name="sliders-horizontal" />
            </button>
          </Tooltip>
          <PanelButtons host={panels} />
        </div>
      </Show>
      <ChatSettingsMenu
        agentId={params.agentId}
        settingsAgentId={params.agentId}
        showSchedules={extensionsRequester().isExtensionEnabled("scheduler") && !panels.panels().some((panel) => panel.id === "jobs")}
        sessionId={session.appSessionId()}
        projectId={projectId()}
        projectName={project()?.name}
        beforePick={afterSettings}
        onPick={startFreshChat}
        onNewChat={shell() ? undefined : () => afterSettings(() => startFreshChat(params.agentId))}
        triggerRef={(element) => { moreButton = element; }}
        phoneTools={isPhone() ? (close) => <>
          <Show when={extensionsGateway()}>
            <button type="button" role="menuitemcheckbox" aria-checked={panels.isOpen("device")}
              onClick={() => { close(); panels.open("device", moreButton); }}>
              <Icon name="laptop" aria-hidden="true" />{DEVICE_ACCESS_LABEL}
            </button>
          </Show>
          <Show when={shell()}>
            <button type="button" role="menuitemcheckbox" aria-checked={panels.isOpen("memory")} onClick={() => { close(); panels.toggle("memory", moreButton); }}>
              {memoryRing()}Memory
            </button>
          </Show>
          <button type="button" role="menuitem" onClick={() => { close(); toggleSettings(); }}>
            <Icon name="sliders-horizontal" />Agent settings
          </button>
        </> : undefined}
      />
      <Show when={isPhone()}><PanelButtons host={panels} phone /></Show>
    </div>
  );

  const body = () => (
    <div
      ref={chatViewRef}
      class="chat-view"
      inert={settingsOpen()}
      onClick={handleCodeCopy}
      classList={{
        "hero-mode": heroPhase() !== "off",
        "hero-sent": heroPhase() === "exiting" || heroPhase() === "off",
      }}
    >
      <div class="chat-main" inert={isPhone() && (viewsCovered() || appViews.tabs().length > 0)}>
      <Show when={shell()}>
        <DurableThreadTabs agentId={params.agentId} threads={threads} />
      </Show>
      <Show when={firstChat.readError()}><p role="status">{configuredPlatformName()} could not check the first turn. {configuredPlatformName()} will try again.</p></Show>
      <ArchivedSessionBanner
        isArchived={isSessionArchived()}
        onRestore={async () => { await session.restoreArchived(); }}
      />

      <ScheduleAlertsBanner agentId={params.agentId} gateway={chatGateway()} />

      <div class="chat-body" role="region" aria-label="Chat transcript">
        <div class="hero-spacer hero-spacer-top" />
        <div class="hero hero-collapsible" classList={{ gone: heroGone() }} aria-hidden={linked() ? heroPhase() === "off" : undefined}>
          <div class="hero-avatar">
            <AgentAvatarFill avatar={agent()?.avatar} agentId={params.agentId} class="avatar-img" emojiClass="avatar-emoji"
              label={agent()?.avatar ? agent()?.name : undefined} state={agentWorking() ? "working" : "idle"} />
          </div>
          <h1 class="hero-one-liner">{heroOneLiner()}</h1>
        </div>

        <div
          class="messages"
          ref={messagesContainerRef}
          onScroll={handleScroll}
          onWheel={(event) => {
            handleUserScrollIntent();
            const current = feed();
            if (!current) return;
            if (event.deltaY < 0 && event.currentTarget.scrollTop <= SCROLL_THRESHOLD) void current.loadBefore();
            if (event.deltaY > 0 && checkIsAtBottom()) void current.loadAfter();
          }}
          onTouchMove={handleUserScrollIntent}
          onKeyDown={(e) => {
            if (
              e.key === "PageUp" ||
              e.key === "PageDown" ||
              e.key === "ArrowUp" ||
              e.key === "ArrowDown" ||
              e.key === "Home" ||
              e.key === "End"
            ) {
              handleUserScrollIntent();
            }
          }}
          classList={{
            "feed-messages": !!feed(),
          }}
        >
          <Show when={feedChat()} keyed fallback={
            <Show when={!threads.draftActive()}>
              <ChatTranscript agentId={params.agentId} gateway={chatGateway()} gatewayPending={agent.loading} session={session} viewMode={viewMode} appViews={userAppViews} onUserMessage={handleViewMessage} />
            </Show>
          }>
            {(chat) => <FeedTranscript agentId={params.agentId} agentName={agent()?.name} gateway={chatGateway()} gatewayPending={agent.loading} sessionId={threadId() ? selectedSessionId() : DURABLE_MAIN_SESSION_ID} mode={viewMode()}
              feed={chat.feed} details={chat.details} appViews={userAppViews} flashing={flashing()} onUserMessage={handleViewMessage}
              sending={isStreaming()} subagents={chat.subagents} flashingSubagent={flashingSubagent()} subagentModelName={subagentModelName}
              showUserActions={shell()} onStartThread={shell() && !threadId() && !impersonationStatus()?.active ? threads.start : undefined}
              reopenable={(id) => threads.items().some((thread) => thread.id === id && thread.closed)}
              onReopenThread={shell() && !threadId() && !impersonationStatus()?.active
                ? (id) => void threads.open(id, () => chat.feed.revokeReopen(id)) : undefined}
              threadActionBusy={threads.busy()} />}
          </Show>
          <Show when={agent()?.gateway}>
            <DeviceApprovalCards
              agentName={agent()?.name ?? "The agent"}
              items={session.deviceApprovals().filter(session.isDeviceApprovalShown)}
              connectionLost={session.deviceConnectionLost()}
              onAnswer={session.answerDeviceApproval}
              onChangeAccess={() => panels.open("device", document.activeElement instanceof HTMLElement ? document.activeElement : undefined)}
            />
          </Show>
        </div>

        <div class="composer-zone" ref={composerZoneRef}>
        <Show when={feed()?.detached()}>
          <Button class="ui-button feed-jump" onClick={jumpToLatest}>
            Jump to latest
            <Show when={feed()?.newCount()}>
              {(count) => <span> · {count()} new message{count() === 1 ? "" : "s"}</span>}
            </Show>
          </Button>
        </Show>
        <Show when={feedChat()?.subagents} keyed>{(chat) =>
          <SubagentRunningStrip chat={chat} onShow={(id) => void jumpToSubagentDispatch(id)} />
        }</Show>

      <Show when={annotations.notes().length > 0}>
        <ul class="annotation-notes" aria-label="Dashboard notes">
          <For each={annotations.notes()}>
            {(note, index) => (
              <li class="annotation-chip" title={`${note.page.title} › ${noteTarget(note)}: ${note.note}`}>
                <span class="annotation-chip-number">{index() + 1}</span>
                <Show when={annotationPageCount() > 1}>
                  <span class="annotation-chip-page">{note.page.title}</span>
                </Show>
                <span class="annotation-chip-target">{noteTarget(note)}</span>
                <span class="annotation-chip-note">{note.note}</span>
                <button
                  type="button"
                  class="annotation-chip-remove"
                  aria-label={`Remove note ${index() + 1}`}
                  onClick={() => annotations.remove(note.id)}
                >
                  <Icon name="x" aria-hidden="true" />
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={firstChat.failed() || missingModel()}>
        <div class="desktop-chat-repair">
          <Icon name="circle-exclamation-point" aria-hidden="true" />
          <p role="alert">{firstChat.failed()
            ? `${configuredPlatformName()} could not complete the first turn.`
            : `${agent()?.model?.model} isn't set up on this computer, so ${agentName()} can't reply.`}</p>
          <div class="desktop-chat-repair-actions">
            <Show when={firstChat.failed()}><Button onClick={() => void firstChat.retry()}>Try again</Button></Show>
            <Button variant="primary" onClick={() => navigate(repairModel())}>Fix model access</Button>
          </div>
        </div>
      </Show>

      <ComposerAttachmentNotices drop={drop.isFileDragActive()} error={composer().files.uploadError() || durableSendError()} />
      <div class="input-area">
        <input
          ref={fileInputRef}
          class="file-input"
          type="file"
          accept={FILE_INPUT_ACCEPT}
          multiple
          onChange={(e) => {
            if (isStreaming() || impersonationStatus()?.active) return;
            const files = e.currentTarget.files;
            if (!files || files.length === 0) return;
            addPendingFiles(files);
            e.currentTarget.value = "";
          }}
        />
        <ComposerSurface
          files={composer().files}
          attachDisabled={loading() || uploadingFiles() || isStreaming() || impersonationStatus()?.active}
          onAttach={() => fileInputRef?.click()}
          actions={<>
          <Show when={!shell() && contextUsage()}>
            {(usage) => <ContextUsageRing inputTokens={usage().inputTokens} maxTokens={usage().maxTokens} />}
          </Show>
          <Show when={isStreaming() && hasDraft()}>
            <span class="composer-busy-hint">{busyHint()}</span>
          </Show>
          <Show when={isStreaming()}>
            <Button
              class={`pill-btn stop-btn${stopping() ? " stopping" : ""}${hasDraft() ? " stop-icon" : ""}`}
              disabled={stopping()}
              onClick={() => void handleStop()}
              aria-label="Stop agent"
              aria-busy={stopping()}
            >
              <span class="stop-square" aria-hidden="true" />
              <Show when={!hasDraft()}><span class="stop-btn-label">{stopping() ? "Stopping…" : "Stop"}</span></Show>
            </Button>
          </Show>
          <Show when={!isStreaming() || hasDraft()}>
            <ComposerSend
              label="Send message"
              onClick={handleSend}
              disabled={
                impersonationStatus()?.active ||
                (!hasDraft() && pendingFiles().length === 0) ||
                blockedBusyFiles() ||
                loading() ||
                uploadingFiles() ||
                (threads.draftActive() && (draftSending() || threads.busy())) ||
                compactStatusForCurrentSession()?.state === "running"
              }
            />
          </Show>
          </>}
        >
          <textarea
            ref={textareaRef}
            class="input"
            placeholder={
              impersonationStatus()?.active
                ? "Read-only — exit impersonation to send."
                : shell() && activeDashboardTitle()
                  ? `Message about ${activeDashboardTitle()}…`
                  : isStreaming() && busyMode() === "steer"
                    ? `Add to what ${agentName()} is doing…`
                    : `Message ${agentName()}…`
            }
            value={input()}
            disabled={impersonationStatus()?.active}
            readOnly={uploadingFiles()}
            onInput={(e) => {
              setInput(e.currentTarget.value);
              resizeTextarea();
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            rows={1}
          />
        </ComposerSurface>
        <Show when={impersonationStatus()?.active}>
          <div class="readonly-impersonation-hint">
            Read-only — exit impersonation to send.
          </div>
        </Show>
        </div>

        <div
          class="suggestion-slot hero-collapsible"
          classList={{ gone: heroGone() }}
        >
          <Show when={(suggestions() ?? []).length > 0}>
            <SuggestionCards
              suggestions={suggestions() ?? []}
              onSelect={prefillSuggestion}
            />
          </Show>
          <Show when={suggestions.state === "ready" && (suggestions() ?? []).length === 0}>
            <div class="hero-no-suggestions">
              No prompt suggestions configured for this agent.
            </div>
          </Show>
        </div>
        </div>

        <div class="hero-spacer hero-spacer-bottom" />
      </div>

      <Show when={contextWarning()}>
        {(warning) => <div class="context-warning">{warning()}</div>}
      </Show>
      </div>
      <Show when={panels.active() || viewsCovered() || appViews.tabs().length > 0}>
        <ChatSidePanel durableShell={shell()} phoneStage={isPhone()} label={log() ? "Subagent log" : undefined}>
          <div class="chat-artifact-layer" hidden={viewsCovered()}>
            <ChatPanelTabs appViews={appViews} agentId={params.agentId} gateway={chatGateway()} gatewayPending={agent.loading}
              sessionId={session.appSessionId()} onUserMessage={handleViewMessage}
              agentName={agentName()} onShowInChat={showArtifactInChat} home={homePanel()}
              homeSelected={artifactsHomeSelected()} onSelectHome={setArtifactsHomeSelected} onCloseHome={panels.closeFromSurface} />
          </div>
          <Show when={log()} keyed fallback={<Show when={!homePanel()}><PanelSurface host={panels} phone={isPhone()} /></Show>}>
            {(run) => <ChatSubagentLog chat={feedChat()!.subagents} run={run} />}
          </Show>
        </ChatSidePanel>
      </Show>

    </div>
  );

  return (
    <DashboardAnnotationsContext.Provider value={annotations}>
      <PageToolbar>
        {/* The shell can show the toolbar while Suspense hides the chat body. */}
        <style>{chatViewStyles}</style>
        {toolbar()}
      </PageToolbar>
      <div class="agent-settings-host">
        {body()}
        <Show when={settingsOpen() && !agent.error && agent.latest}>
          {(current) => <AgentSettingsSidebar agent={current()} onClose={requestSettingsClose} onDirty={setSettingsDirty}
            onSaving={setSettingsSaving}
            onAgentChanged={refreshAgentSettingsIdentity} onSaved={() => { closeSettings(); focusSettingsTrigger(); }} />}
        </Show>
      </div>
      <discardSettings.Dialog />
      <panels.Dialog />
    </DashboardAnnotationsContext.Provider>
  );
}
