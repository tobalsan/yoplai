import { Icon } from "../components/ui/Icon";
import { createSignal, For, Show } from "solid-js";
import { useSession } from "../auth/client";
import { SlackPairingsSection } from "./SlackPairingsSection";
import { SurfaceLinksSection } from "./SurfaceLinksSection";
import { gatewayLinksRevision } from "../api/relay-link";
import { capabilities, configuredPlatformName } from "../lib/capabilities";
import { retryGatewayDiscovery, useGatewayDirectory } from "../lib/gateway-choice";
import { useRequester } from "../lib/requester";
import type { GatewayName } from "../api/gateway";
import "./AccountPage.css";
import "./PageEmpty.css";

/**
 * Pairings of your account. Direct multi-user: one list on this gateway. On a single-user computer (this computer holds
 * no pairings): one group per linked gateway, whatever your role there. Each group is its own `PairingsView`, with its
 * own owner, errors and Retry, so one failing gateway never hides the others.
 */
export function AccountConnections() {
  const directory = useGatewayDirectory(() => !capabilities.multiUser, gatewayLinksRevision);
  const names = () => { const list = directory(); return list?.state === "ready" ? list.names : []; };
  return (
    <>
      <main class="account-page account-connections">
        <style>{ACCOUNT_CONNECTIONS_STYLES}</style>
        <header class="account-page-header">
          <h1>Pairings</h1>
          <p>Chat accounts linked to your {configuredPlatformName()} account, so agents know it's you.</p>
        </header>
        <Show when={!capabilities.multiUser} fallback={<PairingsView />}>
          <Show when={directory()} fallback={<p role="status">Loading linked gateways…</p>}>
            {(result) => <Show when={result().state !== "failed"} fallback={
              <p role="alert" class="account-connections-error">
                Could not read the linked gateways. <button type="button" onClick={retryGatewayDiscovery}>Retry</button>
              </p>
            }>
              <For each={names()} fallback={<PairingsView />}>{(name) =>
                <section class="pairing-gateway-group" aria-label={name}>
                  <h2 class="pairing-gateway"><Icon name="server" aria-hidden="true" />{name}</h2>
                  <PairingsView gateway={name} />
                </section>
              }</For>
            </Show>}
          </Show>
        </Show>
      </main>
    </>
  );
}

/** The channel sections of the page, in order. A new channel adds its own section component here. */
const PAIRING_SECTIONS = [SlackPairingsSection, SurfaceLinksSection];

