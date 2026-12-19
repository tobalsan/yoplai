import { Icon } from "../components/ui/Icon";
import { configuredPlatformName } from "../lib/capabilities";
import { For, Show, createMemo, createSignal, createUniqueId, type JSX } from "solid-js";
import type { ModelSource } from "@mage/shared/types";
import { SearchPicker } from "../components/SearchPicker";
import { Loading } from "../components/ui/Loading";
import { modelKey, type Access, type Model } from "./api";
import { ModelSourceIcon } from "./ModelSourceIcon";
import "./ModelPicker.css";

const rail = [
  { group: "platform", ids: ["chatgpt", "claude", "keys"] },
  { group: "Device", ids: ["pi", "codex", "claude-code", "opencode"] },
  { group: "", ids: ["environment"] },
] as const;
type FixedTab = typeof rail[number]["ids"][number];
// Each other CLI runtime gets its own Device tab, named `cli:<runtime id>`.
type Tab = FixedTab | `cli:${string}`;
const labels: Record<FixedTab | "cli", string> = {
  chatgpt: "ChatGPT", claude: "Claude", keys: "API keys", pi: "Pi CLI",
  codex: "Codex CLI", "claude-code": "Claude Code", opencode: "OpenCode CLI", cli: "Local CLI", environment: "Environment",
};
// A runtime id is its own tab, except Pi CLI, which uses the Pi tab.
const runtimeTab = (runtime: string): Tab => runtime === "pi-cli" ? "pi" : ["codex", "claude-code", "opencode"].includes(runtime) ? runtime as FixedTab : `cli:${runtime}`;
const isCliTab = (tab: string): tab is `cli:${string}` => tab.startsWith("cli:");
const brands = new Map(Object.entries({
  openai: "OpenAI", "openai-codex": "ChatGPT", openrouter: "OpenRouter", anthropic: "Anthropic",
  google: "Google", "google-vertex": "Google", deepseek: "DeepSeek", xai: "xAI", zai: "Z.ai",
  opencode: "OpenCode", "opencode-go": "OpenCode Go", "github-copilot": "GitHub Copilot", "amazon-bedrock": "Amazon Bedrock",
}));
export const providerBrand = (id: string) => brands.get(id) ?? id.replaceAll("-", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const searchText = (model: Model) => normalize(`${providerBrand(model.provider)} ${model.provider} ${model.name} ${model.model}`);
const matchesSearch = (text: string, tokens: string[]) => tokens.every((token) => text.includes(token) || text.replaceAll(" ", "").includes(token));

function tabFor(provider: string, source: ModelSource, credentialType: Model["credentialType"], runtime?: string): Tab | undefined {
  if (source === "cli") return runtime ? `cli:${runtime}` : undefined;
  // A Device tab exists only for a CLI runtime's rows. A login row for a removed source gets no tab.
  if (source === "pi" || source === "codex" || source === "claude-code" || source === "opencode") return runtime ? source : undefined;
  if (source !== "owned") return source;
  if (credentialType === "oauth" && provider === "openai-codex") return "chatgpt";
  if (credentialType === "oauth" && provider === "anthropic") return "claude";
  return "keys";
}

function displayName(model: Model) {
  const name = model.free ? model.name.replace(/\s+\(free\)$/i, "") : model.name;
  const prefix = `${providerBrand(model.provider)}: `;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function accountType(model: Model) {
  if (model.runtime) return "Local CLI";
  if (model.credentialType === "api_key") return "API key";
  if (model.source === "owned") return "Subscription";
  return `${model.provider === "anthropic" ? "Claude" : providerBrand(model.provider)} subscription`;
}

function ModelSummary(props: { name: string; detail?: string; tab?: string; icon?: string; model?: Model; fieldTrigger?: boolean }) {
  return <>
    <Show when={props.fieldTrigger} fallback={<Show when={props.tab}>{(tab) => <ModelSourceIcon source={tab()} image={props.icon} />}</Show>}>
      <Icon name="cpu" aria-hidden="true" />
    </Show>
    <span class="model-picker-name" title={props.name}>
      <strong>{props.name}</strong>
      <Show when={props.detail}><small>{props.detail}</small></Show>
    </span>
    <Show when={!props.fieldTrigger && props.model?.free}><span class="model-picker-tag">Free</span></Show>
    <Show when={!props.fieldTrigger && props.model?.ready}><span class="model-picker-ready" role="img" aria-label="Ready" title="Ready" /></Show>
  </>;
}

type AccessActions = {
  data: Access;
  open: (addKey?: boolean) => void;
  signOut: (provider: string) => Promise<void>;
};

export function ModelPicker(props: {
  label?: string;
  invalid?: boolean;
  describedBy?: string;
  preferBelow?: boolean;
  models: Model[];
  selected?: Model;
  unavailable?: { model: string; source?: ModelSource; runtime?: string };
  disabled: boolean;
  /** The model list is still being read. Until then, a saved model cannot be named. */
  loading?: boolean;
  fallback?: boolean;
  fieldTrigger?: boolean;
  access?: AccessActions;
  onSelect: (value: string) => void;
}) {
  const id = createUniqueId();
  const [requestedTab, setRequestedTab] = createSignal<Tab>();
  const [error, setError] = createSignal("");
  const [signingOut, setSigningOut] = createSignal(false);
  const selectedTab = () => props.selected && tabFor(props.selected.provider, props.selected.source, props.selected.credentialType, props.selected.runtime);
  const catalog = createMemo(() => props.models
    .filter((model) => !props.fallback || !model.runtime)
    .flatMap((model) => {
      const tab = tabFor(model.provider, model.source, model.credentialType, model.runtime);
      return tab ? [{ model, tab, text: searchText(model) }] : [];
    }));
  // Name and icon of each other CLI's tab, from its rows, in display-name order after the fixed Device tabs.
  const cliTabs = createMemo(() => {
    const found = new Map<`cli:${string}`, { name: string; icon?: string }>();
    for (const { model, tab } of catalog()) {
      if (isCliTab(tab) && !found.has(tab)) found.set(tab, { name: model.runtimeName ?? model.runtime ?? labels.cli, icon: model.runtimeIcon });
    }
    return new Map([...found].sort(([, a], [, b]) => a.name.localeCompare(b.name)));
  });
  const label = (tab: Tab) => isCliTab(tab) ? cliTabs().get(tab)?.name ?? labels.cli : labels[tab];
  const icon = (tab?: string) => tab && isCliTab(tab) ? cliTabs().get(tab)?.icon : undefined;
  const groupTabs = (group: string, ids: readonly Tab[]): Tab[] => group === "Device" ? [...ids, ...cliTabs().keys()] : [...ids];
  const owned = (tab: Tab) => props.access?.data.owned.filter(({ providerId, type }) =>
    tabFor(providerId, "owned", type === "oauth" ? "oauth" : "api_key") === tab) ?? [];
  const runtimeTabs = createMemo(() => new Set(props.models.filter((model) => model.runtime)
    .map((model) => tabFor(model.provider, model.source, model.credentialType, model.runtime))));
  const tabs = createMemo(() => rail.flatMap(({ group, ids }) => groupTabs(group, ids)).filter((tab) =>
    catalog().some((row) => row.tab === tab) || owned(tab).length > 0));
  const tab = createMemo(() => {
    const requested = requestedTab();
    return requested && tabs().includes(requested) ? requested : tabs()[0];
  });
  const tabModels = createMemo(() => catalog().filter((row) => row.tab === tab()));
  const detail = () => {
    const current = tab();
    if (current && runtimeTabs().has(current)) return "Local CLI · uses its own login";
    if (current === "chatgpt" || current === "claude") return props.access ? `Subscription · signed in with ${configuredPlatformName()}` : "Subscription";
    if (current === "keys" && props.access) {
      const count = owned("keys").filter(({ type }) => type === "api_key").length;
      if (count) return `${count} ${count === 1 ? "key" : "keys"} · added in ${configuredPlatformName()}`;
    }
    const types = [...new Set(tabModels().map(({ model }) => accountType(model)))];
    return types.join(" · ");
  };
  // The tab of a saved choice that has no row now: a hidden runtime has no source, a login source has no runtime.
  const unavailableTab = (): Tab | "owned" | "cli" | undefined => {
    const saved = props.unavailable;
    return saved?.runtime ? runtimeTab(saved.runtime) : saved?.source;
  };
  const selectedDetail = () => {
    const model = props.selected;
    const current = selectedTab();
    if (model && current) return `${current === "keys" ? providerBrand(model.provider) : label(current)} · ${accountType(model)}`;
    const saved = unavailableTab();
    return saved ? `${saved === "owned" ? configuredPlatformName() : saved === "cli" ? labels.cli : label(saved)} · Unavailable` : "Source not set";
  };
  const name = () => props.selected ? displayName(props.selected) : props.unavailable?.model;
  const summaryTab = (): string | undefined => selectedTab() ?? (unavailableTab() === "owned" ? "keys" : unavailableTab());
  const openTab = () => {
    setError("");
    const saved = summaryTab();
    setRequestedTab(selectedTab() ?? (saved && tabs().includes(saved as Tab) ? saved as Tab : undefined));
  };
  const signOut = async (provider: string) => {
    if (signingOut() || !props.access) return;
    setSigningOut(true);
    setError("");
    try { await props.access.signOut(provider); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Sign-out failed. Try again."); }
    finally { setSigningOut(false); }
  };
  const selectTab = (value: Tab, reset: () => void) => {
    setRequestedTab(value);
    reset();
  };
  const tabKey = (event: KeyboardEvent, value: Tab, reset: () => void) => {
    const items = tabs();
    const index = items.indexOf(value);
    const next = event.key === "Home" ? items[0] : event.key === "End" ? items.at(-1)
      : event.key === "ArrowDown" ? items[(index + 1) % items.length]
      : event.key === "ArrowUp" ? items[(index - 1 + items.length) % items.length] : undefined;
    if (!next) return;
    event.preventDefault();
    selectTab(next, reset);
    document.getElementById(`${id}-${next}`)?.focus();
  };
  const renderPanel = ({ search, results, reset, close }: { search: JSX.Element; results: JSX.Element; reset: () => void; close: () => void }) => <>
    <div class="model-picker-rail">
      <div role="tablist" aria-label="Model sources" aria-orientation="vertical">
        <For each={rail}>{({ group, ids }) => <Show when={groupTabs(group, ids).some((source) => tabs().includes(source))}>
          <div class="model-picker-rail-group" role={group ? "group" : "presentation"} aria-label={group === "platform" ? configuredPlatformName() : group || undefined}>
            <Show when={group}><span aria-hidden="true">{group === "platform" ? configuredPlatformName() : group}</span></Show>
            <For each={groupTabs(group, ids).filter((source) => tabs().includes(source))}>{(source) => <button type="button" role="tab" id={`${id}-${source}`}
              title={label(source)} aria-label={label(source)}
              aria-selected={tab() === source} aria-controls={`${id}-models`} tabindex={tab() === source ? 0 : -1}
              onClick={() => selectTab(source, reset)} onKeyDown={(event) => tabKey(event, source, reset)}>
              <ModelSourceIcon source={source} image={icon(source)} />
            </button>}</For>
          </div>
        </Show>}</For>
      </div>
      <Show when={props.access}><button type="button" class="model-picker-add" title="Add model access" aria-label="Add model access" onClick={() => { close(); props.access?.open(); }}>
        <Icon name="plus" aria-hidden="true" />
      </button></Show>
    </div>
    <div class="model-picker-pane" id={`${id}-models`} role={tab() ? "tabpanel" : undefined} aria-labelledby={tab() ? `${id}-${tab()}` : undefined}>
      <Show when={tab()}>{(current) => <>
        <header class="model-picker-header">
          <div>
            <div class="model-picker-heading"><strong>{label(current())}</strong>
              <Show when={current() === "claude"}><span class="model-picker-tag">Experimental</span></Show>
            </div>
            <Show when={detail()}><small>{detail()}</small></Show>
          </div>
          <Show when={current() === "chatgpt" || current() === "claude" ? owned(current())[0] : undefined}>{(credential) =>
            <button type="button" disabled={signingOut()} onClick={() => void signOut(credential().providerId)}>Sign out</button>
          }</Show>
          <Show when={current() === "keys" && props.access}><button type="button" onClick={() => { close(); props.access?.open(true); }}>Add a key</button></Show>
        </header>
      </>}</Show>
      <Show when={error()}><p class="model-picker-error" role="alert">{error()}</p></Show>
      {search}
      {results}
    </div>
  </>;

  // While the list loads, a saved model has no name or source yet: show the wait, not the raw id.
  const waiting = () => props.loading === true && !props.selected;
  return <SearchPicker label={props.label ?? "Model"} invalid={props.invalid} describedBy={props.describedBy} searchLabel="Search models" placeholder="Select a model" disabled={props.disabled || waiting()}
    selected={props.selected && modelKey(props.selected)}
    selectionLabel={waiting() ? "Loading models" : name() ? `${name()}, ${selectedDetail()}` : undefined}
    summary={waiting() ? <Loading class="model-picker-loading" label="Loading models" announce={false} />
      : name() ? <ModelSummary name={name()!} detail={selectedDetail()} tab={summaryTab()} icon={icon(summaryTab())} model={props.selected} fieldTrigger={props.fieldTrigger} /> : undefined}
    onOpen={openTab} onSelect={props.onSelect} panel={{ minWidth: props.preferBelow ? 0 : 380, preferBelow: props.preferBelow, class: "model-picker-panel", layout: renderPanel }}
    groups={(query) => {
      const tokens = normalize(query).split(" ").filter(Boolean);
      const visible = tabModels().filter((entry) => matchesSearch(entry.text, tokens));
      const byProvider = tab() === "keys" || new Set(tabModels().map(({ model }) => model.provider)).size > 1;
      const groups = new Map<string, Model[]>();
      for (const { model } of visible) {
        const provider = byProvider ? model.provider : "";
        const rows = groups.get(provider) ?? [];
        rows.push(model);
        groups.set(provider, rows);
      }
      return [...groups].map(([provider, models]) => ({
        id: provider, label: provider ? providerBrand(provider) : undefined,
        rows: models.map((model) => ({ id: modelKey(model), value: modelKey(model), content: <ModelSummary name={displayName(model)} detail={model.runtime ? accountType(model) : undefined} model={model} /> })),
      }));
    }} />;
}
