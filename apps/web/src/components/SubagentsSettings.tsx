import { For, Index, Show, createResource, createSignal, createUniqueId } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { ManagementMode } from "../api/agent-management";
import type { GatewayName } from "../api/gateway";
import { fetchSubagentModels, fetchSubagentsSettings, removeSubagentProfile, saveBuiltinModels, type SubagentsSettingsData } from "../api/subagents-settings";
import { resolveModelChoice } from "../desktop-setup/api";
import { ModelSourceIcon } from "../desktop-setup/ModelSourceIcon";
import { reasoningLabel } from "./agent-management/ModelField";
import { cliTargets, profileModel, profileReasoning, SubagentProfileDialog } from "./SubagentProfileDialog";
import { providerBrand } from "../desktop-setup/ModelPicker";
import { ActionMenu } from "./ui/ActionMenu";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { Button } from "./ui/Button";
import "../pages/AccountSettingsSwitch.css";
import "./SubagentsSettings.css";

export function SubagentsSettings(props: { gateway?: GatewayName; place: string; embedded?: boolean; cliMode?: ManagementMode }) {
  let switchRevision = 0;
  const [settings, { mutate, refetch }] = createResource<SubagentsSettingsData>(async (): Promise<SubagentsSettingsData> => {
    const revision = switchRevision;
    const data = await fetchSubagentsSettings(props.gateway);
    // A profile refresh may have started before the latest switch write committed.
    if (revision !== switchRevision && settings.latest) return { ...data, builtinModels: settings.latest.builtinModels };
    return data;
  });
  const loaded = () => settings.error ? undefined : settings.latest;
  const [models, { refetch: refetchModels }] = createResource(
    () => loaded()?.available ? props.cliMode ?? "default" : false,
    () => fetchSubagentModels(props.gateway),
  );
  let addButton: HTMLButtonElement | undefined;
  const [removing, setRemoving] = createSignal<string>();
  const [removeError, setRemoveError] = createSignal("");
  const [editing, setEditing] = createSignal<string | null>();
  const profiles = () => loaded()?.profiles ?? [];
  const [switchPending, setSwitchPending] = createSignal<boolean>();
  const [switchError, setSwitchError] = createSignal(false);
  const builtinEnabled = () => switchPending() ?? loaded()?.builtinModels ?? true;
  const heading = () => props.embedded ? "h3" : "h2";
  const id = createUniqueId();

  async function toggleBuiltin() {
    if (switchPending() !== undefined) return;
    const enabled = !builtinEnabled();
    setSwitchPending(enabled);
    setSwitchError(false);
    try {
      await saveBuiltinModels(enabled, props.gateway);
      switchRevision += 1;
      mutate((current) => current && { ...current, builtinModels: enabled });
    } catch {
      setSwitchError(true);
    } finally {
      setSwitchPending(undefined);
    }
  }

  function profileSaved() {
    setEditing(undefined);
    void refetch();
  }

  async function remove(name: string) {
    setRemoveError("");
    try {
      await removeSubagentProfile(name, props.gateway);
      setRemoving(undefined);
      addButton?.focus();
      void refetch();
    } catch {
      setRemoveError("Couldn't remove the profile. Try again.");
    }
  }

  return <div class="subagents-settings" classList={{ "subagents-settings--embedded": props.embedded }}>
    <Show when={settings.state === "pending"}><p role="status">Loading subagent settings…</p></Show>
    <Show when={settings.error}>
      <p role="alert">Could not load subagent settings. <Button onClick={() => void refetch()}>Retry</Button></p>
    </Show>
    <Show when={loaded()?.available === false}>
      <p class="subagents-off">Subagents are off on {props.place}. Turn them on under <code>extensions.subagents</code> in <code>yoplai.json</code>.</p>
    </Show>
    <Show when={loaded()?.available && loaded()}>{(data) => <>
      <section class="subagents-section" aria-labelledby={`${id}-profiles`}>
        <div class="subagents-section-head">
          <div>
            <Dynamic component={heading()} id={`${id}-profiles`}>Profiles</Dynamic>
            <p>Models you name and describe. Agents see them first.</p>
          </div>
          <Button ref={addButton} icon="fa-solid fa-plus" onClick={() => setEditing(null)}>Add profile</Button>
        </div>
        <Show when={data().profiles.length} fallback={
          <div class="subagents-empty"><strong>No profiles yet</strong>
            A profile is a model you name and describe, like a careful reviewer on Codex. Agents pick it by name.
          </div>
        }>
          <ul class="subagents-list" role="list">
            <Index each={profiles()}>{(profile) => {
              const name = () => profile().name;
              const cli = () => profile().cli;
              const target = () => { const runner = cli(); return runner ? cliTargets[runner] : undefined; };
              const broken = () => { const runner = cli(); return runner && data().clis[runner] === "not-installed"; };
              const modelName = () => (models.error ? undefined : resolveModelChoice(models.latest ?? [], profileModel(profile()))?.name)
                ?? profile().model ?? "CLI default";
              const provider = () => target()?.label ?? providerBrand(profile().provider ?? "");
              return <li class="subagents-profile">
                <Show when={target()} fallback={<KeyTile />}>{(item) =>
                  <span data-cli={cli()} class="subagents-tile subagents-cli-tile" classList={{ "subagents-cli-tile--unavailable": !!broken() }}>
                    <ModelSourceIcon source={item().icon} />
                  </span>
                }</Show>
                <div class="subagents-profile-details">
                  <button type="button" class="subagents-profile-name" onClick={() => setEditing(name())}>{name() || "Unnamed profile"}</button>
                  <Show when={profile().description}>{(description) => <p class="subagents-profile-description">{description()}</p>}</Show>
                  <div class="subagents-profile-model">
                    <strong>{modelName()}</strong><span aria-hidden="true">·</span><span>{provider()}</span>
                    <Show when={profileReasoning(profile())}>{(level) => <><span aria-hidden="true">·</span><span>{reasoningLabel(level())} reasoning</span></>}</Show>
                  </div>
                </div>
                <div class="subagents-profile-actions">
                  <ActionMenu label={`Actions for ${name() || "unnamed profile"}`} class="subagents-profile-menu-trigger"
                    trigger={<i class="fa-solid fa-ellipsis" aria-hidden="true" />} items={[
                      { label: "Edit", icon: "fa-solid fa-pen", onSelect: () => setEditing(name()) },
                      { label: "Remove", icon: "fa-solid fa-trash-can", danger: true, onSelect: () => { setRemoveError(""); setRemoving(name()); } },
                    ]} />
                </div>
                <Show when={broken()}><p class="subagents-profile-problem">
                  <i class="fa-solid fa-circle-exclamation" aria-hidden="true" />
                  <span>{target()?.label} isn't installed on {props.place}. Runs with this profile fail.</span>
                </p></Show>
              </li>;
            }}</Index>
          </ul>
        </Show>
      </section>
      <section class="subagents-section" aria-labelledby={`${id}-builtins`}>
        <div class="subagents-section-head">
          <div>
            <Dynamic component={heading()} id={`${id}-builtins`}>Built-in models</Dynamic>
            <p>A fast and a strong model for each provider you have a key for, listed after your profiles. Agents can also search all your models.</p>
          </div>
          <div class="subagents-switch">
            <Show when={switchError()}>
              <span id={`${id}-switch-error`} class="subagents-switch-error" role="alert">
                <i class="fa-solid fa-circle-exclamation" aria-hidden="true" />Couldn't save. Try again.
              </span>
            </Show>
            <button type="button" class="account-settings-switch" role="switch" aria-checked={builtinEnabled()}
              aria-labelledby={`${id}-builtins`} aria-describedby={switchError() ? `${id}-switch-error` : undefined}
              aria-disabled={switchPending() !== undefined} onClick={() => void toggleBuiltin()}>
              <span aria-hidden="true" />
            </button>
          </div>
        </div>
        <Show when={builtinEnabled()} fallback={
          <Show when={data().profiles.length} fallback={
            <p class="subagents-warning" role="status">
              <i class="fa-solid fa-triangle-exclamation" aria-hidden="true" />
              Agents have no target to pick. Add a profile or turn built-in models on.
            </p>
          }><p class="subagents-off-note">Off. Agents see only your profiles.</p></Show>
        }>
          <Show when={data().builtin.length}>
            <ul class="subagents-list" role="list">
              <For each={data().builtin}>{(entry) => <li class="subagents-provider">
                <KeyTile />
                <div>
                  <strong>{providerBrand(entry.provider)}</strong>
                  <dl class="subagents-tiers">
                    <Show when={entry.fast}>{(fast) => <><dt>Fast</dt><dd>{fast().name}</dd></>}</Show>
                    <Show when={entry.strong}>{(strong) => <><dt>Strong</dt><dd>{strong().name}</dd></>}</Show>
                  </dl>
                </div>
              </li>}</For>
            </ul>
          </Show>
        </Show>
      </section>
      <p class="subagents-footer">Saved to <code>yoplai.json</code>. Changes apply to the next subagent run.</p>
      <Show when={removing() !== undefined}>
        <ConfirmDialog class="subagent-remove-dialog" title={`Remove ${removing() || "unnamed profile"}?`} description="Agents that call it get an error listing your other targets."
          confirmLabel="Remove" danger error={removeError()} onCancel={() => setRemoving(undefined)} onConfirm={() => remove(removing()!)} />
      </Show>
      <Show when={editing() !== undefined}>
        <SubagentProfileDialog profile={profiles().find((profile) => profile.name === editing())} names={profiles().map((profile) => profile.name)} place={props.place}
          gateway={props.gateway} models={models.error ? [] : models.latest ?? []} modelsLoading={models.loading} modelsError={!!models.error}
          retryModels={() => void refetchModels()} onClose={() => setEditing(undefined)} onSaved={profileSaved} />
      </Show>
    </>}</Show>
  </div>;
}

function KeyTile() {
  return <span class="subagents-tile" aria-hidden="true"><i class="fa-solid fa-key" /></span>;
}
