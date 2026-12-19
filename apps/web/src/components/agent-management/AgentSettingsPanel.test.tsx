// @vitest-environment jsdom
import { findByRole, fireEvent, getByRole, getByText, queryByRole, queryByText, waitFor } from "@testing-library/dom";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { resolveModelChoice, type Model } from "../../desktop-setup/api";
import { AgentSettingsPanel } from "./AgentSettingsPanel";

it("uses the shared picker and saves only the fallback provider and model", async () => {
  const model = { provider: "anthropic", model: "claude-haiku-5-5" };
  const row = { ...model, name: "Claude Haiku 5.5", credentialType: "oauth", default: true, free: false, ready: false } as const;
  // A fallback model cannot be a CLI runtime, so the CLI's row is in the list but its tab is not.
  const models: Model[] = [{ ...row, provider: "claude-code", model: "willow", name: "Willow CLI", source: "claude-code", runtime: "claude-code" }, { ...row, source: "owned" }];
  const authMode = "oauth";
  const patches: unknown[] = [];
  let fallbackModel: typeof model | null = null;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/agent-management/models") return Response.json({ models });
    if (path === "/api/agents/fixture/settings" && init?.method === "PATCH") {
      const patch = JSON.parse(String(init.body));
      patches.push(patch);
      fallbackModel = patch.fallbackModel;
      return Response.json({ ok: true });
    }
    if (path === "/api/agents/fixture/settings") return Response.json({
      canEditAgent: true, name: "Fixture", fallbackModel, skills: { global: [], agent: [], user: [] },
    });
    return new Response(null, { status: 404 });
  });

  const root = document.body.appendChild(document.createElement("div"));
  const mount = () => render(() => <AgentSettingsPanel agent={{ id: "fixture", name: "Fixture", authMode }}
    onDirty={() => {}} onSaving={() => {}} onAgentChanged={() => {}} />, root);
  let dispose = mount();
  try {
    fireEvent.click(await findByRole(root, "switch", { name: "Use a fallback model" }));
    const trigger = await findByRole(root, "button", { name: /^Fallback model:/ }) as HTMLButtonElement;
    await waitFor(() => expect(trigger.disabled).toBe(false));
    fireEvent.click(trigger);
    expect(queryByRole(root, "tab", { name: "Claude Code" })).toBeNull();
    fireEvent.click(getByRole(root, "tab", { name: "Claude" }));
    const search = getByRole(root, "combobox", { name: "Search models" });
    fireEvent.input(search, { target: { value: "haiku" } });
    fireEvent.click(getByRole(root, "option", { name: "Claude Haiku 5.5" }));
    const chosen = () => getByRole(root, "button", { name: /Fallback model: Claude Haiku 5\.5.*Claude · Subscription/ });
    expect(chosen()).toBe(trigger);
    fireEvent.click(getByRole(root, "button", { name: "Save" }));
    await waitFor(() => expect(patches).toEqual([{ fallbackModel: model }]));
    expect(chosen()).toBe(trigger);

    dispose();
    dispose = mount();
    const resolved = resolveModelChoice(models, model, authMode);
    expect(resolved?.source).toBe("owned");
    await findByRole(root, "button", { name: /Fallback model: Claude Haiku 5\.5.*Claude · Subscription/ });
    fireEvent.click(getByRole(root, "switch", { name: "Use a fallback model" }));
    fireEvent.click(getByRole(root, "button", { name: "Save" }));
    await waitFor(() => expect(patches).toEqual([{ fallbackModel: model }, { fallbackModel: null }]));
  } finally {
    dispose();
    root.remove();
    vi.unstubAllGlobals();
  }
});

