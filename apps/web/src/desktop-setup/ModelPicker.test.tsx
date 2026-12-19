// @vitest-environment jsdom
import { fireEvent, getByRole, queryByRole, within } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it } from "vitest";
import { ModelPicker } from "./ModelPicker";
import type { Model } from "./api";

const gptAstra: Model = {
  provider: "openai-codex", model: "gpt-6-astra", name: "GPT-6 Astra",
  source: "owned", credentialType: "oauth", default: true, ready: false, free: false,
};
const willow: Model = {
  provider: "claude-code", model: "willow", name: "Willow CLI", source: "claude-code", runtime: "claude-code",
  credentialType: "oauth", default: true, ready: false, free: false,
};

it("shows a Device tab only when its runtime has rows, never for a login row", () => {
  const loginOnly: Model = { ...gptAstra, source: "pi" };
  const root = document.body.appendChild(document.createElement("div"));
  const [models, setModels] = createSignal<Model[]>([gptAstra, loginOnly]);
  const dispose = render(() => <ModelPicker models={models()} selected={gptAstra} disabled={false} onSelect={() => undefined} />, root);
  try {
    fireEvent.click(getByRole(root, "button", { name: /Model: GPT-6 Astra.*ChatGPT · Subscription/ }));
    const tabs = within(getByRole(root, "tablist", { name: "Model sources" }));
    expect(tabs.getAllByRole("tab").map((tab) => tab.getAttribute("aria-label"))).toEqual(["ChatGPT"]);
    expect(queryByRole(root, "button", { name: "Sign out" })).toBeNull();
    setModels([gptAstra, loginOnly, willow]);
    expect(tabs.getAllByRole("tab").map((tab) => tab.getAttribute("aria-label"))).toEqual(["ChatGPT", "Claude Code"]);
    fireEvent.click(tabs.getByRole("tab", { name: "Claude Code" }));
    const panel = within(getByRole(root, "tabpanel", { name: "Claude Code" }));
    expect(panel.getByText("Local CLI · uses its own login")).toBeTruthy();
    expect(panel.queryByText("Anthropic terms")).toBeNull();
    expect(panel.getByRole("option", { name: /Willow CLI.*Local CLI/ })).toBeTruthy();
  } finally {
    dispose();
    root.remove();
  }
});

it("sends the runtime's choice from its Device tab", () => {
  const root = document.body.appendChild(document.createElement("div"));
  const chosen: string[] = [];
  const dispose = render(() => <ModelPicker models={[gptAstra, willow]} selected={gptAstra} disabled={false} onSelect={(key) => chosen.push(key)} />, root);
  try {
    fireEvent.click(getByRole(root, "button", { name: /Model: GPT-6 Astra/ }));
    fireEvent.click(getByRole(root, "tab", { name: "Claude Code" }));
    fireEvent.click(getByRole(root, "option", { name: /Willow CLI.*Local CLI/ }));
    expect(chosen).toEqual(['["claude-code","claude-code","willow","claude-code"]']);
  } finally {
    dispose();
    root.remove();
  }
});

it.each([
  { saved: { model: "willow-login", source: "claude-code" as const }, label: "Claude Code · Unavailable" },
  { saved: { model: "reed-login", source: "pi" as const }, label: "Pi CLI · Unavailable" },
  // A runtime hidden in onboarding is saved with its runtime id and no source.
  { saved: { model: "willow", runtime: "claude-code" }, label: "Claude Code · Unavailable" },
  { saved: { model: "kite", runtime: "pi-cli" }, label: "Pi CLI · Unavailable" },
  { saved: { model: "heron", runtime: "codex" }, label: "Codex CLI · Unavailable" },
])("names the tab of a saved $saved.model choice that has no row: $label", ({ saved, label }) => {
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <ModelPicker models={[gptAstra]} unavailable={saved} disabled={false} onSelect={() => undefined} />, root);
  try {
    const trigger = getByRole(root, "button", { name: new RegExp(`Model: ${saved.model}, ${label}`) });
    expect(trigger.querySelector(".model-source-icon svg")).toBeTruthy();
    expect(root.textContent).not.toContain("Source not set");
  } finally {
    dispose();
    root.remove();
  }
});

