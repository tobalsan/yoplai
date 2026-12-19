import { fireEvent, getByRole, getByText, queryByRole, within } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it } from "vitest";
import { createPanelHost, PanelButtons, PanelSurface, type PanelDefinition } from "./PanelHost";

function mount(phone = false) {
  const root = document.createElement("div");
  document.body.append(root);
  const [dirty, setDirty] = createSignal(false);
  const memory = { id: "memory", label: "Memory", title: () => "What Pilot remembers", icon: () => null, content: () => "Remember to inspect the roof." };
  const settings = { id: "settings", label: "Settings", title: () => "Pilot settings", icon: () => null, content: () => <input aria-label="Agent name" />, dirty, attention: () => "Device disconnected" };
  const [panels, setPanels] = createSignal<PanelDefinition[]>([memory, settings]);
  const dispose = render(() => {
    const host = createPanelHost(panels);
    return <><PanelButtons host={host} phone={phone} /><PanelSurface host={host} phone={phone} /><host.Dialog /></>;
  }, root);
  return {
    root,
    setDirty,
    removeSettings: () => setPanels([memory]),
    dispose: () => { dispose(); root.remove(); },
  };
}

it("switches between panels, returns to the last panel from either shortcut, and closes removed panels", () => {
  const { root, removeSettings, dispose } = mount();
  try {
    const memory = getByRole(root, "button", { name: "Memory" });
    const settings = getByRole(root, "button", { name: "Settings, needs attention" });
    fireEvent.pointerOver(settings);
    expect(getByText(getByRole(document.body, "tooltip"), "Device disconnected")).toBeTruthy();
    fireEvent.pointerOut(settings);
    memory.click();
    expect(memory.getAttribute("aria-pressed")).toBe("true");
    settings.click();
    expect(memory.getAttribute("aria-pressed")).toBe("false");
    expect(queryByRole(root, "region", { name: "Memory" })).toBeNull();
    expect(settings.getAttribute("aria-pressed")).toBe("true");
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      fireEvent.keyDown(window, { key: ".", ...modifier });
      expect(queryByRole(root, "region", { name: "Settings" })).toBeNull();
      fireEvent.keyDown(window, { key: ".", ...modifier });
      expect(getByRole(root, "region", { name: "Settings" })).toBeTruthy();
    }
    removeSettings();
    expect(queryByRole(root, "region", { name: "Settings" })).toBeNull();
    fireEvent.keyDown(window, { key: ".", metaKey: true });
    expect(getByRole(root, "region", { name: "Memory" })).toBeTruthy();
  } finally { dispose(); }
});

it("keeps a dirty panel open until the user chooses Discard", () => {
  const { root, setDirty, dispose } = mount();
  try {
    const settings = getByRole(root, "button", { name: "Settings, needs attention" });
    const memory = getByRole(root, "button", { name: "Memory" });
    settings.click();
    setDirty(true);
    const dialog = () => within(getByRole(document.body, "alertdialog", { name: "Discard unsaved changes?" }));
    for (const attempt of [
      () => memory.click(),
      () => settings.click(),
      () => getByRole(root, "button", { name: "Close panel" }).click(),
      () => fireEvent.keyDown(getByRole(root, "textbox", { name: "Agent name" }), { key: "Escape" }),
      () => fireEvent.keyDown(window, { key: ".", ctrlKey: true }),
    ]) {
      attempt();
      dialog().getByRole("button", { name: "Keep editing" }).click();
      expect(getByRole(root, "region", { name: "Settings" })).toBeTruthy();
    }
    memory.click();
    dialog().getByRole("button", { name: "Discard" }).click();
    expect(getByRole(root, "region", { name: "Memory" })).toBeTruthy();
  } finally { dispose(); }
});

it("shows only registered phone tabs and aggregates their attention in the toolbar", () => {
  const { root, removeSettings, dispose } = mount(true);
  try {
    const tools = getByRole(root, "button", { name: "Agent tools, needs attention" });
    tools.click();
    expect(getByRole(root, "tab", { name: "Memory", selected: true })).toBeTruthy();
    const settings = getByRole(root, "tab", { name: "Settings" });
    settings.focus();
    settings.click();
    expect(getByRole(root, "tab", { name: "Settings", selected: true })).toBe(settings);
    expect(document.activeElement).toBe(settings);
    fireEvent.keyDown(settings, { key: "Escape" });
    expect(document.activeElement).toBe(tools);
    tools.click();
    removeSettings();
    getByRole(root, "button", { name: "Agent tools" }).click();
    expect(within(getByRole(root, "tablist")).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Memory"]);
  } finally { dispose(); }
});
