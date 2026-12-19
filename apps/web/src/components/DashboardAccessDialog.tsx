import { Icon } from "./ui/Icon";
import { For, Show, createMemo, createResource, createSignal, onCleanup } from "solid-js";
import { fetchDashboardRecipients, saveDashboardShares, type DashboardRow, type DashboardShare } from "../api/dashboards";
import { ActionMenu } from "./ui/ActionMenu";
import { Modal } from "./ui/Modal";
import { Button } from "./ui/Button";
import { UserPicker } from "./UserPicker";
import { UserAvatar } from "./UserAvatar";
import { useRequester } from "../lib/requester";
import "./RoomDialog.css";
import "./DashboardAccessDialog.css";

type Mode = "read" | "write";
const modes = ["read", "write"] as const;
const defaultModes = { read: "Can view", write: "Can edit" };
const restrictedAccess = "Only people with access";
const platformAccess = "Everyone on the platform";

type UserShare = Extract<DashboardShare, { kind: "user" }>;

export function DashboardAccessDialog(props: {
  dashboard: Pick<DashboardRow, "id" | "title" | "shares">;
  /** Linked gateway that owns the dashboard. Recipients and saves go to that gateway. */
  gateway?: string;
  onClose: () => void; onSaved: () => void | Promise<void>;
  loadRecipients?: typeof fetchDashboardRecipients;
  saveShares?: (id: string, shares: DashboardShare[]) => Promise<unknown>;
  /**
   * Reads the current shares of the item again. When a save fails, the remote may hold the change although the answer
   * failed. The dialog then reads the shares, replaces its draft with them, and keeps Save off until a read works.
   * A dialog with no `reload` keeps its old behavior.
   */
  reload?: () => Promise<DashboardShare[]>;
  platformReadOnly?: boolean;
  modeLabels?: Record<Mode, string>;
  note?: string;
}) {
  const requester = useRequester(() => props.gateway);
  // The owner row shows the requester of the gateway that owns the dashboard.
  const owner = () => requester().user;
  const initial = props.dashboard.shares ?? [];
  const [recipients] = createResource(() => (props.loadRecipients ? props.loadRecipients() : fetchDashboardRecipients(props.gateway)));
  const [userShares, setUserShares] = createSignal<UserShare[]>(initial.filter((share): share is UserShare => share.kind === "user"));
  const [everyoneMode, setEveryoneMode] = createSignal<Mode | null>(initial.find((share) => share.kind === "all")?.mode ?? null);
  const [selected, setSelected] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const users = () => recipients.error ? [] : recipients()?.users ?? [];
  const shares = createMemo<DashboardShare[]>(() => {
    const mode = everyoneMode();
    return [...userShares(), ...(mode ? [{ kind: "all" as const, mode }] : [])];
  });
  // Order does not matter: re-adding a removed person must not count as a change.
  const normalize = (list: DashboardShare[]) =>
    JSON.stringify(list.map((share) => `${share.kind === "all" ? "*" : share.id}:${share.mode}`).sort());
  // The saved state that a change is measured against. A recovery read replaces it.
  const [original, setOriginal] = createSignal(normalize(initial));
  const changed = () => normalize(shares()) !== original();
  const [unknown, setUnknown] = createSignal(false);
  const add = () => {
    const id = selected();
    if (!id) return;
    setUserShares([...userShares(), { kind: "user", id, mode: "read" }]);
    setSelected("");
  };
  // The dialog belongs to one gateway and dashboard. A save that ends after it closed changes nothing.
  const gateway = props.gateway;
  let disposed = false;
  onCleanup(() => { disposed = true; });
  // Each save or read has its own attempt number. A recovery of an older attempt changes nothing.
  let attempt = 0;
  const recover = async (mine: number) => {
    if (!props.reload) return;
    try {
      const current = await props.reload();
      if (disposed || mine !== attempt) return;
      // The draft follows the returned shares, so no later save sends a stale draft.
      setUserShares(current.filter((share): share is UserShare => share.kind === "user"));
      setEveryoneMode(current.find((share) => share.kind === "all")?.mode ?? null);
      setOriginal(normalize(current));
      setUnknown(false);
    } catch {
      if (!disposed && mine === attempt) setUnknown(true);
    }
  };
  const save = async () => {
    if (unknown()) return;
    const mine = ++attempt;
    setBusy(true); setError(undefined);
    let failed = false;
    try { await (props.saveShares ?? ((id, next) => saveDashboardShares(id, next, gateway)))(props.dashboard.id, shares()); if (disposed || mine !== attempt) return; await props.onSaved(); if (!disposed && mine === attempt) props.onClose(); }
    catch (cause) { failed = true; if (!disposed && mine === attempt) setError(cause instanceof Error ? cause.message : "Unable to save access."); }
    if (failed && !disposed && mine === attempt) await recover(mine);
    if (!disposed && mine === attempt) setBusy(false);
  };
  const retryRead = async () => {
    const mine = ++attempt;
    setBusy(true);
    await recover(mine);
    if (!disposed && mine === attempt) setBusy(false);
  };
  const modeLabel = (mode: Mode) => props.modeLabels?.[mode] ?? defaultModes[mode];
  const platformVerbs = () => (props.platformReadOnly ? modes.slice(0, 1) : modes)
    .map((mode) => modeLabel(mode).replace(/^Can /i, "").toLowerCase()).join(" or ");
  const roleItems = (selected: Mode, choose: (mode: Mode) => void) =>
    modes.map((mode) => ({ label: modeLabel(mode), checked: selected === mode, onSelect: () => choose(mode) }));
  let generalAccess!: HTMLDivElement;

  return (
    <Modal title={`Share “${props.dashboard.title}”`} class="room-dialog share-dialog" closeButton onClose={props.onClose} dismissible={!busy()} error={error()}
      footer={<><Button variant="secondary" disabled={busy()} onClick={props.onClose}>Cancel</Button><Button variant="primary" disabled={busy() || unknown() || !changed() || recipients.loading || !!recipients.error} onClick={() => void save()}>{busy() ? "Saving…" : "Save"}</Button></>}>
      <Show when={recipients.error}><p role="alert">Unable to load users.</p></Show>
      <Show when={unknown()}><p role="alert">The shares could not be read after the error, and the change may have happened. <Button variant="secondary" disabled={busy()} onClick={() => void retryRead()}>Read shares</Button></p></Show>
      <div class="share-add">
        <UserPicker class="share-picker" value={selected()} onChange={setSelected} onEnter={add} disabled={busy() || recipients.loading}
          users={users().filter((user) => !userShares().some((share) => share.id === user.id)).map((user) => ({ id: user.id, label: `${user.name} (${user.email})`, name: user.name, image: user.image }))} />
        <Button variant="primary" disabled={busy() || !selected()} onClick={add}>Add</Button>
      </div>
      <h3 class="share-heading">People with access</h3>
      <ul class="share-list">
        <li class="share-person" title={owner()?.email ?? undefined}>
          <UserAvatar class="share-avatar" name={owner()?.name ?? "You"} email={owner()?.email} image={owner()?.image} />
          <span class="share-person__text">You</span>
          <span class="share-owner">Owner</span>
        </li>
        <For each={userShares().map((share) => share.id)}>{(id, index) => {
          const user = () => users().find((candidate) => candidate.id === id);
          const name = () => user()?.name ?? "Unavailable account";
          const mode = () => userShares()[index()]?.mode ?? "read";
          return (
            <li class="share-person" title={user()?.email ?? undefined}>
              <UserAvatar class="share-avatar" name={user()?.name} email={user()?.email} image={user()?.image} />
              <span class="share-person__text">{name()}</span>
              <ActionMenu label={`Permission for ${name()}`} class="share-role" disabled={busy()} fitViewport selection
                trigger={<>{modeLabel(mode())}<Icon name="chevron-down" aria-hidden="true" /></>}
                items={[
                  ...roleItems(mode(), (next) => setUserShares((shares) => shares.map((share) => share.id === id ? { ...share, mode: next } : share))),
                  { label: "Remove", danger: true, onSelect: () => {
                    setUserShares((shares) => shares.filter((share) => share.id !== id));
                    generalAccess.querySelector("button")?.focus();
                  } },
                ]} />
            </li>
          );
        }}</For>
      </ul>
      <h3 class="share-heading">General access</h3>
      <div class="share-general">
        <span class="share-avatar share-general__icon" aria-hidden="true"><Icon name={everyoneMode() ? "globe" : "lock"} /></span>
        <div class="share-general__copy" ref={generalAccess}>
          <ActionMenu label="General access" class="share-role share-access" disabled={busy()} fitViewport selection
            trigger={<>{everyoneMode() ? platformAccess : restrictedAccess}<Icon name="chevron-down" aria-hidden="true" /></>}
            items={[
              { label: restrictedAccess, checked: !everyoneMode(), onSelect: () => setEveryoneMode(null) },
              { label: platformAccess, checked: !!everyoneMode(), onSelect: () => setEveryoneMode((current) => current ?? "read") },
            ]} />
          <span class="share-general__detail">{everyoneMode() ? "Or only people with access." : `Or ${platformAccess}, who can ${platformVerbs()}.`}</span>
        </div>
        <Show when={everyoneMode()}>{(mode) => (
          <Show when={!props.platformReadOnly} fallback={<span class="share-owner">{modeLabel("read")}</span>}>
            <ActionMenu label="Everyone permission" class="share-role" disabled={busy()} fitViewport selection
              trigger={<>{modeLabel(mode())}<Icon name="chevron-down" aria-hidden="true" /></>}
              items={roleItems(mode(), setEveryoneMode)} />
          </Show>
        )}</Show>
      </div>
      <p class="share-note"><Icon name="info" aria-hidden="true" />{props.note ?? "People see this page and its live data. Editors see drafts. Publishing also needs access to the agent."}</p>
    </Modal>
  );
}
