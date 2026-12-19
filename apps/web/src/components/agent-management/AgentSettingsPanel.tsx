import { Icon } from "../ui/Icon";
import { configuredPlatformName } from "../../lib/capabilities";
import { For, Show, batch, createEffect, createMemo, createResource, createSignal, onCleanup } from "solid-js";
import {
  avatarForGateway, fetchAgentModels, fetchAgentSettings, saveAgentSettings, savePersonalSkills, saveWorkspaceSkills,
  type AgentSettings, type AgentSettingsPatch, type ModelChoice,
} from "../../api/agent-management";
import type { Agent } from "../../api/types";
import { decodeRibbonAvatar, encodeRibbonAvatar } from "@mage/shared/ribbon-avatar";
import { createDiscardPrompt } from "./discard";
import { Button } from "../ui/Button";
import { AvatarField, AvatarPreview, preventFileNavigation, type AvatarDraft } from "./AvatarField";
import { useOptionalSetup } from "../../desktop-setup/SetupGate";
import { ModelField, reasoningOptions } from "./ModelField";
import { Switch } from "../ui/Switch";
import { Select } from "../ui/Select";

const reasoningChoices = reasoningOptions.map(([value, label]) => ({ value, label }));

type PanelProps = {
  agent: Agent;
  onDirty: (dirty: boolean) => void;
  onSaving: (saving: boolean) => void;
  onAgentChanged: () => void;
};

export function AgentSettingsPanel(props: PanelProps) {
  const [settings, { refetch }] = createResource(() => fetchAgentSettings(props.agent.id, props.agent.gateway));
  preventFileNavigation();
  return <>
    <Show when={settings.error}><div class="agent-settings-content">
      <p class="agent-form-error" role="alert">Could not load agent settings. <button type="button" onClick={() => void refetch()}>Retry</button></p>
    </div></Show>
    <Show when={settings.loading}><p class="agent-settings-content" role="status">Loading agent settings…</p></Show>
    <Show when={settings.state === "ready" ? settings() : undefined} keyed>
      {(initial) => <SettingsForm {...props} initial={initial} />}
    </Show>
  </>;
}

type Fields = Pick<AgentSettingsPatch, "name" | "role" | "description" | "reasoning" | "instructions" | "public">;

const piOnlyLabels: Record<string, string> = {
  codemode: "Code mode", codemodeLimits: "Code mode", toolDeferral: "Tool deferral", modelRouting: "Model routing",
};

function piOnlyNote(settings: string[] | undefined) {
  const labels = [...new Set((settings ?? []).map((name) => piOnlyLabels[name]).filter(Boolean))];
  if (!labels.length) return undefined;
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)!.toLowerCase()}` : labels[0];
  const name = configuredPlatformName();
  return `${list} only ${labels.length > 1 ? "apply" : "applies"} on ${name}'s built-in runtime. ${labels.length > 1 ? "They're" : "It's"} kept and come back when you pick a ${name} model.`;
}