function PairingsView(props: { gateway?: GatewayName }) {
  // One view is one visit: the gateway is fixed for its life. On Local the owner is the signed-in user. On a linked
  // gateway the owner is the account of the linked bearer, which the remote capabilities name.
  const gateway = props.gateway;
  const session = useSession();
  const requester = useRequester(() => gateway, gatewayLinksRevision);
  const ownerId = () => (gateway === undefined ? session().data?.user?.id : requester().user?.id);
  // Sections that said "not available". When all of them said it, the page has nothing to list.
  const [hidden, setHidden] = createSignal<number[]>([]);
  const markAvailable = (index: number, available: boolean) =>
    setHidden((current) => (available ? current.filter((item) => item !== index) : current.includes(index) ? current : [...current, index]));
  const allHidden = () => hidden().length === PAIRING_SECTIONS.length;
  // Row counts per section, `undefined` until that section has read its list.
  const [counts, setCounts] = createSignal<(number | undefined)[]>([]);
  const markRows = (index: number, count: number | undefined) =>
    setCounts((current) => Object.assign([], current, { [index]: count }));
  // Every section that shows has read its list and holds nothing.
  const allEmpty = () => PAIRING_SECTIONS.every((_, index) => hidden().includes(index) || counts()[index] === 0);
  // A gateway with no multi-user sign-in has no account that could hold a pairing. That is a fact, not a failure.
  const noSignIn = () => {
    if (ownerId()) return false;
    if (gateway === undefined) return !session().isPending && !requester().multiUser;
    return requester().ready && !requester().unknown;
  };
  const remoteFailure = () => gateway !== undefined && requester().ready && requester().unknown;

  return (
    <>
      <Show when={remoteFailure()}><p role="alert" class="account-connections-error">Could not read the account of the remote gateway. <button type="button" onClick={() => requester().retry()}>Retry</button></p></Show>
      <Show when={noSignIn()}>
        <div class="page-empty" role="status">
          <Icon name="users-round" aria-hidden="true" />
          <strong>No pairings on this gateway</strong>
          <span>
            {gateway === undefined ? "This computer" : "This gateway"} has no multi-user sign-in.
          </span>
        </div>
      </Show>
      <Show when={gateway === undefined && !ownerId() && !noSignIn() && !session().isPending}><p role="status">Sign in to manage pairings.</p></Show>
      <Show when={ownerId() && (allHidden() || allEmpty())}>
        <p class="pairing-empty" role="status">No pairings on {gateway ?? "this gateway"}.</p>
      </Show>
      <Show when={ownerId()}>
        <div class="pairing-list">
          <For each={PAIRING_SECTIONS}>{(Section, index) => (
            <Section gateway={gateway} ownerId={ownerId} onAvailable={(available) => markAvailable(index(), available)}
              onRows={(count) => markRows(index(), count)} />
          )}</For>
        </div>
      </Show>
    </>
  );
}

const ACCOUNT_CONNECTIONS_STYLES = `
  .account-connections p { margin: 0 0 22px; color: var(--text-secondary); font-size: 14px; }
  .account-connections .account-page-header p { margin: 6px 0 0; }
  .pairing-gateway { display: flex; align-items: center; gap: 8px; margin: 28px 0 8px; color: var(--text-primary); font-size: 15px; font-weight: 600; }
  .pairing-gateway .lucide { color: var(--ink-faint, var(--text-tertiary)); width: 12px; height: 12px; }
  .pairing-gateway-group:first-of-type .pairing-gateway { margin-top: 0; }
  .pairing-list:has(.account-pairing) { border-top: 1px solid var(--border-default); }
  .account-pairing-list { margin: 0; padding: 0; list-style: none; }
  .account-pairing { display: flex; align-items: center; gap: 16px; padding: 14px 0; border-bottom: 1px solid var(--border-default); }
  .account-pairing > div { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .account-pairing strong, .account-pairing span { display: block; }
  .account-pairing strong { color: var(--text-primary); font-size: 14.5px; font-weight: 600; }
  .account-pairing > div span { margin-top: 2px; color: var(--text-secondary); font-size: 13px; }
  .account-pairing .account-pairing-channel { display: grid; flex: none; place-items: center; width: 32px; height: 32px; margin: 0; border-radius: 8px; background: var(--bg-raised); color: var(--text-secondary); font-size: 14px; }
  .account-pairing button { flex: none; min-height: 32px; border: 1px solid var(--border-default); border-radius: 7px; padding: 0 12px; background: transparent; color: var(--text-primary); font: inherit; font-size: 13px; cursor: pointer; }
  .account-pairing button:hover:not(:disabled) { background: var(--bg-raised); }
  .account-pairing button:disabled { opacity: .55; cursor: default; }
  .account-pairing button:focus-visible { outline: 2px solid var(--text-secondary); outline-offset: 1px; }
  .account-connections .pairing-empty { margin: 0; padding: 14px 0; border-top: 1px solid var(--border-default); border-bottom: 1px solid var(--border-default); color: var(--text-tertiary); font-size: 13.5px; }
  .pairing-section p { margin: 0; padding: 14px 0; font-size: 13.5px; }
  .account-connections-error { color: var(--tone-error, #e55) !important; }
  @media (max-width: 768px) {
    .account-pairing button { min-height: 44px; }
  }
`;
