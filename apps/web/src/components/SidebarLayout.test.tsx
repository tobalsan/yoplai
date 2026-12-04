// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, getByRole, queryByRole, within } from "@testing-library/dom";
import { MemoryRouter, Route } from "@solidjs/router";
import { render } from "solid-js/web";

const { SidebarNav, SidebarHeader, SidebarGatewayPicker, SidebarPickerSlot, SidebarGroup, SidebarItem, SidebarChild } = await import("./SidebarLayout");

afterEach(() => { document.body.innerHTML = ""; });

function mount(content: () => unknown) {
  return render(() => (
    <MemoryRouter>
      <Route path="*" component={() => <>{content()}</>} />
    </MemoryRouter>
  ), document.body);
}

it("is a navigation landmark named after its section, with a titled header and an optional action", () => {
  const onAction = vi.fn();
  const dispose = mount(() => (
    <SidebarNav label="Skills">
      <SidebarHeader title="Skills" action={{ label: "New skill", icon: "fa-plus", onClick: onAction }} />
    </SidebarNav>
  ));
  const nav = getByRole(document.body, "navigation", { name: "Skills" });
  expect(within(nav).getByRole("heading", { level: 2, name: "Skills" })).toBeTruthy();
  within(nav).getByRole("button", { name: "New skill" }).click();
  expect(onAction).toHaveBeenCalledTimes(1);
  dispose();
});

it("offers the linked gateways and lets the user return to This computer", () => {
  const onChange = vi.fn();
  const dispose = mount(() => (
    <SidebarNav label="Dashboards">
      <SidebarHeader title="Dashboards" />
      <SidebarPickerSlot><SidebarGatewayPicker value="east" names={["east", "west"]} onChange={onChange} /></SidebarPickerSlot>
    </SidebarNav>
  ));
  const nav = within(getByRole(document.body, "navigation", { name: "Dashboards" }));
  expect(nav.getByRole("heading", { level: 2, name: "Dashboards" })).toBeTruthy();
  const picker = nav.getByRole("combobox", { name: "Gateway" }) as HTMLSelectElement;
  expect(Array.from(picker.options, (option) => option.textContent)).toEqual(["This computer", "east", "west"]);
  expect(picker.value).toBe("east");
  fireEvent.change(picker, { target: { value: "" } });
  expect(onChange).toHaveBeenCalledWith(undefined);
  dispose();
});

it("lists items as links, marks only the current one, and labels counts for screen readers", () => {
  const dispose = mount(() => (
    <SidebarNav label="Dashboards">
      <SidebarGroup label="People">
        <SidebarItem href="/dashboards/all" icon="fa-table" current count={12}>All dashboards</SidebarItem>
        <SidebarItem href="/dashboards/mine" count={1}>Mine</SidebarItem>
        <SidebarItem href="/dashboards/new">New</SidebarItem>
      </SidebarGroup>
    </SidebarNav>
  ));
  const nav = within(getByRole(document.body, "navigation", { name: "Dashboards" }));
  expect(nav.getByRole("heading", { level: 3, name: "People" })).toBeTruthy();
  const all = nav.getByRole("link", { name: /^All dashboards/ });
  expect(all.getAttribute("href")).toBe("/dashboards/all");
  expect(all.getAttribute("aria-current")).toBe("page");
  expect(all.querySelector(".fa-table")?.getAttribute("aria-hidden")).toBe("true");
  expect(within(all).getByRole("img", { name: "12 items" }).textContent).toBe("12");
  const mine = nav.getByRole("link", { name: /^Mine/ });
  expect(mine.getAttribute("aria-current")).toBeNull();
  expect(nav.getByRole("link", { name: "New" }).getAttribute("aria-current")).toBeNull();
  expect(nav.getByRole("list")).toBeTruthy();
  dispose();
});

it("shows a child row under an item with an avatar and a current state", () => {
  const dispose = mount(() => (
    <SidebarNav label="Skills">
      <SidebarGroup>
        <SidebarItem href="/skills/agent">Agent skills</SidebarItem>
        <SidebarChild href="/skills/agent/jony" current avatar={<img src="/jony.png" alt="" />}>Jony</SidebarChild>
      </SidebarGroup>
    </SidebarNav>
  ));
  const child = getByRole(document.body, "link", { name: "Jony" });
  expect(child.getAttribute("aria-current")).toBe("page");
  expect(child.querySelector("img")).not.toBeNull();
  expect(queryByRole(document.body, "heading", { level: 3 })).toBeNull();
  dispose();
});
