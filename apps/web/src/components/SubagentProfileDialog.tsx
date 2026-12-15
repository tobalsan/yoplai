import { Show, createSignal, createUniqueId } from "solid-js";
import type { SubagentRuntimeCli, SubagentRuntimeProfile } from "@yoplai/shared/types";
import type { ModelChoice } from "../api/agent-management";
import type { GatewayName } from "../api/gateway";
import { InvalidSubagentProfile, saveSubagentProfile, type ProfileFields } from "../api/subagents-settings";
import type { Model } from "../desktop-setup/api";
import { ModelField, ReasoningField } from "./agent-management/ModelField";
import { Button } from "./ui/Button";
import { Modal } from "./ui/Modal";

export const cliTargets = {
  pi: { runtime: "pi-cli", icon: "pi", label: "Pi CLI" },
  codex: { runtime: "codex", icon: "chatgpt", label: "Codex CLI" },
  claude: { runtime: "claude-code", icon: "claude", label: "Claude Code" },
  opencode: { runtime: "opencode", icon: "opencode", label: "OpenCode CLI" },
  antigravity: { runtime: "antigravity", icon: "cli", label: "Antigravity" },
  grok: { runtime: "grok", icon: "cli", label: "Grok" },
} satisfies Record<SubagentRuntimeCli, { runtime: string; icon: string; label: string }>;

function cliFor(runtime?: string) {
  return (Object.keys(cliTargets) as SubagentRuntimeCli[]).find((cli) => cliTargets[cli].runtime === runtime);
}

export function profileModel(profile: SubagentRuntimeProfile): ModelChoice {
  if (profile.cli) {
    const { runtime } = cliTargets[profile.cli];
    return { runtime, provider: runtime, model: profile.model ?? "default" };
  }
  return { provider: profile.provider, model: profile.model };
}

export function profileReasoning(profile?: SubagentRuntimeProfile) {
  return profile?.reasoningEffort ?? (profile?.cli ? profile.reasoning : undefined) ?? profile?.thinking;
}

export function SubagentProfileDialog(props: {
  profile?: SubagentRuntimeProfile;
  names: string[];
  models: Model[];
  modelsLoading: boolean;
  modelsError: boolean;
  retryModels: () => void;
  place: string;
  gateway?: GatewayName;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = createSignal(props.profile?.name ?? "");
  const [description, setDescription] = createSignal(props.profile?.description ?? "");
  const [model, setModel] = createSignal(props.profile && profileModel(props.profile));
  const [reasoning, setReasoning] = createSignal(profileReasoning(props.profile) ?? null);
  const [fields, setFields] = createSignal<ProfileFields>({});
  const [error, setError] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const id = createUniqueId();
  const editing = () => props.profile !== undefined;
  const cli = () => cliFor(model()?.runtime);
  const hint = () => {
    const chosen = cli();
    if (chosen) return `Runs ${cliTargets[chosen].label} on ${props.place}, with its own login.`;
    if (!model()) return "Gateway models run here with Pi and your keys. Local CLIs run with their own login.";
  };

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (saving()) return;
    const problems: ProfileFields = {};
    const chosen = model();
    const profileName = name();
    if (!profileName.trim()) problems.name = "Give the profile a name.";
    else if (profileName !== props.profile?.name && !/^[A-Za-z0-9_-]+$/.test(profileName)) problems.name = "Use letters, digits, - and _ only.";
    else if (profileName !== props.profile?.name && props.names.includes(profileName)) problems.name = `A profile named ${profileName} already exists.`;
    if (!chosen) problems.model = "Pick a model.";
    setFields(problems);
    setError("");
    if (problems.name || problems.model || !chosen) return;
    const common = { name: profileName, description: description().trim() || undefined, reasoningEffort: reasoning() ?? undefined };
    const runtime = cli();
    const profile: SubagentRuntimeProfile = runtime
      ? { ...common, cli: runtime, model: chosen.model === "default" ? undefined : chosen.model }
      : { ...common, runtime: "pi-sdk", provider: chosen.provider, model: chosen.model };
    setSaving(true);
    try {
      await saveSubagentProfile(profile, props.gateway, props.profile?.name);
      props.onSaved();
    } catch (cause) {
      if (cause instanceof InvalidSubagentProfile) setFields(cause.fields);
      else setError("Couldn't save. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return <Modal title={editing() ? "Edit profile" : "Add profile"} class="subagent-profile-dialog"
    onClose={props.onClose} dismissible={!saving()} error={error()}
    footer={<>
      <Button disabled={saving()} onClick={props.onClose}>Cancel</Button>
      <Button variant="primary" type="submit" form={id} disabled={saving()} loading={saving()}>
        {editing() ? "Save" : "Add profile"}
      </Button>
    </>}>
    <p class="subagent-profile-lede">{editing() ? "Agents see the change on their next subagent run." : "Give agents a named model to hand work to."}</p>
    <form id={id} class="subagent-profile-form" onSubmit={(event) => void submit(event)}>
      <div class="subagent-profile-field">
        <label for={`${id}-name`}>Name</label>
        <input id={`${id}-name`} value={name()} disabled={saving()} placeholder="reviewer"
          onInput={(event) => setName(event.currentTarget.value)}
          aria-invalid={!!fields().name || undefined} aria-describedby={`${id}-name-help`} />
        <p id={`${id}-name-help`} classList={{ "subagent-field-error": !!fields().name }} aria-live="polite">
          {fields().name ?? "Agents call the profile by this name. Letters, digits, - and _."}
        </p>
      </div>
      <div class="subagent-profile-field">
        <div class="subagent-description-label"><label for={`${id}-description`}>Description</label><span>Optional</span></div>
        <input id={`${id}-description`} value={description()} disabled={saving()}
          onInput={(event) => setDescription(event.currentTarget.value)} placeholder="Careful review of a diff. Slow and thorough."
          aria-describedby={`${id}-description-help`} />
        <p id={`${id}-description-help`}>Tells agents when to pick this profile.</p>
      </div>
      <div class="subagent-profile-field">
        <ModelField preferBelow models={props.models} value={model()} onChange={setModel} loading={props.modelsLoading}
          disabled={saving()} invalid={!!fields().model} describedBy={fields().model || hint() ? `${id}-model-help` : undefined} />
        <p id={`${id}-model-help`} classList={{ "subagent-field-error": !!fields().model }} aria-live="polite">
          {fields().model ?? hint()}
        </p>
        <Show when={props.modelsError}>
          <p role="alert">Could not load models. <Button disabled={saving()} onClick={props.retryModels}>Retry</Button></p>
        </Show>
      </div>
      <div class="subagent-profile-field">
        <ReasoningField value={reasoning()} excludeMax disabled={saving()} onChange={setReasoning} />
      </div>
    </form>
  </Modal>;
}
