// @vitest-environment jsdom
import { fireEvent, findByRole, findByText, getByRole, getByLabelText, queryByText, within, waitFor } from "@testing-library/dom";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import type { SubagentsSettingsData } from "../api/subagents-settings";
import { SubagentsSettings } from "./SubagentsSettings";

// Rendered Settings with HTTP fixtures, approved by Pom on ALG-991.
const base = "/api/admin/subagents";
const initial: SubagentsSettingsData = {
  available: true, builtinModels: true, profiles: [],
  clis: {
    codex: "installed", claude: "not-installed", pi: "unknown",
    opencode: "unknown", antigravity: "unknown", grok: "unknown",
  },
  builtin: [{ provider: "anthropic", fast: { model: "haiku", name: "Claude Haiku" } }],
};
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function open(data: SubagentsSettingsData, write: (url: URL, init: RequestInit) => Response | Promise<Response>, models: object[] = [], read = () => Promise.resolve(Response.json(data))) {
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, location.origin);
    if (init?.method && init.method !== "GET") return write(url, init);
    if (url.pathname === base) return read();
    return Response.json({ models });
  });
  dispose = render(() => <SubagentsSettings place="this computer" />, document.body);
}

it("shows the built-in catalog and rolls back a failed save without blocking the rest of the settings", async () => {
  const pending = Promise.withResolvers<Response>();
  const writes: unknown[] = [];
  open(initial, (url, init) => {
    writes.push({ path: url.pathname, method: init.method, body: JSON.parse(String(init.body)) });
    return pending.promise;
  });
  const control = await findByRole(document.body, "switch", { name: "Built-in models" });
  expect(await findByText(document.body, "Claude Haiku")).toBeTruthy();
  expect(await findByText(document.body, "No profiles yet")).toBeTruthy();
  fireEvent.click(control);
  expect(control.getAttribute("aria-checked")).toBe("false");
  expect(getByRole(document.body, "status").textContent).toContain("Agents have no target to pick.");
  expect(getByRole<HTMLButtonElement>(document.body, "button", { name: "Add profile" }).disabled).toBe(false);
  pending.resolve(Response.json({ error: "fixture failure" }, { status: 500 }));
  expect(await findByText(document.body, "Couldn't save. Try again.")).toBeTruthy();
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(writes).toEqual([{ path: base + "/builtin-models", method: "PUT", body: { enabled: false } }]);
});

it("shows handwritten profiles and their unavailable CLI without showing the built-in catalog when disabled", async () => {
  open({ ...initial, builtinModels: false, profiles: [{ name: "reviewer", cli: "claude",
    description: "Careful review.", model: "opus", reasoning: "high", type: "legacy-review" }] }, () => Response.json({}));
  expect(await findByRole(document.body, "button", { name: "reviewer" })).toBeTruthy();
  expect(await findByText(document.body, "Careful review.")).toBeTruthy();
  expect(await findByText(document.body, "High reasoning")).toBeTruthy();
  expect(await findByText(document.body, "Claude Code isn't installed on this computer. Runs with this profile fail.")).toBeTruthy();
  expect(await findByText(document.body, "Off. Agents see only your profiles.")).toBeTruthy();
  expect(queryByText(document.body, "Claude Haiku")).toBeNull();
  expect(queryByText(document.body, "legacy-review")).toBeNull();
});

