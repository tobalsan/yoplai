import { Icon } from "./ui/Icon";
import {
  Accessor,
  For,
  Show,
  createEffect,
  createResource,
  createSignal,
  createUniqueId,
  onCleanup,
  onMount,
  on,
} from "solid-js";
import { Portal } from "solid-js/web";
import { A, useLocation, useNavigate } from "@solidjs/router";
import { useDurableMode } from "../api/durable-mode";
import { DurableAgentList, type SidebarMenuProps } from "./DurableAgentList";
import { capabilities } from "../lib/capabilities";
import { openConnectPrompt } from "./connect-prompt-state";
import { EMPTY_TOP_EXTENSIONS, fetchTopExtensions } from "../api/top-extensions";
import { chatRouteSession, mainChatReadingAgentId, stripBase } from "../lib/path";
import {
  deleteAgentSession,
  fetchAgentSessions,
  renameAgentSession,
  pinAgentSession,
  archiveAgentSession,
  UnauthenticatedError,
} from "../api";
import { fetchChatProjects, moveChatToProject, deleteChatProject, renameChatProject, type ChatProject } from "../api/chat-projects";
import { CreateProjectModal } from "./project/CreateProjectModal";
import { Modal } from "./ui/Modal";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { TextField } from "./ui/Field";
import { Button } from "./ui/Button";
import type { SessionSummary } from "../api/types";
import { showToast } from "../lib/toast";
import { captureChatReads, isChatUnread, observeChatSessions } from "../lib/chat-notifications";
import { AgentAvatarFill } from "./AgentAvatarFill";

type AgentSidebarProps = {
  collapsed: Accessor<boolean>;
  pendingLocation?: Accessor<Pick<Location, "pathname" | "search"> | undefined>;
  onSelect?: () => void;
};

function readCollapsedProjects(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem("mage:collapsed-chat-projects") ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}

