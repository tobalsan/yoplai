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

it.each([false, true])("changes the radio setting only on Save when locked is %s", async (locked) => {
  setCapabilitiesForTests({ multiUser: true, user: { id: "mira", role: "superadmin", name: "Mira" } });
  history.replaceState(null, "", "/admin/agent-management");
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", async (_path: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      return Response.json({ ...body, locked: false, source: "ui" });
    }
    return Response.json({ mode: "off", locked, source: locked ? "config" : "default" });
  });
  dispose = render(() => <Router><Route path="/admin/agent-management" component={AgentManagement} /></Router>, document.body);
  await waitFor(() => expect(getByRole(document.body, "group", { name: "Who can create and edit agents" })).toBeTruthy());
  const agents = within(getByRole(document.body, "group", { name: "Who can create and edit agents" }).closest("form")!);
  const option = agents.getByRole("radio", { name: "Anyone (members edit their own agents)" }) as HTMLInputElement;
  const save = agents.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  if (locked) {
    expect(option.matches(":disabled")).toBe(true);
    expect(document.body.textContent).toContain("Set in yoplai.json.");
  } else {
    fireEvent.click(option);
    expect(save.disabled).toBe(false);
    expect(writes).toEqual([]);
    fireEvent.click(save);
    await waitFor(() => expect(save.disabled).toBe(true));
    expect(writes).toEqual([{ mode: "anyone" }]);
  }
});


it("saves the linked superadmin's setting and discards it when the gateway changes", async () => {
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
    const mode = init?.method === "PUT" ? JSON.parse(String(init.body)).mode : host === "Quay" ? "superadmin" : "off";
    return Response.json({ mode, locked: false, source: "ui" });
  });
  dispose = render(() => <Router><Route path="/admin/agent-management" component={AgentManagement} /></Router>, document.body);
  const agentForm = () => within(getByRole(document.body, "group", { name: "Who can create and edit agents" }).closest("form")!);
  const option = (name: string) => agentForm().getByRole("radio", { name }) as HTMLInputElement;
  await waitFor(() => expect(option("Off").checked).toBe(true));
  fireEvent.click(option("Admins and superadmins"));
  fireEvent.click(agentForm().getByRole("button", { name: "Save" }));
  await waitFor(() => expect(calls).toContain("PUT /api/relay/gateways/Harbor/api/admin/agent-management"));

  const visit = (name: string) => {
    history.pushState(null, "", "/admin/agent-management?gateway=" + name);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  visit("Quay");
  await waitFor(() => expect(option("Superadmins only").checked).toBe(true));
  expect(option("Admins and superadmins").checked).toBe(false);
  visit("Lookout");
  await waitFor(() => expect(getByRole(document.body, "alert").textContent).toContain("You do not have access"));
  expect(queryByRole(document.body, "button", { name: "Save" })).toBeNull();
  expect(queryByRole(document.body, "group", { name: "Who can use local CLI runtimes" })).toBeNull();
  expect(calls).not.toContain("GET /api/relay/gateways/Lookout/api/admin/agent-management");
});

// ALG-928: the second section, with its own form, its own Save, and the warning before a wider level.
const cliPath = "/api/admin/cli-runtimes";
function renderCli(setting: { mode: string; source?: string; locked?: boolean }, onPut: (body: { level: string; warningAccepted?: boolean }) => Response | Promise<Response>) {
  setCapabilitiesForTests({ multiUser: true, user: { id: "mira", role: "superadmin", name: "Mira" } });
  history.replaceState(null, "", "/admin/agent-management");
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const path = new URL(input, location.origin).pathname;
    if (path === cliPath && init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      return onPut(body);
    }
    if (path === cliPath) return Response.json({ source: "default", locked: false, ...setting });
    return Response.json({ mode: "off", locked: false, source: "default" });
  });
  dispose = render(() => <Router><Route path="/admin/agent-management" component={AgentManagement} /></Router>, document.body);
  return writes;
}
const cliForm = async () => {
  await waitFor(() => expect(getByRole(document.body, "group", { name: "Who can use local CLI runtimes" })).toBeTruthy());
  return within(getByRole(document.body, "group", { name: "Who can use local CLI runtimes" }).closest("form")!);
};
const warning = () => queryByRole(document.body, "alertdialog");

it("shows the local CLI section under the agent section with its line of help", async () => {
  renderCli({ mode: "off" }, () => Response.json({}));
  const form = await cliForm();
  expect(form.getByText("Agents can run on coding CLIs installed on this machine, such as Claude Code or Codex.")).toBeTruthy();
  expect(form.getAllByRole("radio").map((radio) => radio.parentElement?.textContent)).toEqual(["Off", "Superadmins only", "Admins and superadmins", "Anyone"]);
  const groups = within(document.body).getAllByRole("group").map((group) => group.querySelector("legend")?.textContent);
  expect(groups).toEqual(["Who can create and edit agents", "Who can use local CLI runtimes"]);
});