it("validates the profile form before saving a gateway model to Pi SDK", async () => {
  const data = { ...initial, profiles: [{ name: "reviewer", cli: "codex" as const }] };
  const writes: unknown[] = [];
  open(data, (url, init) => {
    const body = JSON.parse(String(init.body));
    writes.push({ path: url.pathname, method: init.method, body });
    data.profiles.push(body.profile);
    return Response.json({ ok: true });
  }, [{ provider: "anthropic", model: "haiku", name: "Claude Haiku", source: "owned", credentialType: "api_key" }]);

  fireEvent.click(await findByRole(document.body, "button", { name: "Add profile" }));
  const dialog = within(await findByRole(document.body, "dialog", { name: "Add profile" }));
  const name = dialog.getByLabelText("Name");
  const submit = dialog.getByRole("button", { name: "Add profile" });
  fireEvent.click(submit);
  expect(dialog.getByText("Give the profile a name.")).toBeTruthy();
  expect(dialog.getByText("Pick a model.")).toBeTruthy();
  const model = await dialog.findByRole("button", { name: "Model: Select a model" });
  expect(model.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(model.getAttribute("aria-describedby")!)?.textContent).toBe("Pick a model.");
  fireEvent.input(name, { target: { value: "bad name" } });
  fireEvent.click(submit);
  expect(dialog.getByText("Use letters, digits, - and _ only.")).toBeTruthy();
  fireEvent.input(name, { target: { value: "reviewer" } });
  fireEvent.click(submit);
  expect(dialog.getByText("A profile named reviewer already exists.")).toBeTruthy();
  expect(writes).toEqual([]);

  fireEvent.input(name, { target: { value: "scout" } });
  fireEvent.input(getByLabelText(document.body, "Description"), { target: { value: "Search the notes." } });
  fireEvent.click(model);
  fireEvent.click(dialog.getByRole("option", { name: /Claude Haiku/ }));
  fireEvent.click(submit);
  await waitFor(() => expect(writes).toEqual([{ path: base + "/profiles", method: "POST",
    body: { profile: { name: "scout", description: "Search the notes.", runtime: "pi-sdk", provider: "anthropic", model: "haiku" } } }]));
  expect(await findByRole(document.body, "button", { name: "scout" })).toBeTruthy();
});

it("preselects a saved CLI model and asks before removing the profile", async () => {
  const data = { ...initial, profiles: [{ name: "reviewer", cli: "codex" as const, model: "terra", thinking: "low" }] };
  const writes: string[] = [];
  open(data, (url, init) => {
    writes.push(`${init.method} ${url.pathname}${url.search}`);
    data.profiles = [];
    return Response.json({ ok: true });
  }, [{ provider: "codex", runtime: "codex", model: "terra", name: "GPT Terra", source: "codex" }]);
  fireEvent.click(await findByRole(document.body, "button", { name: "reviewer" }));
  const edit = within(await findByRole(document.body, "dialog", { name: "Edit profile" }));
  expect((edit.getByLabelText("Name") as HTMLInputElement).value).toBe("reviewer");
  fireEvent.click(await edit.findByRole("button", { name: /Model: GPT Terra, Codex CLI/ }));
  expect(edit.getByRole("tab", { name: "Codex CLI", selected: true })).toBeTruthy();
  expect(edit.getByRole("option", { name: /GPT Terra/, selected: true })).toBeTruthy();
  fireEvent.keyDown(edit.getByRole("combobox"), { key: "Escape" });
  fireEvent.click(edit.getByRole("button", { name: "Cancel" }));

  fireEvent.click(getByRole(document.body, "button", { name: "Actions for reviewer" }));
  fireEvent.click(getByRole(document.body, "menuitem", { name: "Remove" }));
  const confirm = within(await findByRole(document.body, "alertdialog", { name: "Remove reviewer?" }));
  expect(writes).toEqual([]);
  fireEvent.click(confirm.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(writes).toEqual([`DELETE ${base}/profiles?name=reviewer`]));
  await findByText(document.body, "No profiles yet");
});

