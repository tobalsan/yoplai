import { createComputed, createSignal, onCleanup, type Accessor } from "solid-js";
import { OWNER_REQUIRES_USER_MESSAGE, deleteSchedule, updateSchedule, type ScheduleJob } from "../api/schedules";
import type { GatewayName } from "../api/gateway";
import { isForeignMine } from "./private-items";
import { isSingleUser, type Requester } from "./requester";
import { refreshScheduleAlerts } from "./schedule-alerts";

type CredentialMode = "owner" | "team";

export const MODES: { mode: CredentialMode; label: string; title: string }[] = [
  { mode: "owner", label: "Mine", title: "Run with your own connections" },
  { mode: "team", label: "Team", title: "Run with team connections; visible to everyone on the agent" },
];

const STAFF_ROLES = ["admin", "superadmin"];
const ownerOnlyTitle = "Only the owner can change this job";
export const unconfirmedOwnerTitle = "This gateway did not confirm who you are, so a job cannot run with your credentials.";

export function createScheduleActions(
  identity: Accessor<string | false>,
  target: Accessor<{ agentId: string; gateway: GatewayName }>,
  requester: Accessor<Requester>,
  refetch: () => unknown,
) {
  const singleUser = () => isSingleUser(requester());
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string>();
  // Optimistic on/off state while a toggle request is in flight.
  const [pending, setPending] = createSignal<Record<string, boolean>>({});
  const [confirming, setConfirming] = createSignal<ScheduleJob>();
  const [deleting, setDeleting] = createSignal(false);
  const [deleteError, setDeleteError] = createSignal<string | null>(null);
  // Each identity change starts a new generation and drops pending actions and the open dialog.
  // A late answer of an older identity then changes nothing and refreshes nothing.
  let generation = 0;
  createComputed(() => {
    void identity();
    generation++;
    setBusy(undefined);
    setPending({});
    setError(null);
    setConfirming(undefined);
    setDeleting(false);
    setDeleteError(null);
  });
  onCleanup(() => { generation++; });
  const mutation = () => {
    const mine = generation;
    const key = identity();
    return { agentId: target().agentId, gateway: target().gateway, live: () => generation === mine && identity() === key };
  };
  // Single-user mode has no session: everyone manages every job (server enforces the same).
  // A remote page needs a loaded single-user context for that. An unknown context grants nothing.
  const isAdmin = () => {
    const user = requester().user as { role?: string | string[] | null } | undefined;
    if (!user) return requester().gateway === undefined || singleUser();
    const roles = Array.isArray(user.role) ? user.role : (user.role ?? "").split(",");
    return roles.some((role) => STAFF_ROLES.includes(role.trim()));
  };

  // Mine on a remote job needs the confirmed ID of the user of that gateway. A remote gateway whose capabilities
  // named no user gives none, and the page never invents one or copies the local identity. A local page keeps its
  // behavior, and the gateway refuses with a typed answer when it has no user.
  const canOwn = () => requester().gateway === undefined || !!requester().user?.id;
  const changeMode = async (job: ScheduleJob, credentialMode: CredentialMode) => {
    if (busy() || (job.credentialMode ?? "team") === credentialMode) return;
    if (credentialMode === "owner" && !job.ownerUserId && !canOwn()) { setError(OWNER_REQUIRES_USER_MESSAGE); return; }
    const run = mutation();
    setBusy(job.id);
    setError(null);
    try {
      await updateSchedule(run.agentId, job.id, { credentialMode }, run.gateway);
    } catch (cause) {
      if (run.live()) setError(cause instanceof Error ? cause.message : "Failed to update scheduled job.");
    } finally {
      if (run.live()) {
        await refetch();
        if (run.live()) setBusy(undefined);
      }
    }
  };

  const toggleEnabled = async (job: ScheduleJob, enabled: boolean) => {
    if (job.id in pending()) return;
    const run = mutation();
    setPending((current) => ({ ...current, [job.id]: enabled }));
    setError(null);
    try {
      await updateSchedule(run.agentId, job.id, { enabled }, run.gateway);
      if (run.live()) void refreshScheduleAlerts(run.gateway);
    } catch (cause) {
      if (run.live()) setError(cause instanceof Error ? cause.message : "Failed to update scheduled job.");
    } finally {
      if (run.live()) {
        await refetch();
        if (run.live()) setPending(({ [job.id]: _done, ...rest }) => rest);
      }
    }
  };

  let deleteTrigger: HTMLButtonElement | undefined;

  const openDelete = (job: ScheduleJob, trigger?: HTMLButtonElement) => {
    deleteTrigger = trigger;
    setDeleteError(null);
    setConfirming(job);
  };
  const closeDelete = () => {
    if (deleting()) return;
    setConfirming(undefined);
    deleteTrigger?.focus();
  };
  const confirmDelete = async () => {
    const job = confirming();
    if (!job || deleting()) return;
    const run = mutation();
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteSchedule(run.agentId, job.id, run.gateway);
      if (run.live()) {
        setConfirming(undefined);
        await refetch();
      }
    } catch (cause) {
      if (run.live()) setDeleteError(cause instanceof Error ? cause.message : "Failed to delete scheduled job.");
    } finally {
      if (run.live()) setDeleting(false);
    }
  };

  function forJob(job: ScheduleJob) {
    const mode = () => job.credentialMode ?? "team";
    const foreignMine = () => !singleUser() && isForeignMine(job, requester().user?.id);
    const attribution = () => {
      if (foreignMine()) return `Owned by ${job.ownerDisplayName || "another user"}`;
      if (singleUser() || mode() !== "team" || !job.createdByUserId) return;
      if (job.createdByUserId === requester().user?.id) return "Created by you";
      if (job.createdByDisplayName) return `Created by ${job.createdByDisplayName}`;
    };
    const enabled = () => pending()[job.id] ?? job.enabled !== false;
    const toggling = () => job.id in pending();
    const canToggle = () => singleUser() || (!foreignMine() && (mode() === "owner" || isAdmin()));
    const deleteTitle = () => foreignMine() ? ownerOnlyTitle : canToggle() ? `Delete ${job.name}` : "Only admins can delete Team jobs";
    const toggleTitle = () => foreignMine() ? ownerOnlyTitle : canToggle()
      ? (enabled() ? "Pause this job" : "Resume this job")
      : "Only admins can pause or resume Team jobs";
    const lacksOwner = (option: CredentialMode) => option === "owner" && !job.ownerUserId && !canOwn();
    const modeTitle = (option: CredentialMode, title: string) => foreignMine() ? ownerOnlyTitle
      : lacksOwner(option) ? unconfirmedOwnerTitle : title;
    const canChangeMode = (option: CredentialMode) => !foreignMine() && !busy() && !lacksOwner(option);
    return { mode, foreignMine, attribution, enabled, toggling, canToggle, toggleTitle, deleteTitle, modeTitle, canChangeMode };
  }

  return { isAdmin, singleUser, canOwn, error, setError, forJob, toggleEnabled, changeMode, confirming, deleting,
    deleteError, openDelete, closeDelete, confirmDelete };
}
