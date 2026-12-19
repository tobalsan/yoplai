import { Icon } from "../components/ui/Icon";
import { createEffect, For, Show, type Accessor } from "solid-js";
import { fetchSurfaceLinks, isSurfaceLinkUnavailable, unlinkSurfaceAccount, type SurfaceLink } from "../api/connections";
import type { GatewayName } from "../api/gateway";
import { createOwnerRows } from "./owner-rows";

/**
 * The Threadit and Mattermost section of the Pairings page. It lists the accounts that the owner linked with `!pair`.
 * It works on one gateway. It hides itself when the gateway cannot hold these links, and tells the page with
 * `onAvailable(false)`. After an uncertain remote unlink, no control works until a read of the same gateway works.
 */
export function SurfaceLinksSection(props: {
  gateway?: GatewayName;
  ownerId: Accessor<string | undefined>;
  onAvailable: (available: boolean) => void;
  onRows?: (count: number | undefined) => void;
}) {
  const gateway = props.gateway;
  const { rows: links, loading, error, pending, unavailable, unknown, retry, remove } = createOwnerRows<SurfaceLink>({
    ownerId: props.ownerId,
    uncertainRemove: gateway !== undefined,
    list: () => fetchSurfaceLinks(gateway),
    remove: (link) => unlinkSurfaceAccount(link.id, gateway),
    // A local gateway always holds these links, so only a remote one can be unavailable.
    isUnavailable: (cause) => gateway !== undefined && isSurfaceLinkUnavailable(cause),
    onAvailable: (available) => { if (gateway !== undefined) props.onAvailable(available); },
    onRows: props.onRows,
    loadFailure: "Failed to load linked accounts",
    removeFailure: "Failed to unlink account",
  });

  const visible = () => gateway === undefined ? links().length > 0 : !unavailable();
  if (gateway === undefined) createEffect(() => props.onAvailable(visible()));

  return (
    <Show when={visible()}>
      <section class="pairing-section" aria-label="Threadit and Mattermost accounts">
        <Show when={loading()}><p role="status">Loading linked accounts…</p></Show>
        <Show when={error()}>{(message) => <p role="alert" class="account-connections-error">{message()}</p>}</Show>
        <Show when={unknown() && !loading()}><p role="alert" class="account-connections-error">The list could not be read after the error. <button type="button" onClick={() => void retry()}>Retry</button></p></Show>
        <ul class="account-pairing-list surface-account-links">
          <For each={links()}>{(link) => <li class="account-pairing">
            <span class="account-pairing-channel" aria-hidden="true"><Icon name="messages-square" /></span>
            <div>
              <strong>{link.surface === "threadit" ? "Threadit" : "Mattermost"} @{link.username}</strong>
              <span>{link.scope} · Linked {new Date(link.linkedAt).toLocaleDateString()}</span>
            </div>
            <button type="button" disabled={pending() !== undefined || unknown()} onClick={() => void remove(link, link.id)}>
              {pending() === link.id ? "Removing…" : gateway === undefined ? "Unlink" : "Unpair"}
            </button>
          </li>}</For>
        </ul>
      </section>
    </Show>
  );
}
