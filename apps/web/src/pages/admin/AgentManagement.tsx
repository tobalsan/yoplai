import { For, Show, createEffect, createResource, createSignal } from "solid-js";
import { fetchCliRuntimes, fetchManagementMode, saveCliRuntimes, saveManagementMode, WarningRequired, type ManagementMode, type ManagementModeSetting } from "../../api/agent-management";
import { SubagentsSettings } from "../../components/SubagentsSettings";
import { Button } from "../../components/ui/Button";
import type { GatewayName } from "../../api/gateway";
import { AdminGatewayVisit, useAdminGateway } from "./AdminGatewayVisit";
import AdminLayout from "./AdminLayout";

const choices: readonly { value: ManagementMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "superadmin", label: "Superadmins only" },
  { value: "admin", label: "Admins and superadmins" },
  { value: "anyone", label: "Anyone (members edit their own agents)" },
];

export function AgentManagementForm(props: { setting: ManagementModeSetting; gateway?: GatewayName; onSaved(setting: ManagementModeSetting): void }) {
  const [choice, setChoice] = createSignal<ManagementMode>();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const selected = () => choice() ?? props.setting.mode;
  const dirty = () => selected() !== props.setting.mode;
  const save = async (event: SubmitEvent) => {
    event.preventDefault();
    if (saving() || props.setting.locked || !dirty()) return;
    setSaving(true);
    setError("");
    try {
      props.onSaved(await saveManagementMode(selected(), props.gateway));
      setChoice(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the mode.");
    } finally {
      setSaving(false);
    }
  };
  return <form class="agent-management-mode" onSubmit={save}>
    <fieldset disabled={props.setting.locked || saving()}>
      <legend>Who can create and edit agents</legend>
      <For each={choices}>{(option) => <label>
        <input name="agent-management-mode" type="radio" value={option.value} checked={selected() === option.value} onChange={() => setChoice(option.value)} />
        {option.label}
      </label>}</For>
    </fieldset>
    <Show when={props.setting.locked}>
      <p>Set in yoplai.json. Remove <code>agentManagement</code> there to manage it here.</p>
    </Show>
    <Show when={error()}><p role="alert">{error()}</p></Show>
    <Button type="submit" variant="primary" disabled={!dirty() || saving() || props.setting.locked} loading={saving()} loadingLabel="Saving…">Save</Button>
    <style>{`
      .agent-management-mode { max-width: 520px; color: var(--text-primary); }
      .agent-management-mode fieldset { display: grid; gap: 0; padding: 0; border: 0; margin: 0 0 16px; }
      .agent-management-mode legend { margin-bottom: 8px; font-size: 15px; font-weight: 600; }
      .agent-management-mode label { display: flex; align-items: center; gap: 9px; min-height: 36px; font-size: 14px; }
      .agent-management-mode input { accent-color: var(--accent); }
      .agent-management-mode [disabled] label, .agent-management-mode p { color: var(--text-secondary); }
      .agent-management-mode p { font-size: 13px; }
    `}</style>
  </form>;
}

const cliChoices: readonly { value: ManagementMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "superadmin", label: "Superadmins only" },
  { value: "admin", label: "Admins and superadmins" },
  { value: "anyone", label: "Anyone" },
];
const allows: Record<Exclude<ManagementMode, "off">, string> = { superadmin: "superadmins", admin: "admins and superadmins", anyone: "anyone" };
const rank: Record<ManagementMode, number> = { off: 0, superadmin: 1, admin: 2, anyone: 3 };