it.each([
  ["Claude Code", "Claude Sonnet", { name: "delegate", cli: "claude", model: "sonnet" }],
  ["Pi CLI", "Pi Small", { name: "delegate", cli: "pi", model: "small" }],
  ["Codex CLI", "Default", { name: "delegate", cli: "codex" }],
] as const)("saves the %s Device choice in its profile format", async (tab, model, expected) => {
  const write = vi.fn((_url: URL, _init: RequestInit) => Response.json({ ok: true }));
  open(initial, write, [
    { provider: "anthropic", model: "haiku", name: "Claude Haiku", source: "environment" },
    { provider: "claude-code", runtime: "claude-code", model: "sonnet", name: "Claude Sonnet", source: "claude-code" },
    { provider: "pi-cli", runtime: "pi-cli", model: "small", name: "Pi Small", source: "pi" },
    { provider: "codex", runtime: "codex", model: "default", name: "Default", source: "codex" },
  ]);
  fireEvent.click(await findByRole(document.body, "button", { name: "Add profile" }));
  const dialog = within(await findByRole(document.body, "dialog", { name: "Add profile" }));
  fireEvent.input(dialog.getByLabelText("Name"), { target: { value: "delegate" } });
  fireEvent.click(await dialog.findByRole("button", { name: "Model: Select a model" }));
  const device = within(dialog.getByRole("group", { name: "Device" }));
  expect(device.getAllByRole("tab").map((item) => item.getAttribute("aria-label"))).toEqual(["Pi CLI", "Codex CLI", "Claude Code"]);
  fireEvent.click(device.getByRole("tab", { name: tab }));
  fireEvent.click(dialog.getByRole("option", { name: new RegExp(`^${model}`) }));
  expect(dialog.getByText(`Runs ${tab} on this computer, with its own login.`)).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Add profile" }));
  await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  expect(JSON.parse(String(write.mock.calls[0][1].body))).toEqual({ profile: expected });
});

it.each([
  { cli: "opencode", tab: "OpenCode CLI", source: "opencode", model: "example/model" },
  { cli: "grok", tab: "Grok", source: "cli", model: "example-grok" },
  { cli: "antigravity", tab: "Antigravity", source: "cli", model: "example-agy" },
] as const)("saves a $tab Device profile and warns when it becomes unavailable", async ({ cli, tab, source, model }) => {
  const data: SubagentsSettingsData = { ...initial, profiles: [], clis: { ...initial.clis, [cli]: "installed" } };
  const writes: unknown[] = [];
  open(data, (_url, init) => {
    const body = JSON.parse(String(init.body));
    writes.push(body);
    data.profiles = [body.profile];
    data.clis[cli] = "not-installed";
    return Response.json({ ok: true });
  }, [{ provider: cli, runtime: cli, runtimeName: tab, model, name: "Example Model", source }]);
  fireEvent.click(await findByRole(document.body, "button", { name: "Add profile" }));
  const dialog = within(await findByRole(document.body, "dialog", { name: "Add profile" }));
  fireEvent.input(dialog.getByLabelText("Name"), { target: { value: "scout" } });
  fireEvent.click(await dialog.findByRole("button", { name: "Model: Select a model" }));
  fireEvent.click(within(dialog.getByRole("group", { name: "Device" })).getByRole("tab", { name: tab }));
  fireEvent.click(dialog.getByRole("option", { name: /^Example Model/ }));
  fireEvent.click(dialog.getByRole("button", { name: "Add profile" }));
  await waitFor(() => expect(writes).toEqual([{ profile: { name: "scout", cli, model } }]));
  expect(await findByText(document.body, `${tab} isn't installed on this computer. Runs with this profile fail.`)).toBeTruthy();
});

it("keeps the saved switch value when a pending profile refresh returns older settings", async () => {
  const followup = Promise.withResolvers<Response>();
  const data = { ...initial, profiles: [{ name: "reviewer", cli: "codex" as const }] };
  let reads = 0;
  let saved = true;
  open(data, (_url, init) => {
    if (init.method === "PUT") saved = JSON.parse(String(init.body)).enabled;
    return Response.json({ ok: true });
  }, [], () => ++reads === 1 ? Promise.resolve(Response.json(data)) : followup.promise);
  fireEvent.click(await findByRole(document.body, "button", { name: "Actions for reviewer" }));
  fireEvent.click(getByRole(document.body, "menuitem", { name: "Remove" }));
  fireEvent.click(within(getByRole(document.body, "alertdialog")).getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(reads).toBe(2));
  const control = getByRole(document.body, "switch", { name: "Built-in models" });
  fireEvent.click(control);
  await waitFor(() => expect(saved).toBe(false));
  followup.resolve(Response.json(initial));
  await findByText(document.body, "No profiles yet");
  expect(control.getAttribute("aria-checked")).toBe("false");
});
