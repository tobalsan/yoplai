import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import { useParams } from "@solidjs/router";
import {
  fetchAgentExtensions,
  patchAgentExtension,
  removeTeamExtensionCredentials,
  type ExtensionCatalogEntry,
} from "../api/extensions";
import { disconnectAgentConnection } from "../api/connections";
import {
  buildAutoFormFields,
  missingChannelSettings,
  REDACTED_SECRET_VALUE,
  splitAutoFormValues,
  type AutoFormField,
  type AutoFormValues,
} from "../lib/auto-form-schema";
import { CredentialScopeTabs, preferredScope, type ScopeStatus } from "../components/CredentialScopeTabs";

const CONFIGURED: ScopeStatus = { tone: "ok", label: "Configured" };
const NOT_SET_UP: ScopeStatus = { tone: "off", label: "Not set up" };

/**
 * Schema-driven auto-form renderer (ALG-355). Builds a per-agent config form
 * from an extension's config JSON-schema and `requiredSecrets`, then submits
 * through the extension write path: secrets become `$env:` refs in agent.yaml
 * with the value stored in the agent's `.env`, non-secrets are written verbatim
 * into agent.yaml, and the extension is enabled. Rendered inside the extension
 * details page (`/agents/:agentId/extensions/:extensionId`, also served at the
 * legacy `.../config` path), which owns the back link and heading and passes
 * the catalog entry it already loaded.
 */
function WarningIcon() {
  return (
    <svg class="ext-config-warning-icon" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M8.6 3.3a1.6 1.6 0 0 1 2.8 0l6.2 11.1a1.6 1.6 0 0 1-1.4 2.4H3.8a1.6 1.6 0 0 1-1.4-2.4Z" />
      <path d="M10 8v3.5M10 14.2v.1" />
    </svg>
  );
}

/** Lets the OAuth card save pending settings itself when Connect is clicked before Save. */
export type ConnectSettingsActions = {
  hasUnsaved: () => boolean;
  /** Saves the pending settings and returns the OAuth scopes the selected tab now needs. */
  save: () => Promise<string[]>;
};

