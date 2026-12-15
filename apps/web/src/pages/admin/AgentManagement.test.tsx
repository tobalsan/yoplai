// @vitest-environment jsdom
import { fireEvent, getByRole, queryByRole, waitFor, within } from "@testing-library/dom";
import { Route, Router } from "@solidjs/router";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { resetCapabilitiesForTests, setCapabilitiesForTests } from "../../lib/capabilities";
import AgentManagement from "./AgentManagement";

vi.mock("../../auth/client", () => ({
  useSession: () => () => ({ isPending: false, data: { user: { id: "mira", role: "superadmin" } } }),
}));

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
  resetCapabilitiesForTests();
  vi.unstubAllGlobals();
});

it("saves an agent permission on click and describes the saved level", async () => {
  setCapabilitiesForTests({ multiUser: true, user: { id: "mira", role: "superadmin", name: "Mira" } });
  history.replaceState(null, "", "/admin/agent-management");
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", async (_path: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ mode: "anyone", locked: false, source: "ui" });
    }
    return Response.json({ mode: "off", locked: false, source: "default" });
  });
  dispose = render(() => <Router><Route path="/admin/agent-management" component={AgentManagement} /></Router>, document.body);
  const scope = within(document.body);
  expect(scope.getByRole("heading", { name: "Permissions", level: 2 })).toBeTruthy();
  const group = await scope.findByRole("radiogroup", { name: "Who can create and edit agents" });
  expect(group.getAttribute("aria-describedby")?.split(" ").map((id) => document.getElementById(id)?.textContent)).toEqual([
    "Applies to the Agents page and agent settings on the gateway's server.",
    "Nobody can create or edit agents in the app.",
  ]);
  fireEvent.click(within(group).getByRole("radio", { name: "Anyone" }));
  const levelLine = await scope.findByText("Every approved user creates and edits their own agents. Admins and superadmins edit any agent they can chat with.");
  expect(levelLine.getAttribute("aria-live")).toBe("polite");
  expect(within(group).getByRole("radio", { name: "Anyone", checked: true })).toBeTruthy();
  expect(writes).toEqual([{ mode: "anyone" }]);
});

it("saves on the linked gateway, resets the controls when navigating and denies admins", async () => {
  setCapabilitiesForTests({ multiUser: false });
  history.replaceState(null, "", "/admin/agent-management?gateway=Harbor");
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const path = new URL(input, location.origin).pathname;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    const host = path.split("/")[4];
    if (path.endsWith("/capabilities")) return Response.json({
      multiUser: true, extensions: {}, user: { id: "operator", role: host === "Lookout" ? "admin" : "superadmin" },
    });
    const body = init?.method === "PUT" ? JSON.parse(String(init.body)) : undefined;
    const mode = body?.mode ?? body?.level ?? (host === "Quay" || path.endsWith(cliPath) ? "superadmin" : "off");
    return Response.json({ mode, locked: false, source: "ui" });
  });
  dispose = render(() => <Router><Route path="/admin/agent-management" component={AgentManagement} /></Router>, document.body);
  const scope = within(document.body);
  const agents = within(await scope.findByRole("radiogroup", { name: "Who can create and edit agents", description: /on Harbor/ }));
  const cli = within(await scope.findByRole("radiogroup", { name: "Who can use local CLIs", description: /on Harbor/ }));
  fireEvent.click(agents.getByRole("radio", { name: "Admins" }));
  fireEvent.click(cli.getByRole("radio", { name: "Off" }));
  await agents.findByRole("radio", { name: "Admins", checked: true });
  await cli.findByRole("radio", { name: "Off", checked: true });
  expect(calls.filter((call) => call.startsWith("PUT"))).toEqual([
    "PUT /api/relay/gateways/Harbor/api/admin/agent-management",
    "PUT /api/relay/gateways/Harbor/api/admin/cli-runtimes",
  ]);

  const visit = (name: string) => {
    history.pushState(null, "", "/admin/agent-management?gateway=" + name);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  visit("Quay");
  const newAgents = within(await scope.findByRole("radiogroup", { name: "Who can create and edit agents", description: /on Quay/ }));
  const newCli = within(await scope.findByRole("radiogroup", { name: "Who can use local CLIs", description: /on Quay/ }));
  expect(newAgents.getByRole("radio", { name: "Superadmins", checked: true })).toBeTruthy();
  expect(newCli.getByRole("radio", { name: "Superadmins", checked: true })).toBeTruthy();
  visit("Lookout");
  await waitFor(() => expect(scope.getByRole("alert").textContent).toContain("You do not have access"));
  expect(scope.queryByRole("radiogroup", { name: "Who can use local CLIs" })).toBeNull();
  expect(calls).not.toContain("GET /api/relay/gateways/Lookout/api/admin/agent-management");
  expect(calls).not.toContain("GET /api/relay/gateways/Lookout/api/admin/cli-runtimes");
});

