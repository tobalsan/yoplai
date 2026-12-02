// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { FileDropZone, Menu } from "./RoomPanel";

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

function dropTarget(uploading = false) {
  const onDropFiles = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const stop = render(() => <FileDropZone uploading={uploading} onDropFiles={onDropFiles}>
    <ul><li>harvest.mp4</li></ul>
  </FileDropZone>, host);
  const zone = within(host).getByText("harvest.mp4").closest("[role=group]") as HTMLElement;
  return { onDropFiles, zone, row: within(host).getByText("harvest.mp4"), text: within(host), done: () => { stop(); host.remove(); } };
}

const files = [new File(["a"], "one.mp4", { type: "video/mp4" }), new File(["b"], "two.mov", { type: "video/quicktime" })];
const carrying = { dataTransfer: { types: ["Files"], files } };

it("highlights the Files section while files are dragged over it and clears on leave", () => {
  const { zone, row, text, done } = dropTarget();
  expect(text.queryByText("Drop files to upload")).toBeNull();
  fireEvent.dragEnter(zone, carrying);
  fireEvent.dragOver(zone, carrying);
  expect(text.getByText("Drop files to upload")).toBeTruthy();
  // Moving onto a child row fires leave on the zone's previous element and enter on the child: no flicker.
  fireEvent.dragEnter(row, carrying);
  fireEvent.dragLeave(zone, carrying);
  expect(text.getByText("Drop files to upload")).toBeTruthy();
  fireEvent.dragLeave(row, carrying);
  expect(text.queryByText("Drop files to upload")).toBeNull();
  done();
});

it("uploads every dropped file together and clears the highlight", () => {
  const { zone, onDropFiles, text, done } = dropTarget();
  fireEvent.dragEnter(zone, carrying);
  const drop = fireEvent.drop(zone, carrying);
  expect(drop).toBe(false); // default prevented, so the browser does not open the file
  expect(onDropFiles).toHaveBeenCalledOnce();
  expect(onDropFiles.mock.calls[0]![0].map((file: File) => file.name)).toEqual(["one.mp4", "two.mov"]);
  expect(text.queryByText("Drop files to upload")).toBeNull();
  done();
});

it("ignores drops and shows no highlight while an upload runs", () => {
  const { zone, onDropFiles, text, done } = dropTarget(true);
  fireEvent.dragEnter(zone, carrying);
  expect(text.queryByText("Drop files to upload")).toBeNull();
  expect(fireEvent.drop(zone, carrying)).toBe(false);
  expect(onDropFiles).not.toHaveBeenCalled();
  done();
});

it("does nothing for drags that carry no files", () => {
  const { zone, onDropFiles, text, done } = dropTarget();
  const textDrag = { dataTransfer: { types: ["text/plain"], files: [] } };
  fireEvent.dragEnter(zone, textDrag);
  expect(text.queryByText("Drop files to upload")).toBeNull();
  expect(fireEvent.drop(zone, textDrag)).toBe(true);
  expect(onDropFiles).not.toHaveBeenCalled();
  done();
});
