import { Icon } from "../components/ui/Icon";
import { TeamIcon } from "../components/TeamIcon";
import { A } from "@solidjs/router";
import { For, Show, createMemo, createResource, createSignal } from "solid-js";
import { fetchAgents } from "../api/agents";
import type { MyTeam, TeamMemberProfile } from "../api/teams";
import type { Agent } from "../api/types";
import { AgentAvatarFill } from "../components/AgentAvatarFill";
import { UserAvatar } from "../components/UserAvatar";
import { Button } from "../components/ui/Button";
import { type AccountTeamGateway, useAccountTeams } from "../lib/account-teams";
import { useRequester } from "../lib/requester";
import { TeamDetail } from "./Teams";
import "./AccountTeams.css";

export function AccountTeams() {
  const state = useAccountTeams();
  const catalogScope = createMemo(() => {
    const names = state.gateways().filter((gateway) => gateway.teams()?.some((team) => team.agentIds.length)).map((gateway) => gateway.name);
    return names.length ? JSON.stringify(names) : false;
  });
  const [agents] = createResource(catalogScope, () => fetchAgents().catch(() => []));
  const agentsById = createMemo(() => {
    const catalog = agents.state === "ready" || agents.state === "refreshing" ? agents.latest : [];
    return new Map(catalog.map((agent) => [agent.id, agent]));
  });

  return (
    <main class="account-teams">
      <header class="account-teams-intro">
        <h1>Your teams</h1>
        <p>Teams decide which agents you can chat with. Ask an admin to join or leave one.</p>
      </header>
      <Show when={state.linkListFailed()}>
        <div class="account-teams-failure"><p role="alert">Could not list linked gateways.</p><Button onClick={state.retryLinks}>Retry</Button></div>
      </Show>
      <For each={state.gateways()}>
        {(gateway) => <GatewayTeams gateway={gateway} agents={agentsById()} />}
      </For>
      <Show when={state.gateways().length === 0 && !state.linkListFailed()}>
        <Show when={state.loadingGateways()} fallback={<p>No multi-user gateways to show.</p>}>
          <p role="status">Checking gateways…</p>
        </Show>
      </Show>
    </main>
  );
}

function GatewayTeams(props: { gateway: AccountTeamGateway; agents: Map<string, Agent> }) {
  const gateway = props.gateway;
  const localRequester = gateway.name === undefined ? useRequester(() => undefined) : undefined;
  const isSuperadmin = () => localRequester?.().isSuperadmin === true;
  const [editing, edit] = createSignal<MyTeam>();
  return (
    <section aria-label={gateway.label}>
      <header class="account-teams-gateway">
        <h2><Icon name="server" aria-hidden="true" />{gateway.label}</h2>
        <Show when={isSuperadmin()}><A class="team-button" href="/settings/admin/teams">Manage in Admin</A></Show>
      </header>
      <Show when={gateway.loading() && !gateway.teams()}><p role="status">Loading teams…</p></Show>
      <Show when={gateway.failed()}>
        <div class="account-teams-failure"><p role="alert">Could not load teams.</p><Button onClick={gateway.retry}>Retry</Button></div>
      </Show>
      <Show when={gateway.teams()}>{(teams) => (
        <For each={teams().toSorted((a, b) => Number(a.allUsers) - Number(b.allUsers))} fallback={<p>You do not belong to any teams here.</p>}>
          {(team) => <TeamCard team={team} callerId={gateway.user()?.id} agents={props.agents}
            onEdit={gateway.name === undefined && team.canManage && !isSuperadmin() ? () => edit(team) : undefined} />}
        </For>
      )}</Show>
      <Show when={editing()} keyed>
        {(team) => <TeamDetail team={team} isAdmin membersOnly onClose={() => edit(undefined)} onMembersChanged={gateway.retry} />}
      </Show>
    </section>
  );
}

function TeamCard(props: { team: MyTeam; callerId?: string; agents: Map<string, Agent>; onEdit?: () => void }) {
  const teamAgents = () => props.team.agentIds.flatMap((id) => props.agents.get(id) ?? []);
  return (
    <article class="account-team">
      <header class="account-team-head">
        <span class="account-team-icon" style={{ background: props.team.color }}><TeamIcon value={props.team.icon} /></span>
        <div class="account-team-title">
          <h3>{props.team.name}</h3>
          <Show when={props.team.description}><p>{props.team.description}</p></Show>
        </div>
        <Show when={props.onEdit}><button type="button" class="team-button" onClick={() => props.onEdit?.()}>Edit members</button></Show>
      </header>
      <dl class="account-team-rows">
        <dt>People</dt>
        <dd>
          <Show when={!props.team.allUsers} fallback={<span class="account-team-muted">All {props.team.memberCount} users</span>}>
            <ul class="account-team-chips">
              <For each={props.team.members}>{(member) => <MemberChip member={member} self={member.id === props.callerId} />}</For>
            </ul>
          </Show>
        </dd>
        <dt>Agents</dt>
        <dd>
          <ul class="account-team-chips">
            <For each={teamAgents()}>{(agent) => (
              <li><span class="account-team-avatar" aria-hidden="true"><AgentAvatarFill avatar={agent.avatar} agentId={agent.id} draggable={false} /></span><span>{agent.name}</span></li>
            )}</For>
          </ul>
        </dd>
      </dl>
    </article>
  );
}

function MemberChip(props: { member: TeamMemberProfile; self: boolean }) {
  const name = () => props.member.name || props.member.email || props.member.id;
  return (
    <li>
      <UserAvatar name={name().trim().slice(0, 1)} image={props.member.image} class="account-team-avatar" />
      <span>{name()}{props.self ? " (you)" : ""}</span>
    </li>
  );
}