const cliPath = "/api/admin/cli-runtimes";
function renderPermissions(setting: { mode: string; source?: string; locked?: boolean }, onPut: (body: { level: string; warningAccepted?: boolean }) => Response | Promise<Response>, agentsLocked = false) {
  setCapabilitiesForTests({ multiUser: true, user: { id: "mira", role: "superadmin", name: "Mira" } });
  history.replaceState(null, "", "/admin/agent-management");
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const path = new URL(input, location.origin).pathname;
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      return onPut(body);
    }
    if (path === cliPath) return Response.json({ source: "default", locked: false, ...setting });
    return Response.json({ mode: "off", locked: agentsLocked, source: agentsLocked ? "config" : "default" });
  });
  dispose = render(() => <Router><Route path="/admin/agent-management" component={AgentManagement} /></Router>, document.body);
  return writes;
}
const cliControls = async () => within(await within(document.body).findByRole("radiogroup", { name: "Who can use local CLIs" }));
const warning = () => queryByRole(document.body, "alertdialog");

it.each([
  ["off", "Off", "Superadmins", "superadmins", "Allow superadmins", "superadmin", "Only superadmins pick local CLIs and chat with agents on them."],
  ["superadmin", "Superadmins", "Admins", "admins and superadmins", "Allow admins and superadmins", "admin", "Admins and superadmins pick local CLIs and chat with agents on them."],
  ["admin", "Admins", "Anyone", "every approved user", "Allow everyone", "anyone", "Every approved user picks local CLIs and chats with agents on them."],
])("asks before widening CLI access from %s and saves only after confirmation", async (mode, saved, pick, who, allow, returned, line) => {
  const writes = renderPermissions({ mode }, () => Response.json({ mode: returned, source: "ui", locked: false }));
  const scope = within(document.body);
  const permissions = within(scope.getByRole("region", { name: "Permissions" }));
  const group = await permissions.findByRole("radiogroup", { name: "Who can use local CLIs" });
  expect(permissions.getAllByRole("radiogroup")).toEqual([
    permissions.getByRole("radiogroup", { name: "Who can create and edit agents" }),
    group,
  ]);
  expect(permissions.queryByRole("button", { name: "Save" })).toBeNull();
  fireEvent.click(within(group).getByRole("radio", { name: pick }));
  const dialog = within(await scope.findByRole("alertdialog", {
    name: `Let ${who} use the CLIs on the gateway's server?`,
    description: /CLI logins.*full access and no sandbox.*shared use/,
  }));
  expect(dialog.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "They use the CLI logins on the gateway's server in place of their own.",
    "The CLIs run with full access and no sandbox. Anyone you allow can run commands there as the user that runs Yoplai.",
    "Personal plans such as Claude Pro or Max don't allow shared use. Check each CLI provider's terms first.",
  ]);
  expect(writes).toEqual([]);
  expect(within(group).getByRole("radio", { name: saved, checked: true })).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: allow }));
  expect(warning()).toBeNull();
  await scope.findByText(line);
  expect(writes).toEqual([{ level: returned, warningAccepted: true }]);
});

it.each(["Cancel", "Escape", "backdrop"])("dismisses the warning with %s and restores focus without saving", async (action) => {
  const writes = renderPermissions({ mode: "off" }, () => Response.json({}));
  const cli = await cliControls();
  const pick = cli.getByRole("radio", { name: "Anyone" });
  fireEvent.click(pick);
  const dialog = await within(document.body).findByRole("alertdialog");
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  const cancel = within(dialog).getByRole("button", { name: "Cancel" });
  const allow = within(dialog).getByRole("button", { name: "Allow everyone" });
  await waitFor(() => expect(document.activeElement).toBe(cancel));
  fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(allow);
  fireEvent.keyDown(allow, { key: "Tab" });
  expect(document.activeElement).toBe(cancel);

  if (action === "Cancel") fireEvent.click(cancel);
  if (action === "Escape") fireEvent.keyDown(cancel, { key: "Escape" });
  if (action === "backdrop") fireEvent.mouseDown(dialog.parentElement!);
  expect(warning()).toBeNull();
  expect(document.activeElement).toBe(pick);
  expect(cli.getByRole("radio", { name: "Off", checked: true })).toBeTruthy();
  expect(writes).toEqual([]);
});