export function positionSidebarMenu(
  trigger: { top: number; bottom: number; right: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const below = trigger.bottom + 4;
  const above = trigger.top - size.height - 4;
  const top = below + size.height > viewport.height - 8 && above >= 8 ? above : below;
  return {
    left: Math.max(8, Math.min(trigger.right - size.width, viewport.width - size.width - 8)),
    top: Math.max(8, Math.min(top, viewport.height - size.height - 8)),
  };
}

function relativeTime(timestamp: number, now: number): string {
  const diff = Math.max(0, now - timestamp);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function groupLabel(timestamp: number, currentTime: number): string {
  const date = new Date(timestamp);
  const now = new Date(currentTime);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86400000;
  if (timestamp >= startToday) return "Today";
  if (timestamp >= startYesterday) return "Yesterday";
  if (timestamp >= startToday - 6 * 86400000) return "Earlier this week";
  if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth()) {
    return "Earlier this month";
  }
  return date.toLocaleString(undefined, { month: "long", year: "numeric" });
}

export function AgentSidebar(props: AgentSidebarProps) {
  const shell = useDurableMode();
  const location = useLocation();
  const navigate = useNavigate();
  const selectedLocation = () => props.pendingLocation?.() ?? location;
  const selectedPath = () => stripBase(selectedLocation().pathname);
  // "Connect tools" only makes sense once a superadmin starred something;
  // re-read on each agent chat so new stars show without a reload.
  const [topExtensions] = createResource(
    () => (capabilities.multiUser && capabilities.user ? chatRouteSession(location.pathname, location.search).agentId : null),
    () => fetchTopExtensions().catch(() => EMPTY_TOP_EXTENSIONS),
    { initialValue: EMPTY_TOP_EXTENSIONS }
  );
  // These optional footer actions must never suspend the authenticated frame.
  const hasTopExtensions = () => {
    const top = topExtensions.latest;
    return top.extensions.length + top.mcp.length > 0;
  };
  const [sessions, setSessions] = createSignal<SessionSummary[]>([], {
    equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next),
  });
  const [projects, setProjects] = createSignal<ChatProject[]>([], { equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next) });
  const [collapsedProjects, setCollapsedProjects] = createSignal<string[]>(readCollapsedProjects());
  const [movingSession, setMovingSession] = createSignal<SessionSummary | null>(null);
  const [sessionError, setSessionError] = createSignal("");
  const [showCreateProject, setShowCreateProject] = createSignal(false);
  const [renamingProject, setRenamingProject] = createSignal<ChatProject | null>(null);
  const [deletingProject, setDeletingProject] = createSignal<ChatProject | null>(null);
  const [renamingSession, setRenamingSession] = createSignal<SessionSummary | null>(null);
  const [deletingSession, setDeletingSession] = createSignal<SessionSummary | null>(null);
  const [projectNameInput, setProjectNameInput] = createSignal("");
  const [sessionTitleInput, setSessionTitleInput] = createSignal("");
  const [renaming, setRenaming] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);
  const [renameChatError, setRenameChatError] = createSignal("");
  const [renameProjectError, setRenameProjectError] = createSignal("");
  const [deleteProjectError, setDeleteProjectError] = createSignal("");
  const [moveChatError, setMoveChatError] = createSignal("");
  const [finishedAnnouncement, setFinishedAnnouncement] = createSignal<{ text: string }>();
  createEffect(() => { if (!shell()) setFinishedAnnouncement(undefined); });
  const [currentTime, setCurrentTime] = createSignal(Date.now());
  const [listScrolling, setListScrolling] = createSignal(false);
  const [tooltip, setTooltip] = createSignal<{ session: SessionSummary; row: HTMLElement } | null>(null);
  const [openMenu, setOpenMenu] = createSignal<HTMLDetailsElement | null>(null);
  let menuPanel: HTMLDivElement | undefined;
  let menuAnchor: HTMLElement | undefined;
  const closeMenu = () => {
    openMenu()?.removeAttribute("open");
    setOpenMenu(null);
    menuPanel = undefined;
    menuAnchor = undefined;
  };
  createEffect(on(props.collapsed, (collapsed) => {
    if (collapsed) {
      closeMenu();
      hideTooltip();
    }
  }));
  const SidebarMenu = (menuProps: SidebarMenuProps) => {
    let owner!: HTMLDetailsElement;
    const showMenu = () => {
      if (openMenu() === owner) return;
      closeMenu();
      hideTooltip();
      owner.open = true;
      menuAnchor = menuProps.anchor?.() ?? owner.querySelector("summary") ?? undefined;
      setOpenMenu(owner);
    };
    menuProps.openWith?.(showMenu);
    onCleanup(() => { if (openMenu() === owner) closeMenu(); });
    return (
      <details class="session-actions" ref={owner} onToggle={(event) => {
        if (event.currentTarget.open) {
          showMenu();
        } else if (openMenu() === owner) closeMenu();
      }}>
        <summary aria-label={menuProps.label} hidden={!!menuProps.openWith} tabIndex={menuProps.openWith ? -1 : undefined}>
          {menuProps.trigger ?? <Icon name="ellipsis" size={16} aria-hidden="true" />}
        </summary>
        <Show when={openMenu() === owner}>
          <Portal>
            <div class="session-menu" role="group" aria-label={`${menuProps.label} actions`} onClick={closeMenu} ref={(element) => {
              menuPanel = element;
              queueMicrotask(() => {
                if (!element.isConnected || !menuAnchor) return;
                const trigger = menuAnchor.getBoundingClientRect();
                const position = positionSidebarMenu(trigger, element.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight });
                element.style.left = `${position.left}px`;
                element.style.top = `${position.top}px`;
                element.querySelector<HTMLElement>("a, button:not(:disabled)")?.focus({ preventScroll: true });
              });
            }}>
              {menuProps.children}
            </div>
          </Portal>
        </Show>
      </details>
    );
  };
  let tooltipTimer: ReturnType<typeof setTimeout> | undefined;
  const hideTooltip = () => {
    clearTimeout(tooltipTimer);
    setTooltip(null);
  };
  const showTooltip = (session: SessionSummary, row: HTMLElement) => {
    if (!props.collapsed()) setTooltip({ session, row });
  };
  const queueTooltip = (session: SessionSummary, row: HTMLElement) => {
    hideTooltip();
    tooltipTimer = setTimeout(() => showTooltip(session, row), 450);
  };
  const sessionLabel = (session: SessionSummary) => session.title || session.firstUserMessage || session.sessionId;
  const sessionDetails = (session: SessionSummary) => (
    <>
      <strong>{sessionLabel(session)}</strong>
      <span>{relativeTime(session.lastActivity, currentTime())} · {session.agentId}</span>
      <Show when={session.isMain}><b>MAIN</b></Show>
      <Show when={session.pinned != null}><span>Pinned</span></Show>
    </>
  );
  let scrollIdleTimer: ReturnType<typeof setTimeout> | undefined;
  const onListScroll = () => {
    setListScrolling(true);
    clearTimeout(scrollIdleTimer);
    scrollIdleTimer = setTimeout(() => setListScrolling(false), 700);
  };

  let pollStopped = false;

  const refreshSessions = async () => {
    if (shell() || pollStopped || document.visibilityState !== "visible") return;
    const userId = capabilities.user?.id;
    const readsAtStart = captureChatReads();
    try {
      const res = await fetchAgentSessions({ strict: true });
      if (userId !== capabilities.user?.id || pollStopped) return;
      observeChatSessions(res.items, readsAtStart);
      setSessions(res.items);
    } catch (err) {
      if (err instanceof UnauthenticatedError) {
        pollStopped = true;
        navigate("/login");
      }
    }
  };

  const refreshProjects = async () => {
    if (shell() || pollStopped || document.visibilityState !== "visible") return;
    try { setProjects((await fetchChatProjects()).items); }
    catch { setSessionError("Unable to load projects. Try again."); }
  };
  const refresh = () => { void refreshSessions(); void refreshProjects(); };
  createEffect(refresh);
  window.addEventListener("chat-projects-changed", refresh);
  onCleanup(() => window.removeEventListener("chat-projects-changed", refresh));
  const poll = window.setInterval(refresh, 3000);
  const clock = window.setInterval(() => setCurrentTime(Date.now()), 60000);
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
  onCleanup(() => {
    clearTimeout(tooltipTimer);
    clearTimeout(scrollIdleTimer);
    window.clearInterval(poll);
    window.clearInterval(clock);
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refresh);
  });

  // The popup is portalled, so outside clicks must check both it and its trigger.
  onMount(() => {
    const handleClickOutside = (event: MouseEvent) => {
      hideTooltip();
      const target = event.target as Node;
      if (!openMenu()?.contains(target) && !menuPanel?.contains(target)) closeMenu();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        hideTooltip();
        const trigger = menuAnchor;
        closeMenu();
        trigger?.focus();
      }
    };
    // Only a scroll that moves the trigger detaches the menu. The chat feed scrolls on its own
    // while an agent streams; that must not close a menu opened in the sidebar.
    const handleScroll = (event: Event) => {
      const target = event.target;
      const movesAnchor = target === document || (target instanceof Node && !!menuAnchor && target.contains(menuAnchor));
      if (target === document || (target instanceof Node && !!tooltip()?.row && target.contains(tooltip()!.row))) hideTooltip();
      if (movesAnchor) closeMenu();
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", closeMenu);
    onCleanup(() => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", closeMenu);
    });
  });

  const sessionsInSection = (pinned: boolean) =>
    sessions().filter((item) => !projects().some((project) => project.id === item.projectId) && (item.pinned != null) === pinned);
  const groupLabels = (pinned: boolean) =>
    [...new Set(sessionsInSection(pinned).map((session) => groupLabel(session.lastActivity, currentTime())))];
  const sessionsInGroup = (pinned: boolean, label: string) =>
    sessionsInSection(pinned).filter((session) => groupLabel(session.lastActivity, currentTime()) === label);

  const currentChat = () => chatRouteSession(location.pathname, location.search);
  const readingId = () => mainChatReadingAgentId(location.pathname, location.search);
  const selectSession = (session: SessionSummary) => {
    navigate(`/chat/${encodeURIComponent(session.agentId)}?session=${encodeURIComponent(session.sessionId)}`);
    props.onSelect?.();
  };

  const selectedChat = () => chatRouteSession(selectedLocation().pathname, selectedLocation().search);
  const renderSession = (session: SessionSummary) => {
    const selected = () =>
      selectedChat().agentId === session.agentId &&
      selectedChat().sessionId === session.sessionId;
    const descriptionId = createUniqueId();
    return (
      <div
        class="session-row-wrap"
        onMouseEnter={(event) => queueTooltip(session, event.currentTarget)}
        onMouseMove={(event) => queueTooltip(session, event.currentTarget)}
        onMouseLeave={hideTooltip}
      >
        <button
          type="button"
          class="session-row"
          classList={{ active: selected() }}
          aria-describedby={descriptionId}
          onFocus={(event) => showTooltip(session, event.currentTarget)}
          onBlur={hideTooltip}
          onClick={() => { hideTooltip(); selectSession(session); }}
        >
          <span class="session-avatar">
            <AgentAvatarFill avatar={session.avatar} agentId={session.agentId} />
          </span>
          <Show when={isChatUnread(session)}>
            <span class="session-unread-dot" role="img" aria-label="Unread messages" />
          </Show>
          <span class="session-main">
            <span class="session-title">
              <span class="session-title-text">{sessionLabel(session)}</span>
            </span>
          </span>
        </button>
        <span id={descriptionId} class="session-description">{sessionDetails(session)}</span>
        {/* A read-only Durable chat has no session file to pin, rename, move, archive or delete. */}
        <Show when={!session.readOnly}>
        <SidebarMenu label="Session menu">
          <button
            type="button"
            class="session-action"
            onClick={async () => {
              closeMenu();
              setSessionError("");
              try {
                await pinAgentSession(session.agentId, session.sessionId, session.pinned == null);
                await refreshSessions();
                window.dispatchEvent(new Event("chat-projects-changed"));
              } catch {
                setSessionError("Failed to update session pin. Try again.");
              }
            }}
          >
            <Icon name="pin" aria-hidden="true" />
            {session.pinned == null ? "Pin" : "Unpin"}
          </button>
          <button type="button" class="session-action" onClick={() => {
            closeMenu();
            setMoveChatError("");
            setMovingSession(session);
          }}>
            <Icon name="folder" aria-hidden="true" />
            Move to project…
          </button>
          <Show when={session.projectId}>
            <button type="button" class="session-action" onClick={async () => {
              closeMenu();
              try { await moveChatToProject(session.agentId, session.sessionId, null); await refreshSessions(); window.dispatchEvent(new Event("chat-projects-changed")); setSessionError(""); }
              catch { setSessionError("Unable to remove chat from project. Try again."); }
            }}>
              <Icon name="folder-minus" aria-hidden="true" />
              Remove from project
            </button>
          </Show>
          <button
            type="button"
            class="session-action"
            aria-label="Rename session"
            onClick={() => {
              closeMenu();
              setRenameChatError("");
              setSessionTitleInput(session.title ?? session.firstUserMessage ?? "");
              setRenamingSession(session);
            }}
          >
            <Icon name="pen" aria-hidden="true" />
            Rename
          </button>
          <Show when={!session.isMain}>
            <button
              type="button"
              class="session-action"
              aria-label="Archive session"
              onClick={async () => {
                closeMenu();
                setSessionError("");
                try {
                  await archiveAgentSession(session.agentId, session.sessionId, true);
                  setSessions((prev) => prev.filter((s) => s.sessionId !== session.sessionId));
                  if (chatRouteSession(location.pathname, location.search).sessionId === session.sessionId) {
                    navigate(`/chat/${session.agentId}`);
                  }
                  showToast("Chat archived", "success");
                  window.dispatchEvent(new Event("chat-projects-changed"));
                } catch (err) {
                  setSessionError(err instanceof Error ? err.message : "Failed to archive session. Try again.");
                }
              }}
            >
              <Icon name="archive" aria-hidden="true" />
              Archive
            </button>
          </Show>
          <hr class="session-menu-separator" />
          <button
            type="button"
            class="session-action danger"
            aria-label="Delete session"
            onClick={() => {
              closeMenu();
              setDeletingSession(session);
            }}
          >
            <Icon name="trash" aria-hidden="true" />
            Delete
          </button>
        </SidebarMenu>
        </Show>
      </div>
    );
  };
  return (
    <aside class="agent-sidebar" aria-label="Agent sidebar" onMouseLeave={hideTooltip}>
      <Show when={tooltip()}>{(details) => (
        <div class="session-tooltip" role="tooltip" ref={(element) => queueMicrotask(() => {
          if (!element.isConnected) return;
          const rect = details().row.getBoundingClientRect();
          element.style.left = `${Math.max(8, Math.min(rect.right + 8, window.innerWidth - element.offsetWidth - 8))}px`;
          element.style.top = `${Math.max(8, Math.min(rect.top, window.innerHeight - element.offsetHeight - 8))}px`;
        })}>
          {sessionDetails(details().session)}
        </div>
      )}</Show>
      <Show when={shell()}>
        <Portal>
          <div class="durable-agent-sr-only" role="status" aria-live="polite" aria-atomic="true">
            <Show when={finishedAnnouncement()} keyed>{({ text }) => <span>{text}</span>}</Show>
          </div>
        </Portal>
      </Show>
      <div class="agent-sidebar-shell">
        <div class="sidebar-content">
          <Show when={shell()} fallback={
          <section class="sidebar-sessions" aria-label="Sessions">
            <Show when={sessionError()}>
              <div role="alert">{sessionError()}</div>
            </Show>
            <div class="sessions-list" classList={{ scrolling: listScrolling() }} onScroll={onListScroll}>
              <section class="sessions-section" aria-label="Projects">
                <div class="sessions-header">
                  <span>Projects</span>
                  <button
                    type="button"
                    class="new-project-btn"
                    aria-label="New project"
                    onClick={() => setShowCreateProject(true)}
                  >
                    <Icon name="plus" aria-hidden="true" />
                  </button>
                </div>
                <For each={projects()}>{(project) => {
                  const isActive = () => selectedPath() === `/p/${project.id}`;
                  return (
                    <div class="chat-project">
                    <div class="session-row-wrap">
                      <button type="button" class="chat-project-header" classList={{ active: isActive() }} aria-label={project.name} aria-current={isActive() ? "page" : undefined} aria-expanded={!collapsedProjects().includes(project.id)} onClick={() => {
                          const next = collapsedProjects().includes(project.id) ? collapsedProjects().filter((id) => id !== project.id) : [...collapsedProjects(), project.id];
                          setCollapsedProjects(next);
                          localStorage.setItem("mage:collapsed-chat-projects", JSON.stringify(next));
                        }}>
                        <Icon name="folder" class="project-icon" aria-hidden="true" />
                        <Show when={collapsedProjects().includes(project.id) && sessions().some((session) => session.projectId === project.id && isChatUnread(session))}>
                          <span class="session-unread-dot" role="img" aria-label="Unread messages" />
                        </Show>
                        <span class="project-name">{project.name}</span>
                      </button>
                      <SidebarMenu label="Project menu">
                          <A href={`/p/${project.id}`} class="session-action" onClick={closeMenu}>Open</A>
                          <button
                            type="button"
                            class="session-action"
                            onClick={() => {
                              closeMenu();
                              setRenameProjectError("");
                              setProjectNameInput(project.name);
                              setRenamingProject(project);
                            }}
                          >
                            Rename…
                          </button>
                          <button
                            type="button"
                            class="session-action danger"
                            onClick={() => {
                              closeMenu();
                              setDeleteProjectError("");
                              setDeletingProject(project);
                            }}
                          >
                            Delete…
                          </button>
                      </SidebarMenu>
                    </div>
                      <Show when={!collapsedProjects().includes(project.id)}>
                        <div class="chat-project-sessions">
                          <For each={sessions().filter((session) => session.projectId === project.id).sort((a, b) => Number(b.pinned != null) - Number(a.pinned != null) || b.lastActivity - a.lastActivity)}>{renderSession}</For>
                        </div>
                      </Show>
                    </div>
                  );
                }}</For>
              </section>
              <For each={sessionsInSection(true).length > 0 ? [true, false] : [false]}>
                {(pinned) => (
                  <section class="sessions-section" aria-label={pinned ? "Pinned" : "Recent"}>
                    <div class="sessions-header">{pinned ? "Pinned" : "Recent"}</div>
                    <For each={groupLabels(pinned)}>
                      {(group) => (
                        <div class="sessions-group">
                          <div class="sessions-group-label">{group}</div>
                          <For each={sessionsInGroup(pinned, group)}>
                            {renderSession}
                          </For>
                        </div>
                      )}
                    </For>
                  </section>
                )}
              </For>
            </div>
          </section>
          }>
            <DurableAgentList selectedId={selectedChat().agentId} selectedPath={selectedPath()} visible={!props.collapsed()}
              readingId={readingId()}
              now={currentTime()} relativeTime={relativeTime} Menu={SidebarMenu} dismissMenu={closeMenu}
              onSelect={props.onSelect} announceFinish={(text) => setFinishedAnnouncement({ text })} />
          </Show>
        </div>
        <Show when={showCreateProject()}>
          <CreateProjectModal
            onClose={() => setShowCreateProject(false)}
            onSuccess={() => void refreshProjects()}
          />
        </Show>
        <Show when={renamingProject()}>{(proj) => (
          <Modal
            title="Rename project"
            onClose={() => setRenamingProject(null)}
            size="sm"
            dismissible={!renaming()}
            error={renameProjectError()}
            footer={
              <>
                <Button variant="secondary" onClick={() => setRenamingProject(null)} disabled={renaming()}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  onClick={async () => {
                    const trimmed = projectNameInput().trim();
                    if (!trimmed) return;
                    setRenaming(true);
                    setRenameProjectError("");
                    try {
                      await renameChatProject(proj().id, trimmed);
                      await refreshProjects();
                      window.dispatchEvent(new Event("chat-projects-changed"));
                      setRenamingProject(null);
                    } catch {
                      setRenameProjectError("Unable to rename project. Try again.");
                    } finally {
                      setRenaming(false);
                    }
                  }}
                  disabled={!projectNameInput().trim() || renaming()}
                  loading={renaming()}
                >
                  Rename
                </Button>
              </>
            }
          >
            <TextField
              label="Name"
              value={projectNameInput()}
              onInput={(e) => setProjectNameInput(e.currentTarget.value)}
              disabled={renaming()}
              autofocus
              onKeyDown={(e) => {
                if (e.key === "Enter" && projectNameInput().trim()) {
                  e.preventDefault();
                  document.querySelector<HTMLButtonElement>(".ui-modal__footer .ui-button--primary")?.click();
                }
              }}
            />
          </Modal>
        )}</Show>
        <Show when={deletingProject()}>{(proj) => (
          <ConfirmDialog
            title={`Delete "${proj().name}"?`}
            description="Its chats are kept and go back to Recent."
            confirmLabel="Delete project"
            danger
            dismissible={!deleting()}
            onConfirm={async () => {
              setDeleting(true);
              setDeleteProjectError("");
              try {
                await deleteChatProject(proj().id);
                await refreshProjects();
                window.dispatchEvent(new Event("chat-projects-changed"));
                if (location.pathname === `/p/${proj().id}`) {
                  navigate("/agents");
                }
                setDeletingProject(null);
              } catch {
                setDeleteProjectError("Unable to delete project. Try again.");
              } finally {
                setDeleting(false);
              }
            }}
            onCancel={() => setDeletingProject(null)}
            error={deleteProjectError()}
          />
        )}</Show>
        <Show when={renamingSession()}>{(sess) => (
          <Modal
            title="Rename chat"
            onClose={() => setRenamingSession(null)}
            size="sm"
            dismissible={!renaming()}
            error={renameChatError()}
            footer={
              <>
                <Button variant="secondary" onClick={() => setRenamingSession(null)} disabled={renaming()}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  onClick={async () => {
                    setRenaming(true);
                    setRenameChatError("");
                    try {
                      await renameAgentSession(sess().agentId, sess().sessionId, sessionTitleInput());
                      await refreshSessions();
                      window.dispatchEvent(new Event("chat-projects-changed"));
                      setRenamingSession(null);
                    } catch {
                      setRenameChatError("Unable to rename chat. Try again.");
                    } finally {
                      setRenaming(false);
                    }
                  }}
                  disabled={renaming()}
                  loading={renaming()}
                >
                  Rename
                </Button>
              </>
            }
          >
            <TextField
              label="Title"
              value={sessionTitleInput()}
              onInput={(e) => setSessionTitleInput(e.currentTarget.value)}
              disabled={renaming()}
              autofocus
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  document.querySelector<HTMLButtonElement>(".ui-modal__footer .ui-button--primary")?.click();
                }
              }}
            />
          </Modal>
        )}</Show>
        <Show when={deletingSession()}>{(sess) => (
          <ConfirmDialog
            title="Delete this chat?"
            description="This can't be undone."
            confirmLabel="Delete chat"
            danger
            onConfirm={async () => {
              const selected = currentChat().agentId === sess().agentId && currentChat().sessionId === sess().sessionId;
              await deleteAgentSession(sess().agentId, sess().sessionId);
              setSessions((items) =>
                items.filter((item) => item.sessionId !== sess().sessionId || item.agentId !== sess().agentId)
              );
              window.dispatchEvent(new Event("chat-projects-changed"));
              if (selected) navigate(`/chat/${encodeURIComponent(sess().agentId)}`);
              setDeletingSession(null);
            }}
            onCancel={() => setDeletingSession(null)}
          />
        )}</Show>
        <Show when={movingSession()}>{(session) => (
          <Modal
            title="Move to project"
            onClose={() => setMovingSession(null)}
            size="sm"
            error={moveChatError()}
            footer={
              <Button variant="secondary" onClick={() => setMovingSession(null)}>
                Cancel
              </Button>
            }
          >
            <div class="project-move-list">
              <Show when={projects().length === 0}>
                <p class="project-move-empty">No projects available.</p>
              </Show>
              <For each={projects()}>{(project) => (
                <button
                  type="button"
                  class="project-move-row"
                  onClick={async () => {
                    setMoveChatError("");
                    try {
                      await moveChatToProject(session().agentId, session().sessionId, project.id);
                      setMovingSession(null);
                      await refreshSessions();
                      window.dispatchEvent(new Event("chat-projects-changed"));
                    } catch {
                      setMoveChatError("Unable to move chat. Try again.");
                    }
                  }}
                >
                  <Icon name="folder" aria-hidden="true" />
                  <span>{project.name}</span>
                </button>
              )}</For>
              <Show when={session().projectId}>
                <button
                  type="button"
                  class="project-move-row project-move-row--remove"
                  onClick={async () => {
                    setMoveChatError("");
                    try {
                      await moveChatToProject(session().agentId, session().sessionId, null);
                      setMovingSession(null);
                      await refreshSessions();
                      window.dispatchEvent(new Event("chat-projects-changed"));
                    } catch {
                      setMoveChatError("Unable to remove chat from project. Try again.");
                    }
                  }}
                >
                  Remove from project
                </button>
              </Show>
            </div>
          </Modal>
        )}</Show>
        <Show when={capabilities.multiUser && capabilities.user && hasTopExtensions() && currentChat().agentId}>
          {(agentId) => (
            <div class="sidebar-footer">
              <div class="sidebar-connect-tools">
                <button
                  type="button"
                  class="sidebar-connect-tools-button"
                  onClick={() => openConnectPrompt(agentId())}
                >
                  Connect tools
                </button>
              </div>
            </div>
          )}
        </Show>
      </div>

      <style>{`
        .chat-project-header {
          display: flex;
          align-items: center;
          gap: 6px;
          width: 100%;
          min-width: 0;
          padding: 8px 6px;
          border: none;
          border-radius: 8px;
          background: transparent;
          color: var(--ink);
          font: inherit;
          font-size: 12px;
          text-align: left;
          cursor: pointer;
        }
        .chat-project-header:hover {
          background: var(--hover);
        }
        .chat-project-header.active {
          background: var(--selected);
        }
        .chat-project-header:focus-visible {
          outline: 2px solid var(--ink-muted);
          outline-offset: -2px;
        }
        .project-icon {
          flex-shrink: 0;
          font-size: 11px;
          color: var(--ink-faint);
        }
        .project-name {
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .project-move-list {
          display: flex;
          flex-direction: column;
          gap: 0;
        }
        .project-move-row {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 10px 12px;
          border: none;
          border-radius: 8px;
          background: transparent;
          color: var(--ink);
          font-size: 13px;
          font-family: inherit;
          text-align: left;
          cursor: pointer;
          transition: background 150ms;
        }
        .project-move-row:hover {
          background: var(--hover);
        }
        .project-move-row .lucide {
          color: var(--ink-faint);
          width: 12px; height: 12px;
        }
        .project-move-row--remove {
          margin-top: 8px;
          padding-top: 12px;
          border-top: 1px solid var(--line);
          color: var(--danger);
        }
        .project-move-empty {
          margin: 0 0 12px;
          padding: 12px;
          text-align: center;
          font-size: 13px;
          color: var(--ink-muted);
        }
        .agent-sidebar {
          width: var(--agent-sidebar-width, 280px);
          height: 100%;
        }

        .agent-sidebar-shell {
          position: relative;
          container-type: size;
          width: 100%;
          height: 100%;
          background: var(--canvas);
          border-right: 1px solid var(--line);
          display: flex;
          flex-direction: column;
          overflow: hidden;
        }

        .agent-sidebar-peek .agent-sidebar-shell { border-right-color: transparent; }

        .sidebar-content {
          flex: 1;
          min-height: 0;
          padding: 2px 10px 16px 6px;
          display: flex;
          flex-direction: column;
          gap: 16px;
        }

        .sidebar-content:has(.durable-pinned-shelf) {
          padding-top: 0;
        }

        .sidebar-sessions {
          flex: 1;
          min-height: 0;
          display: flex;
          flex-direction: column;
          gap: 8px;
          overflow: hidden;
        }

        .sessions-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 11px;
          font-weight: 700;
          color: var(--ink-faint);
          text-transform: uppercase;
          letter-spacing: 0.08em;
        }

        .sessions-header button,
        .session-action {
          border: none;
          background: transparent;
          color: var(--ink-muted);
          cursor: pointer;
        }

        .sessions-header .new-project-btn {
          display: grid;
          place-items: center;
          flex: 0 0 28px;
          width: 28px;
          height: 28px;
          padding: 0;
          border: 1px solid var(--line-control);
          border-radius: 6px;
          background: var(--surface);
          font-size: 12px;
          line-height: 1;
        }

        .new-project-btn:hover,
        .session-actions summary:hover,
        .session-action:hover {
          background: var(--hover);
          color: var(--ink);
        }

        .new-project-btn:focus-visible,
        .session-actions summary:focus-visible,
        .session-action:focus-visible {
          outline: 2px solid var(--ink-muted);
          outline-offset: -2px;
        }

        .sessions-list {
          flex: 1;
          min-height: 0;
          overflow: auto;
          /* Put the scrollbar gutter in the sidebar padding so right space matches left. */
          margin-right: -10px;
          padding-right: 10px;
          overflow-x: hidden;
          display: flex;
          flex-direction: column;
          gap: 10px;
          scrollbar-width: thin;
          scrollbar-color: transparent transparent;
          transition: scrollbar-color 300ms ease;
        }

        .sessions-list::-webkit-scrollbar {
          width: 6px;
        }

        .sessions-list::-webkit-scrollbar-thumb {
          background: transparent;
          border-radius: 999px;
        }

        .sessions-list.scrolling {
          scrollbar-color: var(--line-control) transparent;
        }

        .sessions-list.scrolling::-webkit-scrollbar-thumb {
          background: var(--line-control);
        }

        .sessions-group-label {
          margin: 6px 0 4px;
          font-size: 11px;
          color: var(--ink-faint);
        }

        .session-row-wrap {
          position: relative;
          min-width: 0;
        }

        .session-row {
          width: 100%;
          min-width: 0;
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 7px 6px;
          border: none;
          border-radius: 8px;
          background: transparent;
          color: var(--ink);
          text-align: left;
          cursor: pointer;
        }

        .session-row:hover {
          background: var(--hover);
        }
        .session-row.active {
          background: var(--selected);
        }

        .session-avatar {
          width: 22px;
          height: 22px;
          border-radius: 999px;
          display: inline-grid;
          place-items: center;
          background: var(--primary-bg);
          color: var(--primary);
          font-size: 11px;
          font-weight: 700;
          flex-shrink: 0;
          overflow: hidden;
        }

        .session-avatar img {
          width: 100%;
          height: 100%;
          object-fit: cover;
        }

        .session-main {
          min-width: 0;
          flex: 1;
        }

        .session-unread-dot {
          width: 6px;
          height: 6px;
          flex-shrink: 0;
          border-radius: 50%;
          background: var(--accent);
        }

        .session-title {
          display: block;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .session-title {
          font-size: 12px;
        }

        .session-description {
          position: absolute;
          width: 1px;
          height: 1px;
          padding: 0;
          margin: -1px;
          overflow: hidden;
          clip-path: inset(50%);
          white-space: nowrap;
        }

        .session-tooltip {
          position: fixed;
          z-index: 1000;
          width: 280px;
          max-width: calc(100vw - 16px);
          box-sizing: border-box;
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          padding: 10px 12px;
          border: 1px solid var(--line-control);
          border-radius: 8px;
          background: var(--surface);
          box-shadow: 0 4px 12px color-mix(in srgb, var(--scrim) 50%, transparent);
          color: var(--ink-muted);
          font-size: 11px;
          pointer-events: none;
        }

        .session-tooltip strong,
        .session-tooltip > span:first-of-type {
          width: 100%;
          overflow-wrap: anywhere;
        }

        .session-tooltip strong {
          color: var(--ink);
          font-size: 12px;
        }

        .session-tooltip b {
          color: var(--primary);
          font-size: 10px;
        }

        .session-actions {
          position: absolute;
          top: 0;
          right: 0;
          bottom: 0;
          display: flex;
          align-items: center;
          padding-left: 18px;
          padding-right: 4px;
          gap: 2px;
          opacity: 0;
          pointer-events: none;
          background: linear-gradient(to right, transparent, var(--row-bg, var(--hover)) 40%);
          border-radius: 0 var(--r-md) var(--r-md) 0;
        }

        /* Reserve room for the menu button only while it shows, so titles use the full row otherwise. */
        .session-row-wrap:where(:not(.durable-pinned-tile)):is(:hover, :focus-within) :is(.session-row, .chat-project-header),
        .session-row-wrap:where(:not(.durable-pinned-tile)):has(> .session-actions[open]) :is(.session-row, .chat-project-header) {
          padding-right: 40px;
        }

        .session-row-wrap:hover .session-actions,
        .session-row-wrap:focus-within .session-actions {
          opacity: 1;
          pointer-events: auto;
        }

        .session-actions[open] {
          opacity: 1;
          pointer-events: auto;
          z-index: 1;
        }

        .session-actions summary {
          display: grid;
          place-items: center;
          width: 26px;
          height: 26px;
          border-radius: var(--r-md);
          color: var(--ink-faint);
          cursor: pointer;
          list-style: none;
          font-size: 16px;
          line-height: 1;
        }

        .session-actions summary:focus-visible {
          outline-color: var(--focus-ring);
        }

        .session-actions summary::-webkit-details-marker {
          display: none;
        }

        .session-actions summary[hidden] { display: none; }

        .chat-project-sessions {
          padding-left: 14px;
        }

        .session-menu {
          white-space: nowrap;
          min-width: min(160px, calc(100vw - 16px));
          max-width: calc(100vw - 16px);
          max-height: calc(100dvh - 16px);
          box-sizing: border-box;
          overflow: auto;
          position: fixed;
          z-index: 1000;
          display: flex;
          flex-direction: column;
          padding: 4px;
          border: 1px solid var(--line-control);
          border-radius: 8px;
          background: var(--surface);
          box-shadow: 0 4px 12px color-mix(in srgb, var(--scrim) 50%, transparent);
        }

        .session-action {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 6px 10px;
          text-align: left;
          text-decoration: none;
          font-family: inherit;
          font-size: 12px;
        }

        .session-action .lucide {
          width: 16px;
          text-align: center;
        }

        .session-action.danger {
          color: var(--danger);
        }

        .session-menu-separator {
          margin: 4px 0;
          border: none;
          border-top: 1px solid var(--line-control);
        }

        .sidebar-footer {
          --sidebar-footer-inset: 10px;
          padding: 8px var(--sidebar-footer-inset) var(--sidebar-footer-inset);
          border-top: 1px solid var(--line-control);
        }

        .sidebar-connect-tools {
          display: flex;
          gap: 10px;
          margin: 2px 0 0 10px;
        }

        .sidebar-connect-tools-button {
          display: block;
          margin: 0;
          padding: 0;
          border: none;
          background: none;
          color: var(--ink-faint);
          opacity: 0.6;
          font-size: 11px;
          cursor: pointer;
        }

        .sidebar-connect-tools-button:hover {
          opacity: 1;
          text-decoration: underline;
        }

      `}</style>
    </aside>
  );
}