it("gives each extra CLI its own Device tab with its name and icon", () => {
  const icon = "data:image/svg+xml;base64,PHN2Zy8+";
  const grok: Model = {
    provider: "grok", model: "orchid", name: "Orchid", source: "cli", runtime: "grok", runtimeName: "Grok CLI", runtimeIcon: icon,
    credentialType: "oauth", default: true, ready: false, free: false,
  };
  const secondGrok: Model = { ...grok, model: "willow", name: "Willow" };
  const antigravity: Model = { ...grok, provider: "antigravity", runtime: "antigravity", runtimeName: "Antigravity", runtimeIcon: undefined, model: "aster", name: "Aster" };
  const root = document.body.appendChild(document.createElement("div"));
  const chosen: string[] = [];
  const [extraModels, setExtraModels] = createSignal([grok, secondGrok]);
  const dispose = render(() => <ModelPicker models={[
    { ...grok, source: "pi", provider: "pi-cli", runtime: "pi-cli", runtimeName: undefined, runtimeIcon: undefined },
    { ...grok, source: "codex", provider: "codex", runtime: "codex", runtimeName: undefined, runtimeIcon: undefined },
    { ...grok, source: "claude-code", provider: "claude-code", runtime: "claude-code", runtimeName: undefined, runtimeIcon: undefined },
    { ...grok, source: "opencode", provider: "opencode", runtime: "opencode", runtimeName: undefined, runtimeIcon: undefined },
    ...extraModels(),
  ]} selected={grok} disabled={false} onSelect={(key) => chosen.push(key)} />, root);
  try {
    const trigger = getByRole(root, "button", { name: /Model: Orchid, Grok CLI · Local CLI/ });
    expect(trigger.querySelector(".model-source-image img")?.getAttribute("src")).toBe(icon);
    fireEvent.click(trigger);
    const device = within(getByRole(root, "group", { name: "Device" }));
    expect(device.getAllByRole("tab")).toEqual([
      "Pi CLI", "Codex CLI", "Claude Code", "OpenCode CLI", "Grok CLI",
    ].map((name) => device.getByRole("tab", { name })));
    const grokTab = device.getByRole("tab", { name: "Grok CLI", selected: true });
    expect(grokTab.querySelector(".model-source-image img")?.getAttribute("src")).toBe(icon);
    const panel = within(getByRole(root, "tabpanel", { name: "Grok CLI" }));
    expect(panel.getByText("Local CLI · uses its own login")).toBeTruthy();
    expect(panel.getByRole("option", { name: /Orchid/, selected: true })).toBeTruthy();
    expect(panel.queryByRole("group", { name: "Grok" })).toBeNull();
    // A CLI added later gets its own tab, sorted by name; one without an icon shows the terminal glyph.
    setExtraModels([grok, secondGrok, antigravity]);
    expect(device.getAllByRole("tab").map((tab) => tab.getAttribute("aria-label"))).toEqual([
      "Pi CLI", "Codex CLI", "Claude Code", "OpenCode CLI", "Antigravity", "Grok CLI",
    ]);
    expect(panel.queryByRole("option", { name: /Aster/ })).toBeNull();
    const antigravityTab = device.getByRole("tab", { name: "Antigravity" });
    expect(antigravityTab.querySelector(".lucide-terminal")).toBeTruthy();
    fireEvent.click(antigravityTab);
    expect(within(getByRole(root, "tabpanel", { name: "Antigravity" })).getByRole("option", { name: /Aster/ })).toBeTruthy();
    fireEvent.click(device.getByRole("tab", { name: "Grok CLI" }));
    fireEvent.click(within(getByRole(root, "tabpanel", { name: "Grok CLI" })).getByRole("option", { name: /Willow/ }));
    expect(chosen).toEqual(['["cli","grok","willow","grok"]']);
  } finally {
    dispose();
    root.remove();
  }
});

it("shows a loading line, not the saved model's raw id, while the list loads", () => {
  const big: Model = {
    provider: "opencode", model: "opencode/big-pickle", name: "Big Pickle", source: "opencode", runtime: "opencode",
    credentialType: "oauth", default: true, ready: false, free: false,
  };
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => {
    const [models, setModels] = createSignal<Model[]>([]);
    const [loading, setLoading] = createSignal(true);
    (root as HTMLElement & { finish?: () => void }).finish = () => { setModels([big]); setLoading(false); };
    return <ModelPicker models={models()} selected={models()[0]} unavailable={{ model: big.model, source: big.source }}
      loading={loading()} disabled={false} onSelect={() => undefined} />;
  }, root);
  try {
    const trigger = getByRole(root, "button", { name: "Model: Loading models" });
    expect(trigger.hasAttribute("disabled")).toBe(true);
    expect(root.textContent).not.toContain("opencode/big-pickle");
    expect(root.textContent).not.toContain("Source not set");
    (root as HTMLElement & { finish?: () => void }).finish?.();
    expect(getByRole(root, "button", { name: /Model: Big Pickle, OpenCode CLI · Local CLI/ })).toBeTruthy();
  } finally {
    dispose();
    root.remove();
  }
});