/** Who may use CLI runtimes on a multi-user gateway. A level that lets more people in asks first. */
export function CliRuntimesForm(props: { setting: ManagementModeSetting; gateway?: GatewayName; onSaved(setting: ManagementModeSetting): void }) {
  const [choice, setChoice] = createSignal<ManagementMode>();
  const [saving, setSaving] = createSignal(false);
  const [asking, setAsking] = createSignal(false);
  const [error, setError] = createSignal("");
  const selected = () => choice() ?? props.setting.mode;
  const dirty = () => selected() !== props.setting.mode;
  let confirm: HTMLElement | undefined;
  createEffect(() => { if (asking()) confirm?.focus(); });
  const write = async (warningAccepted?: boolean) => {
    setSaving(true);
    setError("");
    try {
      props.onSaved(await saveCliRuntimes(selected(), props.gateway, warningAccepted));
      setChoice(undefined);
      setAsking(false);
    } catch (cause) {
      if (cause instanceof WarningRequired) setAsking(true);
      else { setAsking(false); setError("Could not save who can use local CLI runtimes."); }
    } finally {
      setSaving(false);
    }
  };
  const save = (event: SubmitEvent) => {
    event.preventDefault();
    if (saving() || props.setting.locked || !dirty()) return;
    if (rank[selected()] > rank[props.setting.mode]) setAsking(true);
    else void write();
  };
  const level = () => selected() === "off" ? "" : allows[selected() as Exclude<ManagementMode, "off">];
  return <form class="agent-management-mode" onSubmit={save}>
    <fieldset disabled={props.setting.locked || saving()}>
      <legend>Who can use local CLI runtimes</legend>
      <p class="agent-management-help">Agents can run on coding CLIs installed on this machine, such as Claude Code or Codex.</p>
      <For each={cliChoices}>{(option) => <label>
        <input name="cli-runtimes-mode" type="radio" value={option.value} checked={selected() === option.value}
          onChange={() => { setChoice(option.value); setAsking(false); }} />
        {option.label}
      </label>}</For>
    </fieldset>
    <Show when={props.setting.locked}>
      <p>Set in yoplai.json. Remove <code>cliRuntimes.multiUser</code> there to manage it here.</p>
    </Show>
    <Show when={error()}><p role="alert">{error()}</p></Show>
    <Button type="submit" variant="primary" disabled={!dirty() || saving() || props.setting.locked} loading={saving() && !asking()} loadingLabel="Saving…">Save</Button>
    <Show when={asking()}>
      <section ref={confirm} class="cli-runtimes-confirm" role="alertdialog" aria-labelledby="cli-runtimes-confirm-title" tabindex="-1"
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setAsking(false); } }}>
        <h3 id="cli-runtimes-confirm-title">Let others use the CLIs on this machine?</h3>
        <p>Agents on a CLI runtime use the CLI logins on this machine, for everyone you allow.</p>
        <p>These CLIs run on this machine with full access and no sandbox. Anyone you allow can run commands here as the user that runs Yoplai.</p>
        <p>Personal plans such as Claude Pro or Max don't allow shared use. Check each CLI provider's terms first.</p>
        <div class="cli-runtimes-confirm-actions">
          <Button variant="primary" disabled={saving()} onClick={() => void write(true)}>{`Allow ${level()}`}</Button>
          <Button variant="secondary" onClick={() => setAsking(false)}>Cancel</Button>
        </div>
      </section>
    </Show>
    <style>{`
      .agent-management-mode .agent-management-help { margin: 0 0 6px; }
      .cli-runtimes-confirm { margin-top: 16px; padding: 14px 16px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-overlay); }
      .cli-runtimes-confirm:focus-visible { outline: 2px solid rgba(59, 130, 246, 0.6); outline-offset: 2px; }
      .cli-runtimes-confirm h3 { margin: 0 0 8px; font-size: 14px; font-weight: 600; color: var(--text-primary); }
      .cli-runtimes-confirm p { margin: 0 0 8px; font-size: 13px; color: var(--text-secondary); }
      .cli-runtimes-confirm-actions { display: flex; gap: 8px; margin-top: 12px; }
    `}</style>
  </form>;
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
    <Show when={setting.loading}><p role="status">Loading agent management…</p></Show>
    <Show when={setting.error}><p role="alert">Could not load agent management. <Button onClick={() => void refetch()}>Retry</Button></p></Show>
    <Show when={setting.state === "ready" ? setting() : undefined}>
      {(current) => <AgentManagementForm setting={current()} gateway={props.gateway} onSaved={mutate} />}
    </Show>
    <Show when={cli.error}><p role="alert">Could not load who can use local CLI runtimes. <Button onClick={() => void refetchCli()}>Retry</Button></p></Show>
    <Show when={cli.state === "ready" ? cli() : undefined}>
      {(current) => <div class="cli-runtimes-section"><CliRuntimesForm setting={current()} gateway={props.gateway} onSaved={mutateCli} /></div>}
    </Show>
    <section class="agent-management-subagents" aria-labelledby="admin-subagents-heading">
      <h2 class="agent-management-section-heading" id="admin-subagents-heading">Subagents</h2>
      <p>Models agents on {place()} can hand work to.</p>
      <SubagentsSettings gateway={props.gateway} place={place()} embedded cliMode={cli.error ? undefined : cli.latest?.mode} />
    </section>
    <style>{`
      .cli-runtimes-section { margin-top: 32px; }
      .agent-management-subagents { max-width: 680px; margin-top: 44px; }
      .agent-management-section-heading { margin: 0 0 12px; color: var(--text-primary); font-size: 18px; font-weight: 700; line-height: 1.5; }
      .agent-management-subagents > p { margin: -8px 0 22px; color: var(--text-secondary); font-size: 14px; }
    `}</style>
  </>;
}
