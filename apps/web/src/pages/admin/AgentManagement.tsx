import { configuredPlatformName } from "../../lib/capabilities";
import "../AccountSettingsRows.css";
import "./AgentManagement.css";
import { For, Show, createResource, createSignal, createUniqueId } from "solid-js";
import { fetchCliRuntimes, fetchManagementMode, saveCliRuntimes, saveManagementMode, WarningRequired, type ManagementMode, type ManagementModeSetting } from "../../api/agent-management";
import { SubagentsSettings } from "../../components/SubagentsSettings";
import { Button } from "../../components/ui/Button";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import type { GatewayName } from "../../api/gateway";
import { AdminGatewayVisit, useAdminGateway } from "./AdminGatewayVisit";
import AdminLayout from "./AdminLayout";

const choices = [
  { value: "off", label: "Off" },
  { value: "superadmin", label: "Superadmins" },
  { value: "admin", label: "Admins" },
  { value: "anyone", label: "Anyone" },
] as const;

const agentLevelLines: Record<ManagementMode, string> = {
  off: "Nobody can create or edit agents in the app.",
  superadmin: "Only superadmins create and edit agents.",
  admin: "Admins and superadmins create and edit agents.",
  anyone: "Every approved user creates and edits their own agents. Admins and superadmins edit any agent they can chat with.",
};

const cliLevelLines: Record<ManagementMode, string> = {
  off: "Agents on a local CLI stay listed, but nobody can chat with them.",
  superadmin: "Only superadmins pick local CLIs and chat with agents on them.",
  admin: "Admins and superadmins pick local CLIs and chat with agents on them.",
  anyone: "Every approved user picks local CLIs and chats with agents on them.",
};

const cliAudiences = {
  superadmin: { who: "superadmins", allow: "Allow superadmins" },
  admin: { who: "admins and superadmins", allow: "Allow admins and superadmins" },
  anyone: { who: "every approved user", allow: "Allow everyone" },
};
const rank: Record<ManagementMode, number> = { off: 0, superadmin: 1, admin: 2, anyone: 3 };

function CliAccessDialog(props: {
  level: Exclude<ManagementMode, "off">;
  place: string;
  onConfirm(): void;
  onCancel(): void;
}) {
  const audience = () => cliAudiences[props.level];
  const risksId = createUniqueId();
  return <ConfirmDialog class="cli-access-dialog" title={`Let ${audience().who} use the CLIs on ${props.place}?`}
    descriptionId={risksId} confirmLabel={audience().allow} onConfirm={props.onConfirm} onCancel={props.onCancel}>
    <ul class="cli-access-risks" id={risksId}>
      <li><i class="fa-solid fa-key" aria-hidden="true" /><span>They use the CLI logins on {props.place} in place of their own.</span></li>
      <li><i class="fa-solid fa-terminal" aria-hidden="true" /><span>The CLIs run with full access and no sandbox. Anyone you allow can run commands there as the user that runs {configuredPlatformName()}.</span></li>
      <li><i class="fa-solid fa-file-contract" aria-hidden="true" /><span>Personal plans such as Claude Pro or Max don't allow shared use. Check each CLI provider's terms first.</span></li>
    </ul>
  </ConfirmDialog>;
}

