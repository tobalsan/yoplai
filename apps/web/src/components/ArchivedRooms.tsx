import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { archiveRoom, deleteRoom, roomHref } from "../api/rooms";
import { listArchivedRooms, refreshRooms, type SidebarRoom } from "../lib/rooms";
import { relativeTime } from "../lib/relative-time";
import { showToast } from "../lib/toast";
import { ConfirmDialog } from "./ui/ConfirmDialog";

type Archive = { rooms: SidebarRoom[]; failed: string[]; error?: string };

const sameRoom = (a: SidebarRoom, b: SidebarRoom) => a.id === b.id && a.gateway === b.gateway;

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
                  Archived {relativeTime(room.archivedAt ?? now(), now())}
                </span>
              </div>
              <div class="archived-room-actions">
                <button type="button" onClick={() => navigate(roomHref(room))}>Open</button>
                <Show when={room.role === "owner"}>
                  <button type="button" onClick={() => void restore(room)}>Restore</button>
                  <button type="button" class="danger" onClick={() => setDeleting(room)}>Delete</button>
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
  .archived-rooms { margin-top: 32px; }
  .archived-rooms h2 { margin: 0 0 12px; color: var(--text-primary); font-size: 16px; font-weight: 600; }
  .archived-rooms-list { display: grid; gap: 12px; margin: 0; padding: 0; list-style: none; }
  .archived-room {
    display: grid; grid-template-columns: 40px 1fr auto; gap: 12px; align-items: center;
    padding: 16px; border: 1px solid var(--border-default); border-radius: 10px; background: var(--bg-surface);
  }
  .archived-room-hash {
    display: grid; place-items: center; width: 40px; height: 40px; border-radius: 8px;
    background: var(--bg-raised); color: var(--text-secondary); font-size: 18px; font-weight: 600;
  }
  .archived-room-content { min-width: 0; }
  .archived-room-title {
    display: block; margin-bottom: 4px; overflow: hidden; color: var(--text-primary);
    font-size: 15px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap;
  }
  .archived-room-meta { display: block; color: var(--text-secondary); font-size: 13px; }
  .archived-room-actions { display: flex; gap: 8px; }
  .archived-room-actions button {
    padding: 8px 14px; border: 1px solid var(--border-default); border-radius: 7px; background: transparent;
    color: var(--text-primary); font-size: 14px; cursor: pointer; white-space: nowrap;
    transition: background 0.2s ease, color 0.2s ease;
  }
  .archived-room-actions button:hover { background: var(--bg-raised); }
  .archived-room-actions button.danger { color: #ef4444; }
  .archived-room-actions button.danger:hover { background: rgb(239 68 68 / 0.1); }
  .archived-rooms-empty { padding: 24px 0; color: var(--text-secondary); font-size: 14px; }
  .archived-rooms-error {
    padding: 12px 16px; margin: 0 0 12px; border: 1px solid #ef4444; border-radius: 8px;
    background: rgb(239 68 68 / 0.1); color: #ef4444 !important; font-size: 14px;
  }
  .archived-rooms-link { padding: 0; border: 0; background: none; color: inherit; font: inherit; text-decoration: underline; cursor: pointer; }
`;