it.each([["admin", "Superadmins", "superadmin"], ["superadmin", "Off", "off"]])("saves a narrower level at once (%s to %s)", async (from, pick, level) => {
  const writes = renderPermissions({ mode: from }, (body) => Response.json({ mode: body.level, source: "ui", locked: false }));
  const form = await cliControls();
  fireEvent.click(form.getByRole("radio", { name: pick }));
  await waitFor(() => expect(writes).toEqual([{ level }]));
  expect(warning()).toBeNull();
});

it("opens the warning when the server asks for it, even if the page showed a narrower change", async () => {
  // The page is stale: it shows "admin" while the gateway is Off, so the click looks like narrowing.
  const writes = renderPermissions({ mode: "admin" }, (body) => body.warningAccepted ? Response.json({ mode: "superadmin", source: "ui", locked: false }) : Response.json({ error: "warning_required" }, { status: 409 }));
  const form = await cliControls();
  fireEvent.click(form.getByRole("radio", { name: "Superadmins" }));
  const dialog = await waitFor(() => { const found = warning(); expect(found).toBeTruthy(); return found!; });
  expect(writes).toEqual([{ level: "superadmin" }]);
  fireEvent.click(within(dialog).getByRole("button", { name: "Allow superadmins" }));
  await waitFor(() => expect(writes).toEqual([{ level: "superadmin" }, { level: "superadmin", warningAccepted: true }]));
});

it("locks both controls and describes where each permission is configured", async () => {
  const writes = renderPermissions({ mode: "admin", source: "config", locked: true }, () => Response.json({}), true);
  const permissions = within(getByRole(document.body, "region", { name: "Permissions" }));
  for (const [title, key] of [
    ["Who can create and edit agents", "agentManagement"],
    ["Who can use local CLIs", "cliRuntimes.multiUser"],
  ]) {
    const group = await permissions.findByRole("radiogroup", { name: title });
    expect(group.getAttribute("aria-disabled")).toBe("true");
    const descriptions = group.getAttribute("aria-describedby")?.split(" ").map((id) => document.getElementById(id)?.textContent);
    expect(descriptions).toContain(`Set in yoplai.json. Remove ${key} there to change it here.`);
    const radios = within(group).getAllByRole<HTMLButtonElement>("radio");
    expect(radios.every((radio) => radio.disabled)).toBe(true);
    fireEvent.click(within(group).getByRole("radio", { name: "Anyone" }));
  }
  expect(writes).toEqual([]);
});

