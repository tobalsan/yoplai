// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getByRole, getByText, within } from "@testing-library/dom";
import { render } from "solid-js/web";

const { saveMock, recipientsMock } = vi.hoisted(() => ({ saveMock: vi.fn(), recipientsMock: vi.fn() }));
vi.mock("../api/dashboards", () => ({ saveDashboardShares: saveMock, fetchDashboardRecipients: recipientsMock }));
vi.mock("../auth/client", () => ({ useSession: () => () => ({ data: { user: { name: "Owner Person", image: "https://lh3.googleusercontent.com/owner" } } }) }));

import { DashboardAccessDialog } from "./DashboardAccessDialog";

let root: HTMLDivElement;
let dispose: () => void;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const trigger = (name: string) => getByRole(root, "button", { name });
const choose = (name: string, label: string) => {
  trigger(name).click();
  within(getByRole(root, "menu", { name })).getByRole(label === "Remove" ? "menuitem" : "menuitemradio", { name: label }).click();
};
const search = async (text: string) => {
  const input = document.body.querySelector<HTMLInputElement>('[role="combobox"][aria-label="Select a user"]')!;
  input.focus();
  input.value = text;
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await tick();
  return input;
};
const options = () => Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]'));
const button = (text: string) => Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent?.trim() === text)!;

beforeEach(() => {
  saveMock.mockReset().mockResolvedValue({});
  recipientsMock.mockReset().mockResolvedValue({ users: [{ id: "u1", name: "Ada Lovelace", email: "ada@example.com" }] });
  root = document.createElement("div");
  document.body.appendChild(root);
});
afterEach(() => { dispose?.(); root.remove(); });

const open = async (shares: object[] = []) => {
  dispose = render(() => <DashboardAccessDialog dashboard={{ id: "d1", title: "Revenue", shares: shares as never }} onClose={() => {}} onSaved={() => {}} />, root);
  await tick();
};