it("preserves a choice saved without a source until the user picks a source for the same model", async () => {
  const model = { provider: "anthropic", model: "claude-haiku-5-5" };
  const row = { ...model, name: "Claude Haiku 5.5", credentialType: "oauth", default: true, free: false, ready: false };
  const patches: unknown[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/agent-management/models") return Response.json({ models: [{ ...row, source: "owned" }] });
    if (path === "/api/agents/fixture/settings" && init?.method === "PATCH") {
      patches.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    if (path === "/api/agents/fixture/settings") return Response.json({
      canEditAgent: true, name: "Fixture", model, skills: { global: [], agent: [], user: [] },
    });
    return new Response(null, { status: 404 });
  });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <AgentSettingsPanel agent={{ id: "fixture", name: "Fixture", authMode: "oauth" }}
    onDirty={() => {}} onSaving={() => {}} onAgentChanged={() => {}} />, root);
  try {
    const trigger = await findByRole(root, "button", { name: /Model: Claude Haiku 5\.5.*Claude · Subscription/ }) as HTMLButtonElement;
    const save = getByRole(root, "button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(trigger);
    fireEvent.click(getByRole(root, "tab", { name: "Claude" }));
    fireEvent.click(getByRole(root, "option", { name: "Claude Haiku 5.5" }));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(patches).toEqual([{ model: { ...model, source: "owned" } }]));
  } finally {
    dispose();
    root.remove();
    vi.unstubAllGlobals();
  }
});

it("shows a saved removed-login choice as Unavailable and lets it be re-picked from the CLI while clearing the fallback", async () => {
  const identity = { provider: "opencode", model: "marigold", source: "opencode" } as const;
  const runtime: Model = { provider: "opencode", model: "marigold", name: "Marigold CLI", source: "opencode", runtime: "opencode", credentialType: "oauth", default: true, ready: false, free: false };
  const owned: Model = { ...runtime, provider: "orchid", model: "tulip", source: "owned", runtime: undefined, name: "Tulip", credentialType: "api_key" };
  const patches: unknown[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/agent-management/models") return Response.json({ models: [runtime, owned] });
    if (path === "/api/agents/fixture/settings" && init?.method === "PATCH") {
      patches.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    if (path === "/api/agents/fixture/settings") return Response.json({
      canEditAgent: true, name: "Fixture", skills: { global: [], agent: [], user: [] },
      model: patches.length ? { provider: "opencode", model: "marigold", runtime: "opencode" } : identity,
      fallbackModel: patches.length ? null : { provider: "orchid", model: "tulip" },
    });
    return new Response(null, { status: 404 });
  });
  const root = document.body.appendChild(document.createElement("div"));
  const mount = () => render(() => <AgentSettingsPanel agent={{ id: "fixture", name: "Fixture", authMode: "api_key" }}
    onDirty={() => {}} onSaving={() => {}} onAgentChanged={() => {}} />, root);
  let dispose = mount();
  try {
    const main = await findByRole(root, "button", { name: /Model: marigold.*OpenCode CLI · Unavailable/ });
    fireEvent.click(main);
    fireEvent.click(getByRole(root, "option", { name: /Marigold CLI.*Local CLI/ }));
    expect(queryByRole(root, "button", { name: /^Fallback model:/ })).toBeNull();
    const toggle = getByRole(root, "switch", { name: "Use a fallback model" }) as HTMLButtonElement;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(true);
    fireEvent.click(getByRole(root, "button", { name: "Save" }));
    await waitFor(() => expect(patches).toEqual([{ model: { ...identity, runtime: "opencode" }, fallbackModel: null }]));

    dispose();
    dispose = mount();
    await findByRole(root, "button", { name: /Model: Marigold CLI.*OpenCode CLI · Local CLI/ });
    expect((getByRole(root, "switch", { name: "Use a fallback model" }) as HTMLButtonElement).disabled).toBe(true);
  } finally {
    dispose();
    root.remove();
    vi.unstubAllGlobals();
  }
});

