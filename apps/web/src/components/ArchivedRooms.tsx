import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { archiveRoom, deleteRoom, roomHref } from "../api/rooms";
import { listArchivedRooms, refreshRooms, type SidebarRoom } from "../lib/rooms";
import { relativeTime } from "../lib/relative-time";
import { showToast } from "../lib/toast";
import { Button } from "./ui/Button";
import { ConfirmDialog } from "./ui/ConfirmDialog";

type Archive = { rooms: SidebarRoom[]; failed: string[]; error?: string };

const sameRoom = (a: SidebarRoom, b: SidebarRoom) => a.id === b.id && a.gateway === b.gateway;
const archiveTimeFormat = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

function archivedTime(timestamp: number, now: number): string {
  const days = Math.floor((now - timestamp) / 86_400_000);
  if (days < 7) return relativeTime(timestamp, now);
  if (days < 28) return archiveTimeFormat.format(-Math.floor(days / 7), "week");
  if (days < 365) return archiveTimeFormat.format(-Math.max(1, Math.floor(days / 30)), "month");
  return archiveTimeFormat.format(-Math.floor(days / 365), "year");
}

/** The "Archived rooms" section of Account settings: open, restore or delete the rooms that left the sidebar. */
export function ArchivedRooms() {
  const navigate = useNavigate();
  // A plain signal, not a resource: a resource inside the route's Suspense would hide the settings page while it loads.
  const [archive, setArchive] = createSignal<Archive>();
  const [loading, setLoading] = createSignal(true);
  async function load() {
    setLoading(true);
    try {
      setArchive(await listArchivedRooms());
    } catch (cause) {
      setArchive({ rooms: [], failed: [], error: cause instanceof Error ? cause.message : "Unknown error" });
    } finally {
      setLoading(false);
    }
  }
  onMount(() => { void load(); });
  const [actionError, setActionError] = createSignal<string>();
  const [deleting, setDeleting] = createSignal<SidebarRoom>();
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), 60_000);
  onCleanup(() => clearInterval(timer));

  const rooms = () => archive()?.rooms ?? [];
  const failed = () => archive()?.failed ?? [];
  const retry = () => { setActionError(undefined); void load(); };
  const removeRow = (room: SidebarRoom) => {
    setArchive((current) => current && { ...current, rooms: current.rooms.filter((row) => !sameRoom(row, room)) });
    void refreshRooms();
  };

  async function restore(room: SidebarRoom) {
    setActionError(undefined);
    try {
      await archiveRoom(room, false);
      removeRow(room);
      showToast("Room restored", "success");
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Could not restore the room.");
    }
  }

  async function confirmDelete() {
    const room = deleting();
    if (!room) return;
    setActionError(undefined);
    try {
      await deleteRoom(room);
      removeRow(room);
      showToast("Room deleted", "success");
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Could not delete the room.");
    } finally {
      setDeleting(undefined);
    }
  }

  return (
    <section class="archived-rooms" aria-labelledby="archived-rooms-heading">
      <style>{styles}</style>
      <h2 id="archived-rooms-heading">Archived rooms</h2>
      <p class="archived-rooms-help">Archived rooms leave the sidebar. Open one to read it, or restore it.</p>
      <Show when={archive()?.error}>{(message) => (
        <p role="alert" class="archived-rooms-error">
          Could not load archived rooms. {message()}{" "}
          <button type="button" class="archived-rooms-link" onClick={retry}>Retry archived rooms</button>
        </p>
      )}</Show>
      <Show when={failed().length > 0}>
        <p role="alert" class="archived-rooms-error">
          Could not load archived rooms from {failed().join(", ")}.{" "}
          <button type="button" class="archived-rooms-link" onClick={retry}>Retry archived rooms</button>
        </p>
      </Show>
      <Show when={actionError()}>{(message) => <p role="alert" class="archived-rooms-error">{message()}</p>}</Show>
      <Show when={loading() && !archive()}>
        <p role="status" class="archived-rooms-empty">Loading archived rooms…</p>
      </Show>
      <Show when={archive() && !archive()?.error && failed().length === 0 && rooms().length === 0}>
        <p class="archived-rooms-empty">No archived rooms.</p>
      </Show>
      <Show when={rooms().length > 0}>
        <ul class="archived-rooms-list">
          <For each={rooms()}>{(room) => (
            <li class="archived-room">
              <span class="archived-room-hash" aria-hidden="true">#</span>
              <div class="archived-room-content">
                <span class="archived-room-title">{room.name}</span>
                <span class="archived-room-meta">
                  <Show when={room.gateway}>{(gateway) => <>{gateway()} · </>}</Show>
                  Archived {archivedTime(room.archivedAt ?? now(), now())}
                </span>
              </div>
              <div class="archived-room-actions">
                <Button size="sm" onClick={() => navigate(roomHref(room))}>Open</Button>
                <Show when={room.role === "owner"}>
                  <Button size="sm" onClick={() => void restore(room)}>Restore</Button>
                  <Button size="sm" classList={{ "archived-room-delete": true }} onClick={() => setDeleting(room)}>Delete</Button>
                </Show>
              </div>
            </li>
          )}</For>
        </ul>
      </Show>
      <Show when={deleting()}>
        <ConfirmDialog title="Delete archived room?"
          description="This will permanently delete the room and all its history."
          confirmLabel="Delete" danger onConfirm={confirmDelete} onCancel={() => setDeleting(undefined)} />
      </Show>
    </section>
  );
}

