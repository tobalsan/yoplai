import {
  type Accessor,
  For,
  Show,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";
import { A } from "@solidjs/router";
import {
  setTeamMembers,
  addTeamMember,
  fetchTeamlessUsers,
  createTeam,
  deleteTeam,
  fetchDeleteTeamPreview,
  fetchTeamAgents,
  fetchTeamMembers,
  fetchTeams,
  removeForkFromTeam,
  updateTeam,
  type Team,
  type TeamMemberProfile,
  type TeamlessUser,
} from "../api/teams";
import { fetchUsers, type AdminUser } from "../api/admin";
import { fetchAgents, fetchGatewayAgents } from "../api/agents";
import { UserPicker } from "../components/UserPicker";
import { UserAvatar } from "../components/UserAvatar";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { teamRemovalWarning } from "../lib/team-removal";
import { useRequester, type Requester } from "../lib/requester";
import { rawAgentId, type GatewayName } from "../api/gateway";
import { defaultAvatarUrl } from "../lib/default-avatar";
import "./Teams.css";

// Curated palette + Font Awesome icons for the pickers. Both are optional; the
// backend supplies grey / fa-users defaults when left unset.
const COLOR_OPTIONS = [
  "#6b7280",
  "#ef4444",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#14b8a6",
  "#3b82f6",
  "#6366f1",
  "#a855f7",
  "#ec4899",
];

const ICON_OPTIONS = [
  "fa-solid fa-users",
  "fa-solid fa-user-group",
  "fa-solid fa-people-group",
  "fa-solid fa-rocket",
  "fa-solid fa-flask",
  "fa-solid fa-gear",
  "fa-solid fa-code",
  "fa-solid fa-shield-halved",
  "fa-solid fa-bolt",
  "fa-solid fa-star",
  "fa-solid fa-fire",
  "fa-solid fa-heart",
  "fa-solid fa-briefcase",
  "fa-solid fa-chart-line",
  "fa-solid fa-palette",
  "fa-solid fa-bug",
  "fa-solid fa-cloud",
  "fa-solid fa-globe",
];

type TeamDraft = {
  name: string;
  description: string;
  color: string | null;
  icon: string | null;
};

function focusableElements(panel: HTMLElement): HTMLElement[] {
  return Array.from(
    panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  );
}

function TeamModal(props: {
  gateway?: GatewayName;
  team: Team | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = createSignal(props.team?.name ?? "");
  const [description, setDescription] = createSignal(
    props.team?.description ?? ""
  );
  const [color, setColor] = createSignal<string | null>(
    props.team?.color ?? null
  );
  const [icon, setIcon] = createSignal<string | null>(props.team?.icon ?? null);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  let panelRef: HTMLElement | undefined;
  let nameRef: HTMLInputElement | undefined;

  onMount(() => {
    nameRef?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        props.onClose();
        return;
      }
      if (event.key !== "Tab" || !panelRef) return;
      const items = focusableElements(panelRef);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    onCleanup(() => document.removeEventListener("keydown", onKeyDown));
  });

  const handleSave = async () => {
    if (saving()) return;
    const trimmedName = name().trim();
    if (trimmedName.length === 0) {
      setError("Name is required.");
      return;
    }
    setSaving(true);
    setError(null);
    const draft: TeamDraft = {
      name: trimmedName,
      description: description().trim(),
      color: color(),
      icon: icon(),
    };
    try {
      if (props.team) {
        await updateTeam(props.team.id, draft, props.gateway);
      } else {
        await createTeam(draft, props.gateway);
      }
      props.onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to save team.");
      setSaving(false);
    }
  };

  return (
    <div
      class="team-modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <section
        ref={(el) => (panelRef = el)}
        class="team-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="team-modal-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header class="team-modal__header">
          <h2 id="team-modal-title">
            {props.team ? "Edit team" : "Create team"}
          </h2>
        </header>
        <div class="team-modal__body">
          <label class="team-field">
            <span class="team-field__label">Name</span>
            <input
              ref={(el) => (nameRef = el)}
              class="team-field__input"
              type="text"
              value={name()}
              disabled={saving()}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </label>
          <label class="team-field">
            <span class="team-field__label">Description</span>
            <textarea
              class="team-field__input team-field__textarea"
              rows={3}
              value={description()}
              disabled={saving()}
              onInput={(event) => setDescription(event.currentTarget.value)}
            />
          </label>
          <div class="team-field">
            <span class="team-field__label">Color (optional)</span>
            <div class="team-swatches">
              <For each={COLOR_OPTIONS}>
                {(option) => (
                  <button
                    type="button"
                    class="team-swatch"
                    classList={{ "team-swatch--active": color() === option }}
                    style={{ background: option }}
                    aria-label={`Color ${option}`}
                    aria-pressed={color() === option}
                    disabled={saving()}
                    onClick={() =>
                      setColor(color() === option ? null : option)
                    }
                  />
                )}
              </For>
            </div>
          </div>
          <div class="team-field">
            <span class="team-field__label">Icon (optional)</span>
            <div class="team-icons">
              <For each={ICON_OPTIONS}>
                {(option) => (
                  <button
                    type="button"
                    class="team-icon-choice"
                    classList={{
                      "team-icon-choice--active": icon() === option,
                    }}
                    aria-label={option}
                    aria-pressed={icon() === option}
                    disabled={saving()}
                    onClick={() => setIcon(icon() === option ? null : option)}
                  >
                    <i class={option} aria-hidden="true" />
                  </button>
                )}
              </For>
            </div>
          </div>
          <Show when={error()}>
            {(message) => <p class="team-modal__error">⚠ {message()}</p>}
          </Show>
        </div>
        <footer class="team-modal__footer">
          <button
            type="button"
            class="team-button"
            disabled={saving()}
            onClick={props.onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            class="team-button team-button--primary"
            disabled={saving()}
            onClick={() => void handleSave()}
          >
            {saving() ? "Saving…" : props.team ? "Save" : "Create"}
          </button>
        </footer>
      </section>
    </div>
  );
}

function DeleteTeamDialog(props: {
  gateway?: GatewayName;
  team: Team;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [deleting, setDeleting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Surface the real membership size so the admin sees how many users this
  // delete touches; the exact soon-to-be-teamless subset comes back on the
  // delete response.
  const [members] = createResource(() => props.team.id, (id) => fetchTeamMembers(id, props.gateway));
  const [preview] = createResource(() => props.team.id, (id) => fetchDeleteTeamPreview(id, props.gateway));
  const [users] = createResource(() => fetchUsers(props.gateway));
  const memberCount = createMemo(() => members()?.members.length ?? 0);
  const teamlessUserNames = createMemo(() => {
    const directory = new Map((users() ?? []).map((user) => [user.id, user]));
    return (preview()?.teamlessUsers ?? []).map((userId) =>
      userLabel(userId, directory)
    );
  });

  const handleDelete = async () => {
    if (deleting()) return;
    setDeleting(true);
    setError(null);
    try {
      await deleteTeam(props.team.id, props.gateway);
      props.onDeleted();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Failed to delete team."
      );
      setDeleting(false);
    }
  };

  return (
    <div
      class="team-modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <section
        class="team-modal team-modal--danger"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="team-delete-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header class="team-modal__header">
          <h2 id="team-delete-title">Delete “{props.team.name}”?</h2>
        </header>
        <div class="team-modal__body">
          <p class="team-delete-warning">
            This permanently removes the team.
            <Show when={memberCount() > 0}>
              {" "}
              Its {memberCount()} member{memberCount() === 1 ? "" : "s"} will be
              removed from it; anyone with no other team will be left teamless.
            </Show>{" "}
            This cannot be undone.
          </p>
          <Show when={teamlessUserNames().length > 0}>
            <p class="team-delete-warning">
              These users will have no team: {teamlessUserNames().join(", ")}.
            </p>
          </Show>
          <Show when={error()}>
            {(message) => <p class="team-modal__error">⚠ {message()}</p>}
          </Show>
        </div>
        <footer class="team-modal__footer">
          <button
            type="button"
            class="team-button"
            disabled={deleting()}
            onClick={props.onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            class="team-button team-button--danger"
            disabled={deleting()}
            onClick={() => void handleDelete()}
          >
            {deleting() ? "Deleting…" : "Delete team"}
          </button>
        </footer>
      </section>
    </div>
  );
}

function userLabel(
  userId: string,
  directory: Map<string, AdminUser> | undefined
): string {
  const user = directory?.get(userId);
  if (!user) return userId;
  return user.name || user.email || userId;
}

const isEmoji = (value: string) => /^\p{Emoji}/u.test(value) && value.length <= 4;

function memberProfileLabel(m: TeamMemberProfile): string {
  return m.name || m.email || m.id;
}

export function TeamDetail(props: {
  gateway?: GatewayName;
  team: Pick<Team, "id" | "name" | "description" | "color" | "icon">;
  isAdmin: boolean;
  membersOnly?: boolean;
  onClose: () => void;
  onMembersChanged: () => void;
}) {
  const [members, { refetch: refetchMembers }] = createResource(
    () => props.team.id,
    (id) => fetchTeamMembers(id, props.gateway)
  );
  const [agents, { refetch: refetchAgents }] = createResource(
    () => !props.membersOnly && props.team.id,
    (id) => fetchTeamAgents(id, props.gateway)
  );
  const [agentList] = createResource(() => !props.membersOnly, () => props.gateway === undefined ? fetchAgents() : fetchGatewayAgents(props.gateway));
  // Fork records already carry the raw ID. Only the linked catalog adds a gateway suffix.
  const agentDetails = (id: string) => (agentList.error ? undefined : agentList())?.find((agent) => rawAgentId(agent.id, props.gateway) === id);
  const [agentBusy, setAgentBusy] = createSignal(false);
  const [removeTarget, setRemoveTarget] = createSignal<{ agentId: string; name: string; lastTeam: boolean; public: boolean } | null>(null);

  const handleUnassign = async (agentId: string) => {
    if (agentBusy()) return;
    setAgentBusy(true);
    setError(null);
    try {
      await removeForkFromTeam(agentId, props.team.id, props.gateway);
      await refetchAgents();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Failed to unassign agent."
      );
    } finally {
      setAgentBusy(false);
    }
  };
  // The admin user directory (/api/admin/users) now feeds only the admin
  // add-member picker below; member names/emails come from the members
  // endpoint itself, so every user sees real names, not raw ids.
  const [users] = createResource(
    () => props.isAdmin,
    () => fetchUsers(props.gateway)
  );
  const [selectedUser, setSelectedUser] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Membership edits are staged here and only sent to the server on Save;
  // this keeps a stray "All users" click or Remove from instantly wiping a
  // hand-built roster.
  const [draftAll, setDraftAll] = createSignal(false);
  const [draftIds, setDraftIds] = createSignal<string[]>([]);

  // Re-sync the draft from the server whenever `members` resolves (initial
  // load, or after a Save's refetch).
  createEffect(() => {
    const data = members();
    if (!data) return;
    setDraftAll(data.allUsers);
    // Under All users, `members` is the expanded full directory; seed the
    // draft from the latent saved roster instead, so unchecking All users
    // restores it rather than the whole directory.
    setDraftIds(data.allUsers ? (data.savedMembers ?? []).map((m) => m.id) : data.members.map((m) => m.id));
  });

  const directory = createMemo(() => {
    const map = new Map<string, AdminUser>();
    for (const user of users() ?? []) map.set(user.id, user);
    return map;
  });

  const draftIdSet = createMemo(() => new Set(draftIds()));

  const addableUsers = createMemo(() =>
    (users() ?? [])
      .filter((user) => !draftIdSet().has(user.id))
      .sort((a, b) =>
        userLabel(a.id, directory()).localeCompare(
          userLabel(b.id, directory())
        )
      )
  );

  // Server member profiles keyed by id, for labeling draft ids still present
  // server-side; ids just added to the draft fall back to userLabel below.
  const memberProfileById = createMemo(() => {
    const map = new Map<string, TeamMemberProfile>();
    for (const m of members()?.members ?? []) map.set(m.id, m);
    return map;
  });

  const displayedMembers = createMemo(() => {
    const fromProfile = (m: TeamMemberProfile) => ({ id: m.id, name: memberProfileLabel(m), email: m.name ? m.email : null, image: m.image });
    const fromDirectory = (id: string) => {
      const user = directory().get(id);
      return { id, name: userLabel(id, directory()), email: user?.name ? user.email : null, image: user?.image };
    };
    const list = !draftAll()
      ? draftIds().map((id) => {
          const profile = memberProfileById().get(id);
          return profile ? fromProfile(profile) : fromDirectory(id);
        })
      : members()?.allUsers
        ? (members()?.members ?? []).map(fromProfile)
        // Staged, unsaved all-users: show the full directory so the admin can
        // see who they're about to include.
        : (users() ?? []).map((u) => fromDirectory(u.id));
    return list.sort((a, b) => a.name.localeCompare(b.name));
  });

  const dirty = createMemo(() => {
    const serverAll = members()?.allUsers ?? false;
    if (draftAll() !== serverAll) return true;
    if (draftAll()) return false;
    const serverIds = new Set((members()?.members ?? []).map((m) => m.id));
    const draft = draftIdSet();
    if (draft.size !== serverIds.size) return true;
    for (const id of draft) if (!serverIds.has(id)) return true;
    return false;
  });

  // Closing with staged member changes asks first, so a stray click does not drop them.
  const [confirmClose, setConfirmClose] = createSignal(false);
  const requestClose = () => {
    if (busy()) return;
    if (dirty()) setConfirmClose(true);
    else props.onClose();
  };

  const handleAdd = () => {
    const userId = selectedUser();
    if (!userId) return;
    setDraftIds([...draftIds(), userId]);
    setSelectedUser("");
  };

  const handleSave = async () => {
    if (busy()) return;
    setBusy(true);
    setError(null);
    try {
      await setTeamMembers(
        props.team.id,
        draftAll() ? { mode: "all" } : { mode: "list", userIds: draftIds() },
        props.gateway
      );
      await refetchMembers();
      props.onMembersChanged();
      props.onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to save members.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      class="team-modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <section
        class="team-modal team-detail"
        role="dialog"
        aria-modal="true"
        aria-labelledby="team-detail-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header class="team-modal__header team-detail__header">
          <div
            class="team-card__icon"
            style={{ background: props.team.color }}
          >
            <i class={props.team.icon} aria-hidden="true" />
          </div>
          <div>
            <h2 id="team-detail-title">{props.team.name}</h2>
            <Show when={props.team.description}>
              <p class="team-detail__description">{props.team.description}</p>
            </Show>
          </div>
        </header>
        <div class="team-modal__body team-detail__body">
          <Show when={props.isAdmin && !draftAll()}>
            <div class="team-detail__add">
              <UserPicker
                class="team-field__input"
                value={selectedUser()}
                disabled={busy() || users.loading || addableUsers().length === 0}
                placeholder={!users.loading && addableUsers().length === 0 ? "All users are already in this team" : undefined}
                onChange={setSelectedUser}
                onEnter={handleAdd}
                users={addableUsers().map((user) => ({
                  id: user.id,
                  label: user.name && user.email ? `${user.name} (${user.email})` : userLabel(user.id, directory()),
                  name: user.name,
                  image: user.image,
                }))}
              />
              <button
                type="button"
                class="team-button team-button--primary"
                disabled={busy() || !selectedUser()}
                onClick={handleAdd}
              >
                Add
              </button>
            </div>
          </Show>

          <section aria-labelledby="team-detail-members">
            <h3 id="team-detail-members" class="team-detail__section-title">
              Members <span class="team-detail__count">{displayedMembers().length}</span>
            </h3>
            <Show
              when={!members.loading}
              fallback={<p class="team-detail__empty">Loading members…</p>}
            >
              <Show
                when={displayedMembers().length > 0}
                fallback={<p class="team-detail__empty">No members yet.</p>}
              >
                <ul class="team-detail__list">
                  <For each={displayedMembers()}>
                    {(member) => (
                      <li class="team-detail__row">
                        <UserAvatar class="team-detail__avatar" name={member.name} email={member.email} image={member.image} />
                        <span class="team-detail__text">
                          <strong>{member.name}</strong>
                          <Show when={member.email}><span>{member.email}</span></Show>
                        </span>
                        <Show when={props.isAdmin && !draftAll()}>
                          <button
                            type="button"
                            class="team-detail__remove"
                            aria-label={`Remove ${member.name}`}
                            title="Remove from team"
                            disabled={busy()}
                            onClick={() => setDraftIds(draftIds().filter((id) => id !== member.id))}
                          >
                            <i class="fa-solid fa-xmark" aria-hidden="true" />
                          </button>
                        </Show>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </Show>
          </section>

          <section aria-labelledby="team-detail-general">
            <h3 id="team-detail-general" class="team-detail__section-title">General membership</h3>
            <label class="team-detail__row team-detail__all-users">
              <span class="team-detail__check">
                <input
                  type="checkbox"
                  checked={draftAll()}
                  disabled={busy() || !props.isAdmin}
                  onChange={(event) => setDraftAll(event.currentTarget.checked)}
                />
              </span>
              <span class="team-detail__text">
                <strong>All users</strong>
                <span>Every user on the platform is a member, including new sign-ups.</span>
              </span>
            </label>
          </section>

          <Show when={!props.membersOnly}>
            <section aria-labelledby="team-detail-agents">
              <h3 id="team-detail-agents" class="team-detail__section-title">
                Agents <span class="team-detail__count">{agents()?.length ?? 0}</span>
              </h3>
              <Show
                when={!agents.loading}
                fallback={<p class="team-detail__empty">Loading agents…</p>}
              >
                <Show
                  when={(agents()?.length ?? 0) > 0}
                  fallback={<p class="team-detail__empty">No agents assigned.</p>}
                >
                  <ul class="team-detail__list">
                    <For each={agents()}>
                      {(fork) => {
                        const agent = () => agentDetails(fork.forkAgentId);
                        const name = () => agent()?.name ?? fork.forkAgentId;
                        return (
                        <li class="team-detail__row">
                          <span class="team-detail__avatar" aria-hidden="true">
                            <Show when={agent()?.avatar} fallback={<img src={defaultAvatarUrl(fork.forkAgentId)} alt="" />}>
                              {(avatar) => isEmoji(avatar()) ? <span>{avatar()}</span> : <img src={avatar()} alt="" />}
                            </Show>
                          </span>
                          <span class="team-detail__text"><strong>{name()}</strong></span>
                          <span
                            class="team-agent-visibility"
                            title={fork.public ? "Every user can chat with this agent." : "Only members of its teams can chat with this agent."}
                          >
                            <i class={fork.public ? "fa-solid fa-globe" : "fa-solid fa-lock"} aria-hidden="true" />
                            {fork.public ? "Public" : "Private"}
                          </span>
                          <Show when={props.isAdmin}>
                            <button
                              type="button"
                              class="team-detail__remove"
                              aria-label={`Remove ${name()} from team`}
                              title="Remove from team"
                              disabled={agentBusy()}
                              onClick={() => setRemoveTarget({ agentId: fork.forkAgentId, name: name(), lastTeam: fork.assignment.teamIds.length <= 1, public: fork.public })}
                            >
                              <i class="fa-solid fa-xmark" aria-hidden="true" />
                            </button>
                          </Show>
                        </li>
                        );
                      }}
                    </For>
                  </ul>
                </Show>
              </Show>
              <Show when={props.isAdmin}>
                <p class="team-detail__note">
                  <i class="fa-solid fa-circle-info" aria-hidden="true" />
                  <span>Assign an agent to this team from the <A href="/agents">Agents page</A>. Agent removal applies at once, after you confirm it.</span>
                </p>
              </Show>
            </section>
          </Show>

          <Show when={error()}>
            {(message) => <p role="alert" class="team-modal__error">{message()}</p>}
          </Show>
        </div>
        <footer class="team-modal__footer">
          <button type="button" class="team-button" disabled={busy()} onClick={requestClose}>
            {dirty() ? "Cancel" : "Close"}
          </button>
          <Show when={props.isAdmin}>
            <button type="button" class="team-button team-button--primary" disabled={busy() || !dirty()} onClick={() => void handleSave()}>
              {busy() ? "Saving…" : "Save"}
            </button>
          </Show>
        </footer>
      </section>
      <Show when={removeTarget()}>
        {(target) => (
          <ConfirmDialog
            title={`Remove ${target().name} from ${props.team.name}?`}
            description={teamRemovalWarning(target().name, "this team", target().lastTeam, target().public)}
            confirmLabel="Remove"
            danger
            onConfirm={async () => {
              await handleUnassign(target().agentId);
              setRemoveTarget(null);
            }}
            onCancel={() => setRemoveTarget(null)}
          />
        )}
      </Show>
      <Show when={confirmClose()}>
        <ConfirmDialog
          title="Discard unsaved changes?"
          description="You have unsaved changes to the members of this team. If you close the dialog, you lose them."
          confirmLabel="Discard"
          danger
          onConfirm={props.onClose}
          onCancel={() => setConfirmClose(false)}
        />
      </Show>
    </div>
  );
}

function TeamlessUserRow(props: { gateway?: GatewayName; user: TeamlessUser; teams: Team[]; onAdded: (userId: string) => void }) {
  const [teamId, setTeamId] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const label = () => memberProfileLabel(props.user);
  const add = async () => {
    if (!teamId() || busy()) return;
    setBusy(true);
    setError(undefined);
    try {
      await addTeamMember(teamId(), props.user.id, props.gateway);
      props.onAdded(props.user.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to add to team.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <li class="team-member">
      <div class="team-member__profile">
        <UserAvatar class="team-detail__avatar" name={props.user.name} email={props.user.email} image={props.user.image} />
        <div>
          <span class="team-member__name">{label()}</span>
          <Show when={props.user.email && props.user.email !== label()}><p class="team-detail__hint">{props.user.email}</p></Show>
          <Show when={props.teams.length === 0}><p class="team-detail__hint">You do not manage any teams.</p></Show>
          <Show when={error()}>{(message) => <p role="alert" class="team-modal__error">{message()}</p>}</Show>
          <Show when={!props.user.approved}><span class="team-detail__hint"> Pending</span></Show>
        </div>
      </div>
      <div class="team-detail__add">
        <select class="team-field__input" aria-label={`Team for ${label()}`} value={teamId()} disabled={busy() || props.teams.length === 0} onChange={(event) => setTeamId(event.currentTarget.value)}>
          <option value="">Choose a team</option>
          <For each={props.teams}>{(team) => <option value={team.id}>{team.name}</option>}</For>
        </select>
        <button type="button" class="team-button" disabled={busy() || !teamId()} onClick={() => void add()}>{busy() ? "Adding…" : "Add to team"}</button>
      </div>
    </li>
  );
}

export function Teams(props: { embedded?: boolean; gateway?: GatewayName; requester?: Accessor<Requester> }) {
  const requester = props.requester ?? useRequester(() => props.gateway);
  const [teams, { refetch }] = createResource(() => fetchTeams(props.gateway));
  const [modalTeam, setModalTeam] = createSignal<Team | null | undefined>(
    undefined
  );
  const [deleteTarget, setDeleteTarget] = createSignal<Team | null>(null);
  const [detailTeam, setDetailTeam] = createSignal<Team | null>(null);

  // Only superadmins create/delete teams; admins manage teams they belong to.
  const isSuperadmin = () => !requester().unknown && requester().isSuperadmin;
  const isStaff = () => !requester().unknown && requester().isStaff;
  const [teamless, { refetch: refetchTeamless, mutate: mutateTeamless }] = createResource(
    isStaff,
    () => fetchTeamlessUsers(props.gateway)
  );
  const teamlessUsers = () => teamless.error ? [] : teamless() ?? [];
  const membershipChanged = () => {
    void refetch();
    void refetchTeamless();
  };

  const sortedTeams = createMemo(() =>
    [...(teams() ?? [])].sort((left, right) =>
      left.name.localeCompare(right.name)
    )
  );

  const closeModal = () => setModalTeam(undefined);
  const onSaved = () => {
    closeModal();
    void refetch();
  };

  return (
    <div class="teams-page" classList={{ "teams-page--embedded": props.embedded }}>
      <Show when={!props.embedded || isSuperadmin()}>
        <header class="teams-header">
          <Show when={!props.embedded}>
            <div>
              <h1 class="teams-heading">Teams</h1>
              <p class="teams-subtext">
                Organize agents and users into teams.
              </p>
            </div>
          </Show>
          <Show when={isSuperadmin()}>
            <button
              type="button"
              class="team-button team-button--primary"
              onClick={() => setModalTeam(null)}
            >
              <i class="fa-solid fa-plus" aria-hidden="true" /> New team
            </button>
          </Show>
        </header>
      </Show>

      <Show
        when={!teams.loading}
        fallback={<div class="teams-empty">Loading teams…</div>}
      >
        <Show
          when={sortedTeams().length > 0}
          fallback={<div class="teams-empty">No teams yet.</div>}
        >
          <div class="teams-grid">
            <For each={sortedTeams()}>
              {(team) => (
                <article class="team-card">
                  <div
                    class="team-card__icon"
                    style={{ background: team.color }}
                  >
                    <i class={team.icon} aria-hidden="true" />
                  </div>
                  <div class="team-card__body">
                    <h2 class="team-card__name">{team.name}</h2>
                    <Show when={team.allUsers}>
                      <p class="team-card__description">All users</p>
                    </Show>
                    <p class="team-card__description">{team.memberCount} member{team.memberCount === 1 ? "" : "s"}</p>
                    <Show when={team.description}>
                      <p class="team-card__description">{team.description}</p>
                    </Show>
                  </div>
                  <div class="team-card__actions">
                    <button
                      type="button"
                      class="team-button"
                      onClick={() => setDetailTeam(team)}
                    >
                      Members
                    </button>
                    <Show when={team.canManage}>
                      <button
                        type="button"
                        class="team-button"
                        onClick={() => setModalTeam(team)}
                      >
                        Edit
                      </button>
                    </Show>
                    <Show when={isSuperadmin()}>
                      <button
                        type="button"
                        class="team-button team-button--danger-text"
                        onClick={() => setDeleteTarget(team)}
                      >
                        Delete
                      </button>
                    </Show>
                  </div>
                </article>
              )}
            </For>
          </div>
        </Show>
      </Show>

      <Show when={isStaff()}>
        <section class="teams-no-team" aria-labelledby="teams-no-team-heading">
          <h2 id="teams-no-team-heading">No team ({teamlessUsers().length})</h2>
          <Show when={!teamless.error} fallback={<p role="alert" class="team-modal__error">{teamless.error instanceof Error ? teamless.error.message : "Failed to load users."}</p>}>
          <Show when={!teamless.loading} fallback={<p class="teams-empty">Loading users…</p>}>
            <Show when={teamlessUsers().length > 0} fallback={<p class="teams-empty">Everyone is in a team</p>}>
              <ul class="team-member-list">
                <For each={teamlessUsers()}>{(user) => <TeamlessUserRow gateway={props.gateway} user={user} teams={sortedTeams().filter((team) => team.canManage)} onAdded={(id) => {
                  mutateTeamless((users) => users?.filter((user) => user.id !== id));
                  void refetch();
                }} />}</For>
              </ul>
            </Show>
          </Show>
          </Show>
        </section>
      </Show>

      <Show when={modalTeam() !== undefined}>
        <TeamModal
          gateway={props.gateway}
          team={modalTeam() ?? null}
          onClose={closeModal}
          onSaved={onSaved}
        />
      </Show>

      <Show when={deleteTarget()}>
        {(team) => (
          <DeleteTeamDialog
            gateway={props.gateway}
            team={team()}
            onClose={() => setDeleteTarget(null)}
            onDeleted={() => {
              setDeleteTarget(null);
              membershipChanged();
            }}
          />
        )}
      </Show>

      <Show when={detailTeam()}>
        {(team) => (
          <TeamDetail
            gateway={props.gateway}
            team={team()}
            isAdmin={team().canManage === true}
            onClose={() => setDetailTeam(null)}
            onMembersChanged={membershipChanged}
          />
        )}
      </Show>
    </div>
  );
}