it("notes which Pi-only settings pause on a CLI model, and only for CLI models", async () => {
  const cli: Model = { provider: "opencode", model: "marigold", name: "Marigold CLI", source: "opencode", runtime: "opencode", credentialType: "oauth", default: true, ready: true, free: false };
  const owned: Model = { ...cli, provider: "orchid", model: "tulip", source: "owned", runtime: undefined, name: "Tulip", credentialType: "api_key" };
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/agent-management/models") return Response.json({ models: [cli, owned] });
    if (path === "/api/agents/fixture/settings") return Response.json({
      canEditAgent: true, name: "Fixture", skills: { global: [], agent: [], user: [] },
      model: { provider: "orchid", model: "tulip", source: "owned" }, piOnlySettings: ["codemode"],
    });
    return new Response(null, { status: 404 });
  });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <AgentSettingsPanel agent={{ id: "fixture", name: "Fixture", authMode: "api_key" }}
    onDirty={() => {}} onSaving={() => {}} onAgentChanged={() => {}} />, root);
  try {
    const picker = await findByRole(root, "button", { name: /Model: Tulip/ });
    expect(queryByText(root, /on Mage's built-in runtime/)).toBeNull();
    fireEvent.click(picker);
    fireEvent.click(getByRole(root, "tab", { name: /CLI/ }));
    fireEvent.click(getByRole(root, "option", { name: /Marigold CLI/ }));
    expect(getByText(root, /^Code mode only applies on Mage's built-in runtime\. It's kept/)).toBeTruthy();
    expect(queryByText(root, /Tool deferral/)).toBeNull();
    fireEvent.click(getByRole(root, "button", { name: /Model: Marigold CLI/ }));
    fireEvent.click(getByRole(root, "tab", { name: /owned|API|Your/i }));
    fireEvent.click(getByRole(root, "option", { name: /Tulip/ }));
    expect(queryByText(root, /on Mage's built-in runtime/)).toBeNull();
  } finally {
    dispose();
    root.remove();
    vi.unstubAllGlobals();
  }
});

it("chooses Reasoning with the keyboard and saves a new baseline in place", async () => {
  const patches: unknown[] = [];
  const onAgentChanged = vi.fn();
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/agent-management/models") return Response.json({ models: [] });
    if (init?.method === "PATCH") {
      patches.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    return Response.json({
      canEditAgent: true, name: "Fixture", skills: { global: [], agent: [], user: [] },
    });
  });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <AgentSettingsPanel agent={{ id: "fixture", name: "Fixture" }}
    onDirty={() => {}} onSaving={() => {}} onAgentChanged={onAgentChanged} />, root);
  try {
    const trigger = await findByRole(root, "button", { name: "Reasoning" });
    expect(trigger.textContent).toBe("Default");
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyDown(getByRole(root, "option", { name: "Default" }), { key: "ArrowDown" });
    const off = getByRole(root, "option", { name: "Off" });
    expect(document.activeElement).toBe(off);
    fireEvent.keyDown(off, { key: "Enter" });
    const save = getByRole<HTMLButtonElement>(root, "button", { name: "Save" });
    fireEvent.click(save);
    await waitFor(() => expect(onAgentChanged).toHaveBeenCalledOnce());
    expect(patches).toEqual([{ reasoning: "off" }]);
    expect(save.disabled).toBe(true);
    expect(getByRole<HTMLButtonElement>(root, "button", { name: "Discard" }).disabled).toBe(true);
    expect(getByRole(root, "button", { name: "Reasoning" })).toBe(trigger);
    expect(trigger.textContent).toBe("Off");
  } finally {
    dispose();
    root.remove();
    vi.unstubAllGlobals();
  }
});

