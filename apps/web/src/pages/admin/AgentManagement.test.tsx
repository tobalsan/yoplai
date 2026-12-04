// @vitest-environment jsdom
import { fireEvent, getByRole, queryByRole, waitFor } from "@testing-library/dom";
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
  const option = getByRole(document.body, "radio", { name: "Anyone (members edit their own agents)" }) as HTMLInputElement;
  const save = getByRole(document.body, "button", { name: "Save" }) as HTMLButtonElement;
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
  const option = (name: string) => getByRole(document.body, "radio", { name }) as HTMLInputElement;
  await waitFor(() => expect(option("Off").checked).toBe(true));
  fireEvent.click(option("Admins and superadmins"));
  fireEvent.click(getByRole(document.body, "button", { name: "Save" }));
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
  expect(calls).not.toContain("GET /api/relay/gateways/Lookout/api/admin/agent-management");
});
