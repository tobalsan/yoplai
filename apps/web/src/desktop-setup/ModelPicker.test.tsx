// @vitest-environment jsdom
import { fireEvent, getByRole, queryByRole, within } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it } from "vitest";
import { ModelPicker } from "./ModelPicker";
import { modelKey, type Model } from "./api";

it("chooses the same GPT model from the ChatGPT and Pi CLI tabs", () => {
  const chatgpt: Model = {
    provider: "openai-codex", model: "gpt-6-astra", name: "GPT-6 Astra",
    source: "owned", credentialType: "oauth", default: true, ready: false, free: false,
  };
  const pi: Model = { ...chatgpt, source: "pi" };
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => {
    const [selected, setSelected] = createSignal(chatgpt);
    return <ModelPicker models={[chatgpt, pi]} selected={selected()} disabled={false}
      onSelect={(key) => setSelected(key === modelKey(pi) ? pi : chatgpt)} />;
  }, root);
  try {
    fireEvent.click(getByRole(root, "button", { name: /Model: GPT-6 Astra.*ChatGPT · Subscription/ }));
    const tabs = within(getByRole(root, "tablist", { name: "Model sources" }));
    expect(tabs.getByRole("tab", { name: "ChatGPT", selected: true })).toBeTruthy();
    expect(tabs.queryByRole("tab", { name: "Codex CLI" })).toBeNull();
    expect(queryByRole(root, "button", { name: "Sign out" })).toBeNull();
    fireEvent.click(tabs.getByRole("tab", { name: "Pi CLI" }));
    fireEvent.input(getByRole(root, "combobox", { name: "Search models" }), { target: { value: "haiku" } });
    expect(queryByRole(root, "option", { name: "GPT-6 Astra" })).toBeNull();
    fireEvent.input(getByRole(root, "combobox", { name: "Search models" }), { target: { value: "astra" } });
    fireEvent.click(getByRole(root, "option", { name: "GPT-6 Astra" }));
    expect(getByRole(root, "button", { name: /Model: GPT-6 Astra.*Pi CLI · ChatGPT subscription/ })).toBeTruthy();
  } finally {
    dispose();
    root.remove();
  }
});

it("replaces only the runtime's tab and keeps a saved login model in the trigger", () => {
  const legacy: Model = {
    provider: "anthropic", model: "willow-login", name: "Willow Login", source: "claude-code",
    credentialType: "oauth", default: true, ready: false, free: false,
  };
  const runtime: Model = { ...legacy, provider: "claude-code", model: "willow", name: "Willow CLI", runtime: "claude-code" };
  const codex: Model = { ...legacy, provider: "openai-codex", model: "reed", name: "Reed Login", source: "codex" };
  const root = document.body.appendChild(document.createElement("div"));
  const chosen: string[] = [];
  const dispose = render(() => <ModelPicker models={[legacy, runtime, codex]} selected={legacy} disabled={false}
    access={{
      data: { owned: [], external: [{ source: "claude-code", detected: true, enabled: true, denied: false, warningRequired: true, version: "9.0.0" }], attempts: [], apiKeyProviders: [] },
      open() {}, async signOut() {},
    }}
    onSelect={(key) => chosen.push(key)} />, root);
  try {
    const trigger = getByRole(root, "button", { name: /Model: Willow Login.*Claude Code/ });
    fireEvent.click(trigger);
    const claudeTab = getByRole(root, "tab", { name: "Claude Code", selected: true });
    expect(claudeTab.title).toBe("Claude Code");
    const panel = within(getByRole(root, "tabpanel", { name: "Claude Code" }));
    expect(panel.getByText("Local CLI · uses its own login")).toBeTruthy();
    expect(panel.queryByText("Anthropic terms")).toBeNull();
    expect(panel.queryByText("9.0.0")).toBeNull();
    expect(panel.queryByRole("option", { name: "Willow Login" })).toBeNull();
    expect(panel.getByRole("option", { name: /Willow CLI.*Local CLI/ })).toBeTruthy();
    fireEvent.click(getByRole(root, "tab", { name: "Codex CLI" }));
    expect(getByRole(root, "option", { name: "Reed Login" })).toBeTruthy();
    fireEvent.click(claudeTab);
    fireEvent.click(panel.getByRole("option", { name: /Willow CLI.*Local CLI/ }));
    expect(chosen).toEqual(['["claude-code","claude-code","willow","claude-code"]']);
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
    expect(trigger.querySelector(".model-source-image")?.getAttribute("style")).toContain(icon);
    fireEvent.click(trigger);
    const device = within(getByRole(root, "group", { name: "Device" }));
    expect(device.getAllByRole("tab")).toEqual([
      "Pi CLI", "Codex CLI", "Claude Code", "OpenCode CLI", "Grok CLI",
    ].map((name) => device.getByRole("tab", { name })));
    const grokTab = device.getByRole("tab", { name: "Grok CLI", selected: true });
    expect(grokTab.querySelector(".model-source-image")?.getAttribute("style")).toContain(icon);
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
    expect(antigravityTab.querySelector(".fa-terminal")).toBeTruthy();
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