it("opens the avatar editor and saves a different ribbon after shuffling", async () => {
  const patches: unknown[] = [];
  const initial = { shape: "kite", mood: "happy", color: "rose" };
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/agent-management/models") return Response.json({ models: [] });
    if (init?.method === "PATCH") {
      patches.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    return Response.json({
      canEditAgent: true, name: "Fixture", ribbonAvatars: true, ribbonAvatar: initial,
      skills: { global: [], agent: [], user: [] },
    });
  });
  const prototype = HTMLDialogElement.prototype;
  const showModal = Object.getOwnPropertyDescriptor(prototype, "showModal");
  const close = Object.getOwnPropertyDescriptor(prototype, "close");
  Object.defineProperties(prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <AgentSettingsPanel agent={{ id: "fixture", name: "Fixture" }}
    onDirty={() => {}} onSaving={() => {}} onAgentChanged={() => {}} />, root);
  try {
    const shuffle = await findByRole(root, "button", { name: "Shuffle face" });
    fireEvent.click(getByRole(root, "button", { name: "Customize avatar" }));
    const editor = getByRole(document.body, "dialog", { name: "Customize avatar" });
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(queryByRole(document.body, "dialog", { name: "Customize avatar" })).toBeNull();
    const preview = getByRole(root, "img", { name: "Avatar preview" });
    const original = preview.getAttribute("src");
    const save = getByRole<HTMLButtonElement>(root, "button", { name: "Save" });
    expect(save.disabled).toBe(true);
    fireEvent.click(shuffle);
    expect(preview.getAttribute("src")).not.toBe(original);
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(patches).toEqual([{ avatar: {
      shape: expect.any(String), mood: expect.any(String), color: expect.any(String),
    } }]));
    expect(patches).not.toEqual([{ avatar: initial }]);
  } finally {
    dispose();
    root.remove();
    if (showModal) Object.defineProperty(prototype, "showModal", showModal);
    else Reflect.deleteProperty(prototype, "showModal");
    if (close) Object.defineProperty(prototype, "close", close);
    else Reflect.deleteProperty(prototype, "close");
    vi.unstubAllGlobals();
  }
});

it("keeps a failed draft, then discards identity, fallback and personal skill edits in place", async () => {
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/agent-management/models") return Response.json({ models: [] });
    if (init?.method === "PATCH") return Response.json({ message: "Gateway is busy." }, { status: 503 });
    return Response.json({
      canEditAgent: true, name: "Fixture", fallbackModel: { provider: "orchid", model: "tulip" },
      skills: { global: [], agent: [], user: [{ id: "writing", name: "Writing", enabled: false }] },
    });
  });
  const root = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <AgentSettingsPanel agent={{ id: "fixture", name: "Fixture" }}
    onDirty={() => {}} onSaving={() => {}} onAgentChanged={() => {}} />, root);
  try {
    const name = await findByRole<HTMLInputElement>(root, "textbox", { name: "Name" });
    const skill = getByRole(root, "switch", { name: "Writing" });
    const fallback = getByRole(root, "switch", { name: "Use a fallback model" });
    const discard = getByRole<HTMLButtonElement>(root, "button", { name: "Discard" });
    fireEvent.input(name, { target: { value: "Draft name" } });
    fireEvent.click(skill);
    fireEvent.click(fallback);
    fireEvent.click(getByRole(root, "button", { name: "Save" }));
    expect((await findByRole(root, "alert")).textContent).toBe("Gateway is busy.");
    const expectDraft = () => {
      expect(name.value).toBe("Draft name");
      expect(skill.getAttribute("aria-checked")).toBe("true");
      expect(fallback.getAttribute("aria-checked")).toBe("false");
    };
    expectDraft();
    fireEvent.click(discard);
    const prompt = () => getByRole(document.body, "alertdialog", { name: "Discard unsaved changes?" });
    fireEvent.click(getByRole(prompt(), "button", { name: "Keep editing" }));
    expectDraft();
    fireEvent.click(discard);
    fireEvent.click(getByRole(prompt(), "button", { name: "Discard" }));
    expect(name.value).toBe("Fixture");
    expect(skill.getAttribute("aria-checked")).toBe("false");
    expect(fallback.getAttribute("aria-checked")).toBe("true");
    expect(queryByRole(root, "alert")).toBeNull();
    expect(discard.disabled).toBe(true);
  } finally {
    dispose();
    root.remove();
    vi.unstubAllGlobals();
  }
});
