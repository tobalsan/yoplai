import { createComputed, createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import {
  disconnectMcpConnection,
  disconnectAgentConnection,
  fetchAgentMcpConnections,
  fetchAgentConnections,
  type AgentConnection,
} from "../api/connections";
import type { ExtensionCatalogEntry } from "../api/extensions";
import { isSingleUser, useRequester } from "../lib/requester";
import { ScopeIcon, STATUS_PILL_STYLES, StatusPill, STATUS_CONNECTED, STATUS_NOT_CONNECTED } from "./CredentialScopeTabs";

export function AgentConnectionsPanel(props: {
  agentId: string;
  /** Linked gateway that hosts the agent. Absent for a local agent. */
  gateway?: string;
  includeMcp?: boolean;
  /** Agent extension catalog, used to show each connection's extension icon. */
  extensions?: ExtensionCatalogEntry[];
}) {
  const [connections, setConnections] = createSignal<AgentConnection[]>([]);
  const [mcpConnections, setMcpConnections] = createSignal<AgentConnection[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [mcpLoading, setMcpLoading] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [mcpError, setMcpError] = createSignal<string>();
  const [pending, setPending] = createSignal<string>();
  const requester = useRequester(() => props.gateway);
  let requestId = 0;
  // Each visit has its own number. Returning to the same gateway, agent, and user is a new visit, so an answer
  // that started in an older visit changes nothing. The panel closing ends the visit too.
  let visit = 0;
  createComputed(() => { void props.agentId; void props.gateway; void requester().user?.id; visit++; });
  onCleanup(() => { visit++; requestId++; });

  const refresh = async (agentId: string, userId: string | undefined, includeMcp: boolean) => {
    const gateway = props.gateway;
    const currentRequest = ++requestId;
    setLoading(true);
    setError(undefined);
    setMcpError(undefined);
    if (includeMcp) {
      setMcpLoading(true);
      void fetchAgentMcpConnections(agentId, Boolean(userId), gateway)
        .then((next) => {
          if (currentRequest === requestId) setMcpConnections(next);
        })
        .catch((cause) => {
          if (currentRequest === requestId) {
            setMcpConnections([]);
            setMcpError(cause instanceof Error ? cause.message : "Failed to load MCP connection status");
          }
        })
        .finally(() => {
          if (currentRequest === requestId) setMcpLoading(false);
        });
    } else {
      setMcpConnections([]);
      setMcpLoading(false);
    }
    try {
      const next = await fetchAgentConnections(agentId, gateway);
      if (currentRequest === requestId) setConnections(next);
    } catch (cause) {
      if (currentRequest === requestId) {
        setConnections([]);
        setError(cause instanceof Error ? cause.message : "Failed to load connections");
      }
    } finally {
      if (currentRequest === requestId) setLoading(false);
    }
  };

  // The MCP part needs the mcp extension on the gateway. A gateway that is not ready or not known has none.
  const mcpAvailable = () => props.includeMcp === true && requester().isExtensionEnabled("mcp");
  // A known single-user gateway has no personal connections, so the panel shows the team connection only.
  const showPersonal = () => !isSingleUser(requester());

  createEffect(() => {
    const agentId = props.agentId;
    void props.gateway;
    const userId = requester().user?.id;
    // A remote identity is unknown until its context loads. Do not read personal status before.
    if (props.gateway !== undefined && !requester().ready) return;
    const includeMcp = mcpAvailable();
    setConnections([]);
    setMcpConnections([]);
    // A disconnect of the old identity must not leave the new list locked.
    setPending(undefined);
    if (agentId) void refresh(agentId, userId, includeMcp);
  });

  const disconnect = async (connection: AgentConnection) => {
    const agentId = props.agentId;
    const gateway = props.gateway;
    const userId = requester().user?.id;
    const key = `${connection.kind}:${connection.id}`;
    // A late answer of an older gateway, agent, or user changes nothing.
    const mine = visit;
    const same = () => visit === mine && agentId === props.agentId && gateway === props.gateway && userId === requester().user?.id;
    setPending(key);
    if (connection.kind === "mcp") setMcpError(undefined);
    else setError(undefined);
    try {
      if (connection.kind === "mcp") await disconnectMcpConnection(agentId, connection.id, gateway);
      else await disconnectAgentConnection(agentId, connection.kind, connection.id, gateway);
      if (same()) await refresh(agentId, userId, mcpAvailable());
    } catch (cause) {
      if (!same()) return;
      if (connection.kind === "mcp") setMcpError(cause instanceof Error ? cause.message : "Failed to disconnect MCP connection");
      else setError(cause instanceof Error ? cause.message : "Failed to disconnect connection");
    } finally {
      if (same()) setPending(undefined);
    }
  };

  const heading = () => showPersonal() ? "My connections" : "Connections";
  const rows = () => [...connections(), ...mcpConnections()];

  return (
    <section class="agent-connections" aria-label={heading()}>
      <style>{STATUS_PILL_STYLES + AGENT_CONNECTIONS_STYLES}</style>
      <header class="agent-connections-head">
        <h2>{heading()}</h2>
        <p>{showPersonal() ? "Your own connections sit next to the team fallback. Disconnecting removes only yours; the team connection stays." : "Accounts this agent signs in with."}</p>
      </header>
      <Show when={loading()}><p class="agent-connections-note" role="status">Loading connections…</p></Show>
      <Show when={error()}>{(message) => <p role="alert" class="agent-connections-error">{message()}</p>}</Show>
      <Show when={mcpLoading()}><p class="agent-connections-note" role="status">Loading MCP connections…</p></Show>
      <Show when={mcpError()}>{(message) => <p role="alert" class="agent-connections-error">MCP connections unavailable: {message()}</p>}</Show>
      <Show when={!loading() && !error() && !mcpLoading() && !mcpError() && rows().length === 0}>
        <p class="agent-connections-note">No connections are configured for this agent.</p>
      </Show>
      <Show when={rows().length > 0}>
        <ul class="agent-connection-list">
          <For each={rows()}>{(connection) => {
            const key = `${connection.kind}:${connection.id}`;
            const name = displayName(connection);
            return (
              <li class="agent-connection" classList={{ "agent-connection-single": !showPersonal() }}>
                <div class="agent-connection-service">
                  <span class="agent-connection-mark" aria-hidden="true">
                    <Show when={iconFor(connection, props.extensions)} fallback={name.charAt(0).toUpperCase()}>
                      {(src) => <img src={src()} alt="" />}
                    </Show>
                  </span>
                  <span class="agent-connection-text">
                    <span class="agent-connection-name">{name}</span>
                    <span class="agent-connection-kind">{KIND_LABELS[connection.kind]}</span>
                  </span>
                </div>
                <Show when={showPersonal()}>
                <div class="agent-connection-scope" data-scope="personal">
                  <ScopeIcon scope="personal" class="agent-connection-scope-icon" />
                  <span class="agent-connection-scope-text">
                    <span class="agent-connection-scope-label">Just me</span>
                    <StatusPill status={connection.personal ? STATUS_CONNECTED : STATUS_NOT_CONNECTED} />
                  </span>
                  <Show when={connection.personal}>
                    <button
                      type="button"
                      class="agent-connection-disconnect"
                      aria-label={`Disconnect your personal ${name} connection`}
                      title="Remove your personal connection. The team connection is not affected."
                      disabled={pending() !== undefined}
                      onClick={() => void disconnect(connection)}
                    >
                      {pending() === key ? "Disconnecting…" : "Disconnect"}
                    </button>
                  </Show>
                </div>
                </Show>
                <Show when={showPersonal()} fallback={<StatusPill status={connection.team ? STATUS_CONNECTED : STATUS_NOT_CONNECTED} />}>
                  <div class="agent-connection-scope" data-scope="team">
                    <ScopeIcon scope="team" class="agent-connection-scope-icon" />
                    <span class="agent-connection-scope-text">
                      <span class="agent-connection-scope-label">Whole team</span>
                      <StatusPill status={connection.team ? STATUS_CONNECTED : STATUS_NOT_CONNECTED} />
                    </span>
                  </div>
                </Show>
              </li>
            );
          }}</For>
        </ul>
      </Show>
    </section>
  );
}

const KIND_LABELS: Record<AgentConnection["kind"], string> = {
  oauth: "Account sign-in",
  extension: "API credentials",
  mcp: "MCP server",
};

/** Icon of a connection: the MCP server icon, or the extension with the same id or OAuth provider. */
function iconFor(connection: AgentConnection, extensions: ExtensionCatalogEntry[] = []): string | undefined {
  if (connection.kind === "mcp") return connection.iconUrl;
  const matches = extensions.filter((extension) =>
    connection.kind === "extension" ? extension.id === connection.id : extension.oauth?.provider === connection.id
  );
  return (matches.find((extension) => extension.enabled) ?? matches[0])?.iconDataUri;
}

function displayName(connection: AgentConnection): string {
  const name = connection.kind === "mcp" ? connection.name.replace(/\s*\(MCP\)$/, "") : connection.name;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const AGENT_CONNECTIONS_STYLES = `
.agent-connections { max-width: 860px; margin-top: 28px; }
.agent-connections-head h2 { margin: 0 0 4px; color: var(--text-primary); font-size: 18px; font-weight: 650; letter-spacing: -0.01em; }
.agent-connections-head p { margin: 0 0 18px; color: var(--text-secondary); font-size: 13px; line-height: 1.5; }
.agent-connections-note { margin: 0 0 12px; color: var(--text-secondary); font-size: 13px; }
.agent-connections-error { margin: 0 0 12px; color: var(--tone-error, #dc2626); font-size: 13px; }
.agent-connection-list {
  margin: 0; padding: 0; list-style: none; overflow: hidden;
  border: 1px solid var(--border-default); border-radius: 14px; background: var(--bg-surface);
}
.agent-connection {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 260px) minmax(0, 190px); align-items: center; gap: 20px;
  padding: 14px 18px; transition: background-color .15s ease;
}
.agent-connection + .agent-connection { border-top: 1px solid var(--border-subtle, var(--border-default)); }
.agent-connection:hover { background: color-mix(in srgb, var(--text-primary) 2.5%, transparent); }
.agent-connection-service { display: flex; align-items: center; gap: 12px; min-width: 0; }
.agent-connection-mark {
  flex: 0 0 auto; display: grid; place-items: center; width: 34px; height: 34px; border-radius: 10px;
  font-size: 14px; font-weight: 700; color: var(--text-primary);
  background: var(--bg-inset, color-mix(in srgb, var(--text-primary) 6%, transparent));
  border: 1px solid var(--border-subtle, var(--border-default));
}
.agent-connection-mark img { width: 22px; height: 22px; object-fit: contain; }
.agent-connection-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.agent-connection-name { color: var(--text-primary); font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-connection-kind { color: var(--text-tertiary, var(--text-secondary)); font-size: 12px; }
.agent-connection-scope { display: flex; align-items: center; gap: 10px; min-width: 0; }
.agent-connection-scope[data-scope="team"] { padding-left: 20px; border-left: 1px solid var(--border-subtle, var(--border-default)); }
.agent-connection-scope-icon {
  flex: 0 0 auto; width: 28px; height: 28px; padding: 5px; border-radius: 8px;
  fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round;
  color: var(--text-secondary); background: color-mix(in srgb, var(--text-secondary) 10%, transparent);
}
.agent-connection-scope-text { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; }
.agent-connection-scope-label { color: var(--text-secondary); font-size: 11px; font-weight: 600; letter-spacing: .02em; text-transform: uppercase; }
.agent-connection-disconnect {
  margin-left: 2px; padding: 5px 10px; border: 1px solid var(--border-default); border-radius: 8px;
  background: transparent; color: var(--text-secondary); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer;
  transition: color .15s ease, border-color .15s ease, background-color .15s ease;
}
.agent-connection-disconnect:hover:not(:disabled) {
  color: #dc2626; border-color: color-mix(in srgb, #dc2626 45%, transparent); background: color-mix(in srgb, #dc2626 6%, transparent);
}
.agent-connection-disconnect:focus-visible { outline: 2px solid color-mix(in srgb, #dc2626 50%, transparent); outline-offset: 2px; }
.agent-connection-disconnect:disabled { opacity: .55; cursor: default; }
@media (max-width: 720px) {
  .agent-connection { grid-template-columns: 1fr 1fr; gap: 12px 16px; }
  .agent-connection-service { grid-column: 1 / -1; }
  .agent-connection-scope[data-scope="team"] { padding-left: 0; border-left: 0; }
}
.agent-connection-single { grid-template-columns: minmax(0, 1fr) auto; }
.agent-connection-single .agent-connection-service { grid-column: auto; }
.agent-connection-single .agent-connection-mark { width: 32px; height: 32px; }
@media (prefers-reduced-motion: reduce) {
  .agent-connection, .agent-connection-disconnect { transition: none; }
}
`;
