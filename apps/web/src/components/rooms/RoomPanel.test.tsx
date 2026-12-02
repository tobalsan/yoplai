// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { Menu } from "./RoomPanel";

let root: HTMLElement;
let dispose: (() => void) | undefined;
const onSelect = vi.fn();

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  onSelect.mockClear();
  dispose = render(() => <>
    <Menu label="More room actions" class="t" trigger="..." items={[{ label: "Pin", onSelect }]} />
    <button type="button">Elsewhere</button>
  </>, root);
});
afterEach(() => { dispose?.(); root.remove(); });

const q = () => within(root);
const open = () => { fireEvent.click(q().getByRole("button", { name: "More room actions" })); return q().getByRole("menu"); };

it("leaves focus where the user clicked when a press outside closes the menu", () => {
  open();
  const other = q().getByRole("button", { name: "Elsewhere" });
  other.focus();
  fireEvent.pointerDown(other);
  expect(q().queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(other);
});

it("returns focus to the trigger on Escape", () => {
  open();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(q().queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(q().getByRole("button", { name: "More room actions" }));
});

it("returns focus to the trigger after choosing an item", () => {
  open();
  fireEvent.click(q().getByRole("menuitem", { name: "Pin" }));
  expect(onSelect).toHaveBeenCalled();
  expect(document.activeElement).toBe(q().getByRole("button", { name: "More room actions" }));
});