const styles = `
  .archived-rooms {
    margin: 32px -16px 0; padding: 16px;
    background: var(--surface); -webkit-font-smoothing: antialiased;
  }
  @media (max-width: 760px) {
    .archived-rooms { margin-inline: -18px; }
  }
  .archived-rooms #archived-rooms-heading {
    margin: 0 0 4px; color: var(--ink); font-size: var(--type-2xl); line-height: var(--leading-2xl); font-weight: 600;
  }
  .archived-rooms .archived-rooms-help {
    margin: 0 0 24px; color: var(--ink-muted); font-size: var(--type-md); line-height: var(--leading-md);
  }
  .archived-rooms-list { margin: 0; padding: 0; list-style: none; }
  .archived-room {
    display: grid; grid-template-columns: 32px minmax(0, 1fr) auto; gap: 12px; align-items: center;
    margin-inline: -8px; padding: 10px 8px; border-radius: var(--r-md);
  }
  .archived-room + .archived-room { box-shadow: 0 -1px 0 var(--line); }
  .archived-room:hover { background: var(--hover); }
  .archived-room-hash {
    display: grid; place-items: center; width: 32px; height: 32px; border-radius: var(--r-md);
    background: var(--field); color: var(--ink-faint); font-size: var(--type-xl); font-weight: 500;
  }
  .archived-room-title, .archived-room-meta {
    display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .archived-room-title { color: var(--ink); font-size: var(--type-md); line-height: var(--leading-md); font-weight: 500; }
  .archived-room-meta { color: var(--ink-muted); font-size: var(--type-sm); line-height: var(--leading-sm); }
  .archived-room-actions { display: flex; gap: 4px; }
  .archived-room-actions .ui-button { border: 0; background: var(--raised); box-shadow: inset 0 0 0 1px var(--line-control); font-weight: 500; }
  .archived-room-actions .ui-button:hover { background: var(--field); }
  .archived-room-actions .archived-room-delete { color: var(--danger); }
  .archived-room-actions .archived-room-delete:hover { background: var(--danger-wash); }
  .archived-rooms .archived-rooms-empty { padding: 24px 0; color: var(--ink-muted); font-size: var(--type-md); }
  .archived-rooms .archived-rooms-error {
    padding: 12px 16px; margin: 0 0 12px; border-radius: var(--r-md);
    background: var(--danger-wash); color: var(--danger); font-size: var(--type-md);
  }
  .archived-rooms-link { padding: 0; border: 0; background: none; color: inherit; font: inherit; text-decoration: underline; cursor: pointer; }
`;
