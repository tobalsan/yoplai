// @vitest-environment jsdom
import { fireEvent, getByRole, queryByRole, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { GatewayPicker } from "./GatewayPicker";

const options = [{ name: "harbor", role: "Superadmin" }, { name: "lookout", role: "Admin" }, { name: "quay", role: "Single-user" }];

function mount(onChange = vi.fn(), members: string[] = []) {
  const dispose = render(() => <GatewayPicker value="lookout" options={options} members={members} onChange={onChange} />, document.body);
  const trigger = () => getByRole(document.body, "button", { name: "Gateway to administer: lookout" });
  return { dispose, trigger, onChange };
}

afterEach(() => document.body.replaceChildren());

it("shows the chosen gateway and its role, and opens a listbox with the chosen option selected", () => {
  const { trigger } = mount();
  expect(trigger().textContent).toBe("lookoutAdmin");
  expect(trigger().getAttribute("aria-haspopup")).toBe("listbox");
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  trigger().click();
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  const list = within(getByRole(document.body, "listbox"));
  expect(list.getAllByRole("option").map((item) => [item.textContent, item.getAttribute("aria-selected")])).toEqual([
    ["harborSuperadmin", "false"], ["lookoutAdmin", "true"], ["quaySingle-user", "false"],
  ]);
});

it("moves with the arrow keys, Home and End, picks with Enter, and returns focus to the trigger", async () => {
  const { trigger, onChange } = mount();
  fireEvent.keyDown(trigger(), { key: "ArrowDown" });
  await Promise.resolve();
  const items = () => within(getByRole(document.body, "listbox")).getAllByRole("option");
  expect(document.activeElement).toBe(items()[1]);
  fireEvent.keyDown(items()[1], { key: "ArrowDown" });
  expect(document.activeElement).toBe(items()[2]);
  fireEvent.keyDown(items()[2], { key: "ArrowDown" });
  expect(document.activeElement).toBe(items()[0]);
  fireEvent.keyDown(items()[0], { key: "End" });
  expect(document.activeElement).toBe(items()[2]);
  fireEvent.keyDown(items()[2], { key: "Home" });
  expect(document.activeElement).toBe(items()[0]);
  fireEvent.keyDown(items()[0], { key: "Enter" });
  expect(onChange.mock.calls).toEqual([["harbor"]]);
  expect(queryByRole(document.body, "listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger());
});

it("closes on Escape and on an outside click without choosing", async () => {
  const { trigger, onChange } = mount();
  trigger().click();
  fireEvent.keyDown(within(getByRole(document.body, "listbox")).getAllByRole("option")[0], { key: "Escape" });
  expect(queryByRole(document.body, "listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger());
  trigger().click();
  await Promise.resolve();
  expect(document.activeElement).toBe(getByRole(document.body, "option", { selected: true }));
  fireEvent.click(document.body);
  expect(queryByRole(document.body, "listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger());
  expect(onChange).not.toHaveBeenCalled();
});

it("reports an explicit choice of the displayed gateway and lists member-only gateways in a footnote", () => {
  const { trigger, onChange } = mount(vi.fn(), ["beach", "dune"]);
  trigger().click();
  within(getByRole(document.body, "listbox")).getByRole("option", { name: /lookout/ }).click();
  expect(onChange.mock.calls).toEqual([["lookout"]]);
  trigger().click();
  expect(within(document.body).getByText("You're a member on beach and dune, so they aren't listed.")).toBeTruthy();
});