it("ignores picks during a save, rolls back a failed save and clears the error on retry", async () => {
  let finish!: (response: Response) => void;
  const firstSave = new Promise<Response>((resolve) => { finish = resolve; });
  let attempts = 0;
  const writes = renderPermissions({ mode: "admin" }, () => {
    attempts++;
    return attempts === 1 ? firstSave : Response.json({ mode: "off", source: "ui", locked: false });
  });
  const scope = within(document.body);
  const group = await scope.findByRole("radiogroup", { name: "Who can use local CLIs" });
  const radios = within(group);
  const pick = radios.getByRole<HTMLButtonElement>("radio", { name: "Superadmins" });
  fireEvent.click(pick);
  expect(group.getAttribute("aria-busy")).toBe("true");
  expect(pick.disabled).toBe(false);
  expect(pick.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(radios.getByRole("radio", { name: "Off" }));
  expect(writes).toEqual([{ level: "superadmin" }]);
  expect(document.activeElement).toBe(pick);
  finish(Response.json({ error: "boom" }, { status: 500 }));
  const permissions = within(scope.getByRole("region", { name: "Permissions" }));
  expect((await permissions.findByRole("alert")).textContent).toBe("Couldn't save. Try again.");
  expect(radios.getByRole("radio", { name: "Admins", checked: true })).toBeTruthy();
  expect(group.getAttribute("aria-busy")).not.toBe("true");

  fireEvent.click(pick);
  expect(permissions.queryByRole("alert")).toBeNull();
  await waitFor(() => expect(group.getAttribute("aria-busy")).not.toBe("true"));
  expect(radios.getByRole("radio", { name: "Off", checked: true })).toBeTruthy();
  expect(writes).toEqual([{ level: "superadmin" }, { level: "superadmin" }]);
});

it("wraps arrow-key selection, moves focus and saves", async () => {
  const writes = renderPermissions({ mode: "off" }, () => Response.json({ mode: "anyone", source: "ui", locked: false }));
  const group = await within(document.body).findByRole("radiogroup", { name: "Who can create and edit agents" });
  const radios = within(group);
  const off = radios.getByRole("radio", { name: "Off", checked: true });
  const anyone = radios.getByRole("radio", { name: "Anyone" });
  expect(off.tabIndex).toBe(0);
  expect(anyone.tabIndex).toBe(-1);
  off.focus();
  fireEvent.keyDown(off, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(anyone);
  await waitFor(() => expect(group.getAttribute("aria-busy")).not.toBe("true"));
  expect(radios.getByRole("radio", { name: "Anyone", checked: true })).toBe(anyone);
  expect(anyone.tabIndex).toBe(0);
  expect(off.tabIndex).toBe(-1);
  expect(writes).toEqual([{ mode: "anyone" }]);
});

it("says so and offers Retry when the CLI setting cannot be loaded", async () => {
  setCapabilitiesForTests({ multiUser: true, user: { id: "mira", role: "superadmin", name: "Mira" } });
  history.replaceState(null, "", "/admin/agent-management");
  let failing = true;
  vi.stubGlobal("fetch", async (input: string) => {
    const path = new URL(input, location.origin).pathname;
    if (path === cliPath) return failing ? Response.json({ error: "x" }, { status: 500 }) : Response.json({ mode: "off", source: "default", locked: false });
    return Response.json({ mode: "off", locked: false, source: "default" });
  });
  dispose = render(() => <Router><Route path="/admin/agent-management" component={AgentManagement} /></Router>, document.body);
  const alert = await waitFor(() => getByRole(document.body, "alert"));
  expect(alert.textContent).toContain("Could not load who can use local CLIs.");
  failing = false;
  fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
  await cliControls();
});

it("updates the Subagents Device choices when local CLI access changes on the page", async () => {
  setCapabilitiesForTests({ multiUser: true, user: { id: "mira", name: "Mira", role: "superadmin" } });
  history.replaceState(null, "", "/admin/agent-management");
  let mode = "superadmin";
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const path = new URL(input, location.origin).pathname;
    if (path === cliPath && init?.method === "PUT") mode = JSON.parse(String(init.body)).level;
    if (path === "/api/admin/subagents") return Response.json({
      available: true, builtinModels: true, profiles: [], builtin: [], clis: { codex: "installed" },
    });
    if (path === "/api/admin/subagents/models") return Response.json({ models: [
      { provider: "anthropic", source: "environment", model: "haiku", name: "Claude Haiku" },
      ...(mode === "off" ? [] : [{ provider: "codex", source: "codex", runtime: "codex", model: "default", name: "Codex Default" }]),
    ] });
    return Response.json({ mode: path === cliPath ? mode : "off", source: "ui", locked: false });
  });
  dispose = render(() => <Router><Route path="/admin/agent-management" component={AgentManagement} /></Router>, document.body);
  const scope = within(document.body);
  const openPicker = async () => {
    fireEvent.click(await scope.findByRole("button", { name: "Add profile" }));
    const dialog = within(await scope.findByRole("dialog", { name: "Add profile" }));
    fireEvent.click(await dialog.findByRole("button", { name: "Model: Select a model" }));
    return dialog;
  };
  let dialog = await openPicker();
  expect(dialog.getByRole("tab", { name: "Codex CLI" })).toBeTruthy();
  fireEvent.keyDown(dialog.getByRole("combobox"), { key: "Escape" });
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));

  const form = await cliControls();
  fireEvent.click(form.getByRole("radio", { name: "Off" }));
  await waitFor(() => expect(scope.getByRole("radiogroup", { name: "Who can use local CLIs" }).getAttribute("aria-busy")).not.toBe("true"));
  dialog = await openPicker();
  expect(dialog.queryByRole("tab", { name: "Codex CLI" })).toBeNull();
});