function SettingsForm(props: PanelProps & { initial: AgentSettings }) {
  const initial = props.initial;
  const [answered, setAnswered] = createSignal(false);
  const [models, { refetch: retryModels }] = createResource(
    () => initial.canEditAgent,
    async () => {
      const rows = await fetchAgentModels(props.agent.gateway);
      setAnswered(true);
      return rows;
    },
    // On the first load, .latest needs an initial value to avoid suspending the chat page.
    { initialValue: [] },
  );
  // Until its own first answer, a local agent shows its model by name from the list the app
  // already holds. Later reloads keep this form's last answer. A linked gateway's agent never
  // uses the local list: the same model id can mean another model there.
  // Without either list, the picker shows a loading line, not the raw id.
  const setup = useOptionalSetup();
  const seed = () => !answered() && !models.error && !props.agent.gateway ? setup?.models() : undefined;
  const knownModels = () => models.error ? [] : seed()?.length ? seed()! : models.latest;
  const modelsLoading = () => models.loading && !models.error;
  const modelsLocked = () => (models.state !== "ready" && !seed()?.length) || saving();
  const initialFields: Fields = {
    name: initial.name, role: initial.role ?? "", description: initial.description ?? "",
    reasoning: initial.reasoning ?? null, instructions: initial.instructions ?? "", public: initial.public,
  };
  const agentId = props.agent.id;
  const gateway = props.agent.gateway;
  const ribbon = initial.ribbonAvatar ?? decodeRibbonAvatar(props.agent.avatar);
  const initialAvatar: AvatarDraft = ribbon ? { ribbon } : { existing: props.agent.avatar };
  const initialDisabled = initial.skills.agent.filter((skill) => !skill.enabled).map((skill) => skill.name);
  const initialUserSkills = initial.skills.user.filter((skill) => skill.enabled).map((skill) => skill.id);

  const [fields, setFields] = createSignal(initialFields);
  const [model, setModel] = createSignal(initial.model);
  const [fallbackOn, setFallbackOn] = createSignal(!!initial.fallbackModel);
  const [fallback, setFallback] = createSignal<NonNullable<AgentSettings["fallbackModel"]> & Pick<ModelChoice, "source"> | undefined>(initial.fallbackModel ?? undefined);
  const [avatar, setAvatar] = createSignal(initialAvatar);
  const [disabled, setDisabled] = createSignal(initialDisabled);
  const [selected, setSelected] = createSignal(initialUserSkills);
  const [savedFields, setSavedFields] = createSignal(initialFields);
  const [savedModel, setSavedModel] = createSignal(initial.model);
  const [savedFallback, setSavedFallback] = createSignal(initial.fallbackModel ?? undefined);
  const [savedAvatar, setSavedAvatar] = createSignal(initialAvatar);
  const [savedDisabled, setSavedDisabled] = createSignal(initialDisabled);
  const [savedSelected, setSavedSelected] = createSignal(initialUserSkills);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  let disposed = false;
  onCleanup(() => { disposed = true; props.onDirty(false); props.onSaving(false); });

  const edit = <Key extends keyof Fields,>(key: Key, value: Fields[Key]) =>
    setFields((current) => ({ ...current, [key]: value }));
  const toggleSkill = (ids: string[], id: string) => ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id];
  const differentSkills = (a: string[], b: string[]) => a.length !== b.length || a.some((id) => !b.includes(id));
  const workspaceChanged = () => differentSkills(disabled(), savedDisabled());
  const personalChanged = () => differentSkills(selected(), savedSelected());
  const identityPatch = createMemo<AgentSettingsPatch>(() => {
    const patch: AgentSettingsPatch = {};
    const next = fields();
    const before = savedFields();
    if (next.name !== before.name) patch.name = next.name;
    if (next.role !== before.role) patch.role = next.role;
    if (next.description !== before.description) patch.description = next.description;
    if (next.reasoning !== before.reasoning) patch.reasoning = next.reasoning;
    if (next.instructions !== before.instructions) patch.instructions = next.instructions;
    if (next.public !== before.public) patch.public = next.public;
    const current = model();
    const last = savedModel();
    if (current?.provider && (current.provider !== last?.provider || current.model !== last?.model || current.source !== last?.source || current.runtime !== last?.runtime)) patch.model = current as ModelChoice;
    const nextFallback = fallbackOn() ? fallback() : undefined;
    const lastFallback = savedFallback();
    if (!fallbackOn() && lastFallback) patch.fallbackModel = null;
    if (nextFallback?.provider && (nextFallback.provider !== lastFallback?.provider || nextFallback.model !== lastFallback?.model)) {
      patch.fallbackModel = { provider: nextFallback.provider, model: nextFallback.model };
    }
    const nextAvatar = avatar();
    const previous = savedAvatar();
    const key = ({ ribbon }: AvatarDraft) => ribbon && encodeRibbonAvatar(ribbon);
    if (nextAvatar.file !== previous.file || nextAvatar.existing !== previous.existing || key(nextAvatar) !== key(previous)) {
      patch.avatar = nextAvatar.ribbon ?? null;
    }
    return patch;
  });
  const dirty = () => fallbackOn() !== !!savedFallback() || !!(Object.keys(identityPatch()).length || workspaceChanged() || personalChanged());
  const saveDisabled = () => !dirty() || saving() || !fields().name?.trim() || (fallbackOn() && !fallback());
  createEffect(() => props.onDirty(dirty()));

  const discard = createDiscardPrompt(dirty, "Discard unsaved changes?");
  function reset() {
    batch(() => {
      setFields(savedFields());
      setModel(savedModel());
      setFallback(savedFallback());
      setFallbackOn(!!savedFallback());
      setAvatar(savedAvatar());
      setDisabled(savedDisabled());
      setSelected(savedSelected());
      setError("");
    });
  }

  const save = async (event: SubmitEvent) => {
    event.preventDefault();
    if (saveDisabled()) return;
    setSaving(true);
    props.onSaving(true);
    setError("");
    let identitySaved = false;
    try {
      const patch = identityPatch();
      if (Object.keys(patch).length) {
        const file = patch.avatar === undefined ? undefined : avatar().file;
        const payload = patch.avatar === undefined ? patch : { ...patch, avatar: avatarForGateway(patch.avatar, initial.ribbonAvatars, file) };
        await saveAgentSettings(agentId, payload, gateway, file);
        if (disposed) return;
        const saved = { ...fields() };
        // The gateway trims these fields when it writes them.
        for (const key of ["name", "role", "description"] as const) {
          if (patch[key] !== undefined) saved[key] = patch[key].trim();
        }
        batch(() => {
          setFields(saved);
          setSavedFields(saved);
          setSavedModel(model());
          setSavedFallback(fallbackOn() ? fallback() : undefined);
          setSavedAvatar(avatar());
        });
        identitySaved = true;
      }
      if (workspaceChanged()) {
        await saveWorkspaceSkills(agentId, disabled(), gateway);
        if (disposed) return;
        setSavedDisabled(disabled());
      }
      if (personalChanged()) {
        await savePersonalSkills(agentId, selected(), gateway);
        if (disposed) return;
        setSavedSelected(selected());
      }
    } catch (cause) {
      if (!disposed) setError(cause instanceof Error ? cause.message : "Could not save settings.");
    } finally {
      if (identitySaved) props.onAgentChanged();
      if (!disposed) {
        setSaving(false);
        props.onSaving(false);
      }
    }
  };

  return <form class="agent-settings-form" onSubmit={save}>
    <div class="agent-settings-content">
      <section>
        <Show when={initial.canEditAgent} fallback={<div class="agent-identity-readonly">
          <AvatarPreview image={props.agent.avatar} agentId={agentId} />
          <div><h4>{initial.name}</h4>
            <Show when={initial.role}><div>{initial.role}</div></Show>
            <Show when={initial.description}><p>{initial.description}</p></Show>
          </div>
        </div>}>
          <div class="agent-edit-fields">
            <AvatarField inlineEditor value={avatar()} agentId={agentId} onChange={setAvatar} disabled={saving()} />
            <label class="agent-form-field">Name<input required maxLength={60} placeholder="Name your agent"
              value={fields().name} disabled={saving()} onInput={(event) => edit("name", event.currentTarget.value)} /></label>
            <label class="agent-form-field">Role<input placeholder="Research assistant"
              value={fields().role} disabled={saving()} onInput={(event) => edit("role", event.currentTarget.value)} /></label>
            <label class="agent-form-field agent-settings-description">Description<textarea rows={2} placeholder="Describe the agent"
              value={fields().description} disabled={saving()} onInput={(event) => edit("description", event.currentTarget.value)} /></label>
          </div>
        </Show>
      </section>
      <Show when={initial.canEditAgent}>
        <section class="agent-edit-fields">
          <ModelField fieldTrigger models={knownModels()} value={model()} authMode={props.agent.authMode}
            disabled={modelsLocked()} loading={modelsLoading()} local={!props.agent.gateway} onAccessChanged={retryModels} onChange={setModel} />
          <Show when={models.error}><p role="alert" class="agent-form-error">Could not load models. <button type="button" onClick={() => void retryModels()}>Retry</button></p></Show>
          <Show when={model()?.runtime && piOnlyNote(initial.piOnlySettings)}>
            {(note) => <p class="agent-pi-only-note">{note()}</p>}
          </Show>
          <div class="agent-form-field">
            <span>Reasoning</span>
            <Select label="Reasoning" value={fields().reasoning ?? ""} options={reasoningChoices}
              disabled={saving()} onChange={(value) => edit("reasoning", reasoningOptions.find(([key]) => key === value)?.[0] || null)} />
          </div>
          <div class="agent-skill-row">
            <Switch label="Use a fallback model" checked={fallbackOn()}
              disabled={saving() || (!!model()?.runtime && !fallbackOn())} onChange={setFallbackOn} />
            <span>Use a fallback model</span>
          </div>
          <Show when={fallbackOn() && !model()?.runtime}>
            <div>
              <ModelField fieldTrigger fallback label="Fallback model" models={knownModels()} value={fallback()} authMode={props.agent.authMode}
                disabled={modelsLocked()} loading={modelsLoading()} local={!props.agent.gateway} onAccessChanged={retryModels}
                onChange={setFallback} />
              <p>Used when the main model fails, for example during an outage or a rate limit.</p>
            </div>
          </Show>
          <label class="agent-form-field">Instructions<textarea rows={5} class="agent-system-prompt" placeholder="Give the agent instructions."
            value={fields().instructions} disabled={saving()} onInput={(event) => edit("instructions", event.currentTarget.value)} /></label>
        </section>
      </Show>
      <div class="agent-settings-extras">
        <Show when={initial.canSetPublic}>
          <section>
            <h3>Sharing</h3>
            <div class="agent-skill-row">
              <Switch label="Everyone in the company can chat with this agent" checked={fields().public === true} disabled={saving()}
                onChange={(value) => edit("public", value)} />
              <span>Everyone in the company can chat with this agent</span>
            </div>
          </section>
        </Show>
        <section class="agent-skill-groups">
          <h3>Skills</h3>
          <div>
            <h4>Global skills</h4><p>Always on for every agent.</p>
            <For each={initial.skills.global}>{(skill) => <div class="agent-skill-row"><span title={skill.description}>{skill.name}</span>
              <span class="agent-skill-status"><Icon name="lock" aria-hidden="true" /> Always on</span>
            </div>}</For>
          </div>
          <div>
            <h4>Agent skills</h4><p>These skills start on for this agent.</p>
            <For each={initial.skills.agent}>{(skill) => <div class="agent-skill-row">
              <Show when={initial.canEditAgent} fallback={<span class="agent-skill-status">{skill.enabled ? "On" : "Off"}</span>}>
                <Switch label={skill.name} checked={!disabled().includes(skill.name)} disabled={saving()} onChange={() => setDisabled((ids) => toggleSkill(ids, skill.name))} />
              </Show>
              <span title={skill.description}>{skill.name}</span>
            </div>}</For>
          </div>
          <div>
            <h4>User skills</h4><p>Your own and shared skills start off for this agent.</p>
            <For each={initial.skills.user}>{(skill) => <div class="agent-skill-row">
              <Switch label={skill.name} checked={selected().includes(skill.id)} disabled={saving()} onChange={() => setSelected((ids) => toggleSkill(ids, skill.id))} />
              <span title={skill.description}>{skill.name}</span>
            </div>}</For>
          </div>
        </section>
      </div>
    </div>
    <footer class="agent-settings-footer">
      <Show when={error()}><p class="agent-form-error" role="alert">{error()}</p></Show>
      <div class="agent-form-actions">
        <Button onClick={() => discard.request(reset)} disabled={!dirty() || saving()}>Discard</Button>
        <Button type="submit" variant="primary" disabled={saveDisabled()} loading={saving()} loadingLabel="Saving…">Save</Button>
      </div>
    </footer>
    <discard.Dialog />
  </form>;
}