it.each([
  ["off", "Superadmins only", "Allow superadmins", "superadmin"],
  ["superadmin", "Admins and superadmins", "Allow admins and superadmins", "admin"],
  ["admin", "Anyone", "Allow anyone", "anyone"],
])("asks before letting more people in (%s to %s), then saves with the acceptance", async (from, pick, allow, level) => {
  const writes = renderCli({ mode: from }, (body) => Response.json({ mode: body.level, source: "ui", locked: false }));
  const form = await cliForm();
  fireEvent.click(form.getByRole("radio", { name: pick }));
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  const dialog = await waitFor(() => { const found = warning(); expect(found).toBeTruthy(); return found!; });
  expect(writes).toEqual([]);
  expect(document.activeElement).toBe(dialog);
  expect(Array.from(dialog.querySelectorAll("p")).map((p) => p.textContent)).toEqual([
    "Agents on a CLI runtime use the CLI logins on this machine, for everyone you allow.",
    "These CLIs run on this machine with full access and no sandbox. Anyone you allow can run commands here as the user that runs Yoplai.",
    "Personal plans such as Claude Pro or Max don't allow shared use. Check each CLI provider's terms first.",
  ]);
  expect(within(dialog).getByText("Let others use the CLIs on this machine?")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: allow }));
  await waitFor(() => expect(writes).toEqual([{ level, warningAccepted: true }]));
  await waitFor(() => expect(warning()).toBeNull());
});

it("closes the warning on Cancel or Escape and keeps the saved level", async () => {
  const writes = renderCli({ mode: "off" }, () => Response.json({}));
  const form = await cliForm();
  fireEvent.click(form.getByRole("radio", { name: "Anyone" }));
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  const dialog = await waitFor(() => { const found = warning(); expect(found).toBeTruthy(); return found!; });
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(warning()).toBeNull();
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(warning()).toBeTruthy());
  fireEvent.keyDown(warning()!, { key: "Escape" });
  expect(warning()).toBeNull();
  expect(writes).toEqual([]);
});

it.each([["admin", "Superadmins only", "superadmin"], ["superadmin", "Off", "off"]])("saves a narrower level at once (%s to %s)", async (from, pick, level) => {
  const writes = renderCli({ mode: from }, (body) => Response.json({ mode: body.level, source: "ui", locked: false }));
  const form = await cliForm();
  fireEvent.click(form.getByRole("radio", { name: pick }));
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes).toEqual([{ level }]));
  expect(warning()).toBeNull();
});

it("opens the warning when the server asks for it, even if the page showed a narrower change", async () => {
  // The page is stale: it shows "admin" while the gateway is Off, so the click looks like narrowing.
  const writes = renderCli({ mode: "admin" }, (body) => body.warningAccepted ? Response.json({ mode: "superadmin", source: "ui", locked: false }) : Response.json({ error: "warning_required" }, { status: 409 }));
  const form = await cliForm();
  fireEvent.click(form.getByRole("radio", { name: "Superadmins only" }));
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  const dialog = await waitFor(() => { const found = warning(); expect(found).toBeTruthy(); return found!; });
  expect(writes).toEqual([{ level: "superadmin" }]);
  fireEvent.click(within(dialog).getByRole("button", { name: "Allow superadmins" }));
  await waitFor(() => expect(writes).toEqual([{ level: "superadmin" }, { level: "superadmin", warningAccepted: true }]));
});

it("locks the form and names the key when yoplai.json sets the level", async () => {
  renderCli({ mode: "admin", source: "config", locked: true }, () => Response.json({}));
  const form = await cliForm();
  expect(form.getByText(/Set in yoplai.json\. Remove/).textContent).toBe("Set in yoplai.json. Remove cliRuntimes.multiUser there to manage it here.");
  expect(form.getByRole("radio", { name: "Anyone" }).matches(":disabled")).toBe(true);
  expect((form.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
});

it("shows a save error", async () => {
  renderCli({ mode: "admin" }, () => Response.json({ error: "boom" }, { status: 500 }));
  const form = await cliForm();
  fireEvent.click(form.getByRole("radio", { name: "Superadmins only" }));
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(form.getByRole("alert").textContent).toBe("Could not save who can use local CLI runtimes."));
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
  expect(alert.textContent).toContain("Could not load who can use local CLI runtimes.");
  failing = false;
  fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
  await cliForm();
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

  const form = await cliForm();
  fireEvent.click(form.getByRole("radio", { name: "Off" }));
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(form.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true));
  dialog = await openPicker();
  expect(dialog.queryByRole("tab", { name: "Codex CLI" })).toBeNull();
});