describe("DashboardAccessDialog", () => {
  it("shows owner and recipient photos, with initials for missing and failed photos", async () => {
    recipientsMock.mockResolvedValue({ users: [
      { id: "u1", name: "Ada Lovelace", email: "ada@example.com", image: "https://lh3.googleusercontent.com/ada" },
      { id: "u2", name: "Bob Ross", email: "bob@example.com", image: null },
    ] });
    await open([{ kind: "user", id: "u1", mode: "read" }, { kind: "user", id: "u2", mode: "read" }]);
    const rows = within(root).getAllByRole("listitem");
    expect(rows[0]!.querySelector("img")?.getAttribute("src")).toBe("https://lh3.googleusercontent.com/owner");
    const photo = rows[1]!.querySelector("img");
    expect(photo?.getAttribute("src")).toBe("https://lh3.googleusercontent.com/ada");
    expect(rows[2]!.textContent).toContain("BR");
    photo!.dispatchEvent(new Event("error"));
    expect(rows[1]!.querySelector("img")).toBeNull();
    expect(rows[1]!.textContent).toContain("AL");
  });

  it("titles the dialog with the dashboard and disables Save until changed", async () => {
    await open();
    expect(getByRole(root, "dialog", { name: "Share “Revenue”" })).toBeTruthy();
    expect(button("Save").disabled).toBe(true);
  });

  it("describes general access using the room and read-only skill role labels", async () => {
    dispose = render(() => <>
      <DashboardAccessDialog dashboard={{ id: "room", title: "Orchard", shares: [] }} modeLabels={{ read: "Can chat", write: "Can edit" }} onClose={() => {}} onSaved={() => {}} />
      <DashboardAccessDialog dashboard={{ id: "skill", title: "Notes", shares: [] }} platformReadOnly onClose={() => {}} onSaved={() => {}} />
    </>, root);
    await tick();
    const room = getByRole(root, "dialog", { name: /Orchard/ });
    const skill = getByRole(root, "dialog", { name: /Notes/ });
    expect(getByText(room, "Or Everyone on the platform, who can chat or edit.")).toBeTruthy();
    expect(getByText(skill, "Or Everyone on the platform, who can view.")).toBeTruthy();
  });

  it("saves Everyone on the platform with Can edit as a single all share", async () => {
    await open();
    choose("General access", "Everyone on the platform");
    await tick();
    trigger("Everyone permission").click();
    const roles = within(getByRole(root, "menu", { name: "Everyone permission" }));
    expect(roles.getByRole("menuitemradio", { name: "Can view", checked: true })).toBeTruthy();
    roles.getByRole("menuitemradio", { name: "Can edit", checked: false }).click();
    await tick();
    expect(button("Save").disabled).toBe(false);
    button("Save").click();
    await tick();
    expect(saveMock).toHaveBeenCalledWith("d1", [{ kind: "all", mode: "write" }], undefined);
  });

  it("keeps Save disabled after removing and adding back the same person", async () => {
    recipientsMock.mockResolvedValue({ users: [{ id: "u1", name: "Ada Lovelace", email: "ada@example.com" }, { id: "u2", name: "Bob Ross", email: "bob@example.com" }] });
    await open([{ kind: "user", id: "u1", mode: "read" }, { kind: "user", id: "u2", mode: "read" }]);
    choose("Permission for Ada Lovelace", "Remove");
    await tick();
    expect(button("Save").disabled).toBe(false);
    await search("ada");
    options().find((option) => option.textContent?.includes("Ada Lovelace"))!.click();
    await tick();
    button("Add").click();
    await tick();
    expect(button("Save").disabled).toBe(true);
  });

  it("filters users by name or email and adds the one picked with the keyboard", async () => {
    recipientsMock.mockResolvedValue({ users: [{ id: "u1", name: "Ada Lovelace", email: "ada@example.com" }, { id: "u2", name: "Bob Ross", email: "bob@paint.org" }] });
    await open();
    await search("");
    expect(options()).toHaveLength(0);
    const input = await search("paint");
    expect(options().map((option) => option.textContent)).toEqual(["BRBob Ross (bob@paint.org)"]);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick();
    expect(trigger("Permission for Bob Ross")).toBeTruthy();
    expect(input.value).toBe("");
    await search("zzz");
    expect(document.body.textContent).toContain("No matching users");
  });

  it("lists existing people and removes them", async () => {
    await open([{ kind: "user", id: "u1", mode: "read" }]);
    expect(document.body.textContent).toContain("Ada Lovelace");
    expect(within(root).getByTitle("ada@example.com").textContent).toContain("Ada Lovelace");
    choose("Permission for Ada Lovelace", "Remove");
    await tick();
    expect(document.activeElement).toBe(trigger("General access"));
    button("Save").click();
    await tick();
    expect(saveMock).toHaveBeenCalledWith("d1", [], undefined);
  });
  describe("recovery of an uncertain save", () => {
    const openWith = async (reload?: () => Promise<object[]>) => {
      dispose = render(() => <DashboardAccessDialog dashboard={{ id: "d1", title: "Revenue", shares: [] }} onClose={() => {}} onSaved={() => {}} reload={reload as never} />, root);
      await tick();
    };

    it("keeps its old behavior with no reload: Save turns on again after a failed save", async () => {
      saveMock.mockRejectedValue(new Error("Offline"));
      await openWith();
      choose("General access", "Everyone on the platform");
      button("Save").click();
      await tick(); await tick();
      expect(document.body.textContent).toContain("Offline");
      expect(button("Save").disabled).toBe(false);
    });

    it("replaces the draft with the shares that the reload returns", async () => {
      saveMock.mockRejectedValue(new Error("Offline"));
      await openWith(async () => [{ kind: "all", mode: "read" }]);
      choose("General access", "Everyone on the platform");
      button("Save").click();
      await tick(); await tick();
      expect(trigger("General access").textContent).toBe("Everyone on the platform");
      expect(button("Save").disabled).toBe(true);
      expect(saveMock).toHaveBeenCalledTimes(1);
    });

    it("keeps Save off when the reload fails, and turns it on after Read shares works", async () => {
      saveMock.mockRejectedValue(new Error("Offline"));
      let failing = true;
      await openWith(async () => { if (failing) throw new Error("Offline"); return []; });
      choose("General access", "Everyone on the platform");
      button("Save").click();
      await tick(); await tick();
      expect(button("Save").disabled).toBe(true);
      button("Save").click(); await tick();
      expect(saveMock).toHaveBeenCalledTimes(1);
      failing = false;
      button("Read shares").click();
      await tick(); await tick();
      expect(button("Read shares")).toBeUndefined();
      choose("General access", "Everyone on the platform");
      expect(button("Save").disabled).toBe(false);
    });
  });
});