function PermissionRow(props: {
  title: string;
  description: string;
  levelLines: Record<ManagementMode, string>;
  configKey: string;
  setting: ManagementModeSetting;
  cliGatewayLabel?: string;
  save(level: ManagementMode, warningAccepted?: boolean): Promise<void>;
}) {
  const id = createUniqueId();
  const [saving, setSaving] = createSignal<ManagementMode>();
  const [confirming, setConfirming] = createSignal<Exclude<ManagementMode, "off">>();
  const [failed, setFailed] = createSignal(false);
  const selected = () => saving() ?? props.setting.mode;
  const buttons: HTMLButtonElement[] = [];

  function pick(level: ManagementMode, button: HTMLButtonElement) {
    if (saving() || confirming() || props.setting.locked) return;
    setFailed(false);
    button.focus();
    if (level === props.setting.mode) return;
    if (props.cliGatewayLabel && level !== "off" && rank[level] > rank[props.setting.mode]) {
      setConfirming(level);
    } else {
      void save(level);
    }
  }

  function moveSelection(event: KeyboardEvent, index: number) {
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    const backward = event.key === "ArrowLeft" || event.key === "ArrowUp";
    if (!forward && !backward) return;
    event.preventDefault();
    const next = (index + (forward ? 1 : -1) + choices.length) % choices.length;
    pick(choices[next].value, buttons[next]);
  }

  async function save(level: ManagementMode, warningAccepted?: boolean) {
    setSaving(level);
    try {
      await props.save(level, warningAccepted);
    } catch (error) {
      if (props.cliGatewayLabel && level !== "off" && error instanceof WarningRequired) {
        buttons[rank[level]].focus();
        setConfirming(level);
      } else {
        setFailed(true);
      }
    } finally {
      setSaving(undefined);
    }
  }

  return <div class="account-settings-row permission-row">
    <div>
      <strong id={`${id}-title`}>{props.title}</strong>
      <p id={`${id}-description`}>{props.description}</p>
      <p class="permission-level" id={`${id}-level`} aria-live="polite">{props.levelLines[selected()]}</p>
      <Show when={props.setting.locked}>
        <p class="permission-lock" id={`${id}-lock`}>
          <i class="fa-solid fa-lock" aria-hidden="true" />
          <span>Set in <code>yoplai.json</code>. Remove <code>{props.configKey}</code> there to change it here.</span>
        </p>
      </Show>
    </div>
    <div class="account-detail-options permission-options" role="radiogroup" aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description ${id}-level${props.setting.locked ? ` ${id}-lock` : ""}`}
      aria-disabled={props.setting.locked || undefined} aria-busy={saving() ? true : undefined}
      onMouseDown={(event) => { if (saving()) event.preventDefault(); }}>
      <For each={choices}>{({ value, label }, index) => <button type="button" role="radio"
        ref={(button) => { buttons[index()] = button; }} onKeyDown={(event) => moveSelection(event, index())}
        aria-checked={selected() === value} tabIndex={selected() === value ? 0 : -1}
        disabled={props.setting.locked} onClick={(event) => pick(value, event.currentTarget)}>
        <Show when={saving() === value}><i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true" /></Show>
        <span>{label}</span>
      </button>}</For>
    </div>
    <Show when={failed()}>
      <p class="permission-error" role="alert"><i class="fa-solid fa-circle-exclamation" aria-hidden="true" />Couldn't save. Try again.</p>
    </Show>
    <Show when={props.cliGatewayLabel}>{(place) =>
      <Show when={confirming()} keyed>{(level) =>
        <CliAccessDialog level={level} place={place()} onCancel={() => setConfirming(undefined)}
          onConfirm={() => { setConfirming(undefined); void save(level, true); }} />
      }</Show>
    }</Show>
  </div>;
}

export default function AgentManagement() {
  const gateway = useAdminGateway();
  return <AdminLayout title="Agent management">
    <AdminGatewayVisit gateway={gateway} superadmin>
      {(visit) => <ManagementSettings gateway={visit.gateway} />}
    </AdminGatewayVisit>
  </AdminLayout>;
}

function ManagementSettings(props: { gateway: GatewayName }) {
  const [setting, { mutate, refetch }] = createResource(() => fetchManagementMode(props.gateway));
  const [cli, { mutate: mutateCli, refetch: refetchCli }] = createResource(() => fetchCliRuntimes(props.gateway));
  const place = () => props.gateway ?? "the gateway's server";
  return <>
    <section class="agent-management-permissions" aria-labelledby="admin-permissions-heading">
      <h2 class="agent-management-section-heading" id="admin-permissions-heading">Permissions</h2>
      <div class="account-settings-list">
        <Show when={setting.loading}><p role="status">Loading agent management…</p></Show>
        <Show when={setting.error}><p role="alert">Could not load agent management. <Button onClick={() => void refetch()}>Retry</Button></p></Show>
        <Show when={setting.state === "ready" ? setting() : undefined}>
          {(current) => <PermissionRow title="Who can create and edit agents" description={`Applies to the Agents page and agent settings on ${place()}.`}
            levelLines={agentLevelLines} configKey="agentManagement" setting={current()} save={async (level) => { mutate(await saveManagementMode(level, props.gateway)); }} />}
        </Show>
        <Show when={cli.error}><p role="alert">Could not load who can use local CLIs. <Button onClick={() => void refetchCli()}>Retry</Button></p></Show>
        <Show when={cli.state === "ready" ? cli() : undefined}>
          {(current) => <PermissionRow title="Who can use local CLIs"
            description={`Agents can run on coding CLIs installed on ${place()}, such as Claude Code or Codex, with full access and no sandbox.`}
            levelLines={cliLevelLines} configKey="cliRuntimes.multiUser" setting={current()} cliGatewayLabel={place()}
            save={async (level, warningAccepted) => { mutateCli(await saveCliRuntimes(level, props.gateway, warningAccepted)); }} />}
        </Show>
      </div>
    </section>
    <section class="agent-management-subagents" aria-labelledby="admin-subagents-heading">
      <h2 class="agent-management-section-heading" id="admin-subagents-heading">Subagents</h2>
      <p>Models agents on {place()} can hand work to.</p>
      <SubagentsSettings gateway={props.gateway} place={place()} embedded cliMode={cli.error ? undefined : cli.latest?.mode} />
    </section>
    <style>{`
      .agent-management-subagents { max-width: 680px; margin-top: 44px; }
      .agent-management-section-heading { margin: 0 0 12px; color: var(--text-primary); font-size: 18px; font-weight: 700; line-height: 1.5; }
      .agent-management-subagents > p { margin: -8px 0 22px; color: var(--text-secondary); font-size: 14px; }
    `}</style>
  </>;
}