export function ExtensionConfigForm(props: {
  entry: ExtensionCatalogEntry;
  /** Selected tab for OAuth extensions, which share the OAuth card's Just me / Whole team tabs. */
  scope?: "personal" | "team";
  singleUser?: boolean;
  /** Called with the catalog returned by each successful save. */
  onSaved?: (extensions: ExtensionCatalogEntry[]) => void;
  registerConnectActions?: (actions: ConnectSettingsActions) => void;
  /** Agent id when not rendered under an extension route (e.g. the connect prompt). */
  agentId?: string;
  /** Linked gateway that hosts the agent. Absent for a local agent. */
  gateway?: string;
  /** Only the requester's own credentials: no scope tabs and no remove action. */
  personalOnly?: boolean;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const routeParams = useParams<{ agentId: string; extensionId: string }>();
  // One form belongs to one gateway, agent, and extension. The parent mounts a new form when that identity
  // changes, so this form reads the identity once. Props that follow the route later must not retarget it.
  const params = { agentId: props.agentId ?? routeParams.agentId, extensionId: props.agentId ? props.entry.id : routeParams.extensionId };
  const gateway = props.gateway;
  // A request of a form that is gone must not change the page, the draft, or the parent catalog.
  let disposed = false;
  onCleanup(() => { disposed = true; });

  // Updated in place after saving, from the PATCH response.
  const [entry, setEntry] = createSignal<ExtensionCatalogEntry>(props.entry);
  createEffect(() => {
    if (props.entry.teamOnly) setEntry(props.entry);
  });

  const fields = createMemo(() => {
    const current = entry();
    if (!current) return [];
    return buildAutoFormFields(
      current.configJsonSchema,
      current.requiredSecrets,
      current.advancedConfigFields
    );
  });
  const baseFields = createMemo(() =>
    fields().filter((field) => !field.advanced)
  );
  const advancedFields = createMemo(() =>
    fields().filter((field) => field.advanced)
  );

  const [values, setValues] = createSignal<AutoFormValues>({});
  // What the selected tab currently has saved, to tell unsaved edits apart.
  const [savedValues, setSavedValues] = createSignal<AutoFormValues>({});
  const [advancedOpen, setAdvancedOpen] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const blocked = () => saving() || props.disabled === true;
  const reportSaving = (busy: boolean) => {
    setSaving(busy);
    props.onBusyChange?.(busy);
  };
  const [error, setError] = createSignal<string | null>(null);
  const [saved, setSaved] = createSignal(false);
  const [tabScope, setCredentialScope] = createSignal<"personal" | "team">("team");
  const credentialScope = () => (props.personalOnly ? "personal" : props.singleUser ? "team" : props.scope ?? tabScope());
  // OAuth extensions without credential fields have no tabs of their own; the OAuth card owns them.
  const oauthScoped = () => !!entry().oauth && entry().personalSecretFields === undefined;
  let scopeInitialized = false;
  createEffect(() => {
    const current = entry();
    if (!current || scopeInitialized) return;
    scopeInitialized = true;
    if (current.personalSecretFields !== undefined) setCredentialScope(preferredScope(scopeStatus()));
  });

  const teamReadOnly = () => credentialScope() === "team" && entry().canConfigureTeam === false;
  const teamConfigured = () => {
    const current = entry();
    return !!current && fields().some((field) => field.secret && current.configValues[field.name] != null);
  };
  const scopeStatus = () => ({
    personal: entry()?.personalSecretFields?.length ? CONFIGURED : NOT_SET_UP,
    team: teamConfigured() ? CONFIGURED : NOT_SET_UP,
  });

  const personalTab = () => credentialScope() === "personal" && entry()?.personalSecretFields !== undefined;
  const hasCredentials = () => {
    const current = entry();
    if (!personalTab()) return teamConfigured();
    return !!current?.personalSecretFields?.length || Object.keys(current?.personalConfigValues ?? {}).length > 0;
  };

  const [confirmingRemove, setConfirmingRemove] = createSignal(false);
  const singleApiKey = () => fields().length === 1 && fields()[0]?.secret;
  const removeQuestion = () => {
    if (props.singleUser) {
      return singleApiKey() ? "Remove the API key saved on this agent?" : "Remove the credentials saved on this agent?";
    }
    return personalTab()
      ? "Remove your personal credentials? Your requests will use the team credentials, if any."
      : "Remove the team credentials? Everyone without personal credentials loses access until they are set up again.";
  };

  const removeCredentials = async () => {
    const personal = personalTab();
    setConfirmingRemove(false);
    if (blocked()) return;
    reportSaving(true);
    setError(null);
    setSaved(false);
    try {
      let updated: ExtensionCatalogEntry[];
      if (personal) {
        await disconnectAgentConnection(params.agentId, "extension", params.extensionId, gateway);
        // A form that is gone starts no catalog read.
        if (disposed) return;
        updated = await fetchAgentExtensions(params.agentId, gateway);
      } else {
        updated = await removeTeamExtensionCredentials(params.agentId, params.extensionId, gateway);
      }
      if (disposed) return;
      const refreshed = updated.find((extension) => extension.id === params.extensionId);
      if (refreshed) setEntry(refreshed);
      props.onSaved?.(updated);
    } catch (cause) {
      if (!disposed) setError(cause instanceof Error ? cause.message : "Failed to remove credentials.");
    } finally {
      if (!disposed) reportSaving(false);
    }
  };

  // OAuth settings that are all checkboxes save as soon as they are toggled, in the OAuth card.
  const autoSave = () => oauthScoped() && fields().every((field) => field.type === "boolean");

  const setValue = (name: string, value: string | number | boolean) => {
    setValues((prev) => ({ ...prev, [name]: value }));
    setSaved(false);
    if (autoSave()) void submit().catch((cause) => setError(cause instanceof Error ? cause.message : "Failed to save configuration."));
  };

  // Team setting values: the baseline personal overrides are compared against.
  const teamValues = createMemo(() => {
    const current = entry();
    const team: AutoFormValues = {};
    for (const field of fields()) {
      const value = current?.configValues[field.name];
      if (field.defaultBoolean !== undefined) team[field.name] = field.defaultBoolean;
      if (!field.secret && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) {
        team[field.name] = value;
      }
    }
    return team;
  });

  createEffect(() => {
    const current = entry();
    if (!current) return;
    const next: AutoFormValues = {};
    for (const field of fields()) {
      const value = oauthScoped() && credentialScope() === "personal" && field.type === "boolean"
        ? current.personalConfigValues?.[field.name] === true
        : credentialScope() === "personal"
        ? current.personalConfigValues?.[field.name] ?? current.configValues[field.name]
        : current.configValues[field.name];
      if (field.secret) {
        if (credentialScope() === "personal" ? current.personalSecretFields?.includes(field.name) : value !== undefined && value !== null) {
          next[field.name] = REDACTED_SECRET_VALUE;
        }
        continue;
      }
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        next[field.name] = value;
      } else if (field.defaultBoolean !== undefined) {
        next[field.name] = field.defaultBoolean;
      }
    }
    setValues(next);
    setSavedValues(next);
  });

  const renderField = (field: AutoFormField) => (
    <div class="ext-config-field" classList={{ "ext-config-field-boolean": field.type === "boolean" }}>
      <Show when={field.type !== "boolean"}>
        <label class="ext-config-label" for={`ext-field-${field.name}`}>
          {field.label}
          <Show when={field.required}>
            <span class="ext-config-req"> *</span>
          </Show>
        </label>
      </Show>
      <Show when={field.type === "boolean"}>
        <label class="ext-config-checkbox-label">
          <input
            id={`ext-field-${field.name}`}
          type="checkbox"
          disabled={blocked() || teamReadOnly()}
            checked={Boolean(values()[field.name])}
            onChange={(e) => setValue(field.name, e.currentTarget.checked)}
          />
          {field.label}
        </label>
      </Show>
      <Show when={field.type === "secret"}>
        <input
          id={`ext-field-${field.name}`}
          class="ext-config-input"
          type="password"
          disabled={blocked() || teamReadOnly()}
          autocomplete="off"
          value={String(values()[field.name] ?? "")}
          onInput={(e) => setValue(field.name, e.currentTarget.value)}
        />
      </Show>
      <Show when={field.type === "number"}>
        <input
          id={`ext-field-${field.name}`}
          class="ext-config-input"
          type="number"
          disabled={blocked() || teamReadOnly()}
          value={String(values()[field.name] ?? "")}
          onInput={(e) => setValue(field.name, e.currentTarget.value)}
        />
      </Show>
      <Show when={field.type === "text"}>
        <input
          id={`ext-field-${field.name}`}
          class="ext-config-input"
          type="text"
          disabled={blocked() || teamReadOnly()}
          value={String(values()[field.name] ?? "")}
          onInput={(e) => setValue(field.name, e.currentTarget.value)}
        />
      </Show>
      <Show when={!props.singleUser && field.secret && entry()?.personalSecretFields === undefined}>
        <span class="ext-config-hint">Shared with the whole team.</span>
      </Show>
      <Show when={field.description}>
        {(text) => <span class="ext-config-hint">{text()}</span>}
      </Show>
    </div>
  );

  /** Validates and saves the form; returns the refreshed catalog entry. Throws with a user-facing message. */
  const submit = async (): Promise<ExtensionCatalogEntry | undefined> => {
    const current = entry();
    if (!current || teamReadOnly() || (current.teamOnly && blocked())) return undefined;

    const formFields = fields();
    // Guard required fields client-side so a blank required secret doesn't
    // silently submit an empty patch. (The server also re-validates.)
    const missing = formFields.filter((field) => {
      if (credentialScope() === "team" && current.personalSecretFields !== undefined && field.secret) return false;
      if (!field.required) return false;
      const value = values()[field.name];
      if (field.type === "boolean") return false;
      return value === undefined || value === "" || value === null;
    });
    if (missing.length > 0) {
      throw new Error(`Fill in required field: ${missing.map((f) => f.label).join(", ")}`);
    }

    reportSaving(true);
    setError(null);
    setSaved(false);
    try {
      const { config: submitted, secrets } = splitAutoFormValues(formFields, values());
      // Send only settings that differ from the team: keeps `$env:` refs intact, and
      // personal fields left at the team value keep following it. Personal OAuth
      // submits all settings except env references, which the personal route refuses.
      const team = splitAutoFormValues(formFields, teamValues()).config;
      const personalOAuth = oauthScoped() && credentialScope() === "personal";
      const config = Object.fromEntries(Object.entries(submitted).filter(([name, value]) =>
        personalOAuth ? !(typeof value === "string" && value.startsWith("$env:")) : team[name] !== value
      ));
      if (credentialScope() === "team") {
        for (const field of formFields) {
          if ((field.type === "text" || field.type === "number") && values()[field.name] === "" && Object.hasOwn(team, field.name)) {
            config[field.name] = "";
          }
        }
      }
      const updated = await patchAgentExtension(params.agentId, params.extensionId, {
        ...(current.personalSecretFields !== undefined || oauthScoped() ? { credentialScope: credentialScope() } : {}),
        ...(credentialScope() === "team" ? { enabled: true } : {}),
        config,
        secrets,
      }, gateway);
      if (disposed) return undefined;
      const refreshed = updated.find((extension) => extension.id === params.extensionId);
      // Always refresh, so the team baseline follows the saved state.
      if (refreshed) setEntry(refreshed);
      props.onSaved?.(updated);
      setValues((previous) => Object.fromEntries(Object.entries(previous).map(([name, value]) => [name, value !== "" && formFields.some((field) => field.name === name && field.secret) ? REDACTED_SECRET_VALUE : value])));
      setSavedValues(values());
      setSaved(true);
      return refreshed;
    } finally {
      if (!disposed) reportSaving(false);
    }
  };

  const handleSubmit = async (event: Event) => {
    event.preventDefault();
    if (blocked()) return;
    try {
      await submit();
    } catch (cause) {
      if (!disposed) setError(
        cause instanceof Error ? cause.message : "Failed to save configuration."
      );
    }
  };

  // Editable settings the selected tab has not saved yet.
  const hasUnsaved = () => !teamReadOnly() && fields().some((field) =>
    !field.secret && (field.type === "boolean"
      ? Boolean(values()[field.name]) !== Boolean(savedValues()[field.name])
      : values()[field.name] !== savedValues()[field.name]));
  props.registerConnectActions?.({
    hasUnsaved,
    save: async () => {
      // Capture the tab before awaiting: the user may switch tabs while saving.
      const scope = credentialScope();
      const refreshed = await submit();
      const oauth = refreshed?.oauth;
      return (scope === "personal" ? oauth?.personalScopes ?? oauth?.scopes : oauth?.scopes) ?? [];
    },
  });

  const formBody = () => (
    <>
    <Show when={!teamReadOnly() || teamConfigured() || !!entry().oauth || !fields().some((field) => field.secret)}>
    <For each={baseFields()}>{renderField}</For>

    <Show when={advancedFields().length > 0}>
      <div class="ext-config-advanced">
        <button
          type="button"
          class="ext-config-advanced-toggle"
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          {advancedOpen()
            ? "Hide advanced settings"
            : "See advanced settings"}
        </button>
        <Show when={advancedOpen()}>
          <div class="ext-config-advanced-fields">
            <p class="ext-config-advanced-note">
              These are advanced settings and should only be
              edited if you know exactly what you're doing.
            </p>
            <For each={advancedFields()}>{renderField}</For>
          </div>
        </Show>
      </div>
    </Show>

    </Show>
    <Show when={!teamReadOnly()}>
    <Show when={confirmingRemove() && hasCredentials()}>
      <div class="ext-config-remove-confirm" role="alertdialog" aria-label="Confirm removing credentials">
        <WarningIcon />
        <p>{removeQuestion()}</p>
        <div class="ext-config-remove-confirm-actions">
          <button type="button" class="ext-config-remove-cancel" onClick={() => setConfirmingRemove(false)}>
            Cancel
          </button>
          <button type="button" class="ext-config-remove-confirm-button" disabled={blocked()} onClick={() => void removeCredentials()}>
            Remove
          </button>
        </div>
      </div>
    </Show>
    <div class="ext-config-actions">
      <Show when={!props.personalOnly && hasCredentials() && !confirmingRemove()}>
        <button
          type="button"
          class="ext-config-remove"
          disabled={blocked()}
          onClick={() => setConfirmingRemove(true)}
        >
          <WarningIcon />
          {props.singleUser
            ? singleApiKey() ? "Remove API key" : "Remove credentials"
            : personalTab() ? "Remove my credentials" : "Remove team credentials"}
        </button>
      </Show>
      <Show when={saved()}>
        <span class={entry().teamOnly && !entry().configured ? "ext-config-hint" : "ext-config-saved"}>
          {entry().teamOnly && !entry().configured ? "Saved" : "Saved ✓"}
        </span>
      </Show>
      <Show when={!autoSave()}>
        <button
          type="submit"
          class="ext-config-save"
          disabled={blocked()}
        >
          {saving() ? "Saving…" : "Save configuration"}
        </button>
      </Show>
    </div>
    </Show>
    <Show when={!props.singleUser && teamReadOnly() && (entry().oauth || entry().personalSecretFields === undefined)}>
      <p class="ext-config-scope-note">These settings are managed by an admin.</p>
    </Show>
    <Show when={error()}>
      {(message) => (
        <p class="ext-config-form-error">{message()}</p>
      )}
    </Show>
    </>
  );

  return (
    <>
      <div class="ext-config">
        <Show when={entry()}>
          {(ext) => (
            <>
              <Show when={ext().teamOnly && ext().enabled && !ext().configured}>
                <p class="ext-config-channel-status" role="status">{missingChannelSettings(ext())}</p>
              </Show>
              <Show when={ext().managedAtRoot}>
                <p class="ext-config-scope-note">Configured in agent.yaml</p>
              </Show>
              <Show when={!ext().managedAtRoot && fields().length > 0}>
                <form class="ext-config-form" classList={{ "ext-config-panel": ext().personalSecretFields === undefined && !ext().oauth }} onSubmit={handleSubmit}>
                  <Show when={props.personalOnly}>
                    <p class="ext-config-scope-note">Your own credentials, stored encrypted and used only for your requests.</p>
                    {formBody()}
                  </Show>
                  <Show when={!props.personalOnly && ext().personalSecretFields !== undefined} fallback={props.personalOnly ? null : formBody()}>
                    <CredentialScopeTabs
                      value={credentialScope()}
                      hidePersonal={props.singleUser}
                      teamLocked={!ext().canConfigureTeam}
                      status={scopeStatus()}
                      disabled={blocked()}
                      onChange={(next) => { setCredentialScope(next); setSaved(false); setError(null); setConfirmingRemove(false); }}
                    >
                      <Show when={!props.singleUser}>
                        <p class="ext-config-scope-note">
                          {credentialScope() === "personal"
                            ? "Your own credentials and settings, stored encrypted and used only for your requests. Fields left at the team value keep following it."
                            : teamReadOnly()
                              ? teamConfigured()
                                ? "Whole team credentials are managed by an admin. They are used when you have no credentials of your own."
                                : "Whole team credentials are not set up. An admin must configure them."
                              : "Shared with everyone on this agent who has no credentials of their own."}
                        </p>
                      </Show>
                      {formBody()}
                    </CredentialScopeTabs>
                  </Show>
                </form>
              </Show>
            </>
          )}
        </Show>
      </div>

      <style>{`
        .ext-config-form {
          display: flex;
          flex-direction: column;
          gap: 16px;
        }
        .ext-config-panel {
          margin-top: 16px;
          padding: 20px;
          border: 1px solid var(--line-control);
          border-radius: 14px;
          background: var(--surface);
        }
        .ext-config-form .cred-tabs-panel {
          display: flex;
          flex-direction: column;
          gap: 16px;
        }
        .ext-config-channel-status {
          margin: 12px 0 0;
          color: var(--ink-muted);
          font-size: 13px;
          line-height: 1.5;
        }
        .ext-config-scope-note {
          margin: 0;
          font-size: 13px;
          line-height: 1.5;
          color: var(--ink-muted);
        }
        .ext-config-field {
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        .ext-config-label {
          font-size: 14px;
          font-weight: 600;
          color: var(--ink);
        }
        .ext-config-req {
          color: var(--danger);
        }
        .ext-config-input {
          padding: 8px 10px;
          border-radius: 6px;
          border: 1px solid var(--line-control);
          background: var(--raised);
          color: var(--ink);
          font-size: 14px;
        }
        .ext-config-checkbox-label {
          display: flex;
          align-items: center;
          gap: 10px;
          cursor: pointer;
          font-size: 14px;
          font-weight: 600;
          color: var(--ink);
        }
        .ext-config-checkbox-label input {
          width: 16px;
          height: 16px;
          margin: 0;
          accent-color: var(--ink);
        }
        .ext-config-hint {
          font-size: 12px;
          color: var(--ink-faint);
        }
        .ext-config-field-boolean .ext-config-hint {
          padding-left: 26px;
          line-height: 1.5;
        }
        .ext-config-advanced {
          display: flex;
          flex-direction: column;
          gap: 12px;
        }
        .ext-config-advanced-toggle {
          align-self: flex-start;
          padding: 0;
          border: 0;
          background: transparent;
          color: var(--ink);
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
        }
        .ext-config-advanced-fields {
          display: flex;
          flex-direction: column;
          gap: 16px;
        }
        .ext-config-advanced-note {
          margin: 0;
          font-size: 13px;
          color: var(--danger);
        }
        .ext-config-actions {
          display: flex;
          align-items: center;
          gap: 12px;
          margin-top: 4px;
        }
        .ext-config-save {
          margin-left: auto;
          padding: 8px 16px;
          border-radius: 6px;
          border: none;
          background: var(--ink);
          color: var(--on-ink);
          font-size: 14px;
          font-weight: 500;
          cursor: pointer;
        }
        .ext-config-save:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }
        .ext-config-remove {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 0;
          border: 0;
          background: none;
          color: var(--danger);
          font: inherit;
          font-size: 13px;
          font-weight: 500;
          cursor: pointer;
        }
        .ext-config-remove:hover:not(:disabled) { text-decoration: underline; text-underline-offset: 3px; }
        .ext-config-remove:focus-visible { outline: 2px solid color-mix(in srgb, var(--danger) 50%, transparent); outline-offset: 3px; border-radius: 3px; }
        .ext-config-remove:disabled { opacity: 0.5; cursor: not-allowed; }
        .ext-config-warning-icon { width: 15px; height: 15px; flex: 0 0 auto; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
        .ext-config-remove-confirm {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 10px 12px;
          margin-top: 4px;
          padding: 12px 14px;
          border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
          border-radius: 10px;
          background: color-mix(in srgb, var(--danger) 6%, transparent);
          color: var(--danger);
        }
        .ext-config-remove-confirm p { flex: 1 1 260px; margin: 0; color: var(--ink); font-size: 13px; line-height: 1.45; }
        .ext-config-remove-confirm-actions { display: flex; gap: 8px; margin-left: auto; }
        .ext-config-remove-cancel, .ext-config-remove-confirm-button {
          padding: 6px 12px; border-radius: 6px; font: inherit; font-size: 13px; font-weight: 500; cursor: pointer;
        }
        .ext-config-remove-cancel { border: 1px solid var(--line-control); background: var(--surface); color: var(--ink); }
        .ext-config-remove-confirm-button { border: 1px solid var(--danger); background: var(--danger); color: var(--on-danger); }
        .ext-config-remove-confirm-button:disabled { opacity: 0.5; cursor: not-allowed; }
        .ext-config-saved {
          margin-left: auto;
          font-size: 13px;
          color: var(--success);
          font-weight: 600;
        }
        .ext-config-saved + .ext-config-save { margin-left: 0; }
        .ext-config-form-error {
          font-size: 13px;
          color: var(--danger);
          margin: 0;
        }
      `}</style>
    </>
  );
}
