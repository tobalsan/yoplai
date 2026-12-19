// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import type { RoomDetail } from "../../api/rooms";
import type { createRoomDirectory } from "../../lib/room-agents";
import { ActionMenu as Menu } from "../ui/ActionMenu";
import { AddAgent, FileDropZone, RoomPanel } from "./RoomPanel";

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

it("still opens the file dialog from the Files Upload button", () => {
  const onUpload = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const person = { id: "u1", name: "Ada" };
  const detail = { id: "r1", name: "Harvest", role: "owner", ownerUserId: "u1", owner: person, people: [person], agents: [], shares: [] } as unknown as RoomDetail;
  const directory = { available: () => [], profile: () => undefined, loading: () => false, refresh: () => undefined } as unknown as ReturnType<typeof createRoomDirectory>;
  const stop = render(() => <RoomPanel room={{ id: "r1" }} detail={detail} agents={[]} directory={directory} multiUser={false}
    status={{}} filesRequest={1} onOpenRun={() => undefined} files={{ items: [] }} filesLoading={false} filesError={false}
    onRefresh={async () => true} onRefreshFiles={() => undefined} onUpload={onUpload} onDropFiles={() => undefined}
    uploading={false} onShare={() => undefined} onClose={() => undefined} onExit={() => undefined} />, host);
  fireEvent.click(within(host).getByRole("button", { name: "Upload" }));
  expect(onUpload).toHaveBeenCalledOnce();
  stop();
  host.remove();
});

it("shows a borrowed agent in the add picker with its avatar, short gateway label and description", () => {
  const borrowed = {
    id: "iris@Thinhs-MacBook-Pro.local", name: "Iris", borrowed: true, wireId: "iris@Thinhs-MacBook-Pro.local",
    avatar: "data:image/png;base64,iVBORw0KGgo=", role: "Checks the beds",
  };
  const view = document.createElement("div");
  document.body.append(view);
  const stop = render(() => <AddAgent options={[borrowed]} loading={false} disabled={false} onAdd={() => {}} />, view);
  try {
    fireEvent.click(within(view).getByRole("button", { name: "Add agent" }));
    const row = within(view).getByRole("button", { name: /Iris/ });
    expect(within(row).getByText("Iris · Thinhs-MacBook-Pro")).toBeTruthy();
    expect(within(row).getByText("Checks the beds")).toBeTruthy();
    expect(within(row).getByRole("presentation", { hidden: true }).getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(row.textContent).not.toContain(".local");
  } finally { stop(); view.remove(); }
});

it("shows live room agent status and counts elapsed time from the request", async () => {
  const agent = (id: string, name: string) => ({ id, name, wireId: id });
  const agents = [agent("pilot", "Pilot"), agent("scout", "Scout"), agent("scribe", "Scribe")];
  const person = { id: "gardener", name: "Ellis" };
  const detail = { id: "orchard", name: "Orchard", role: "read", ownerUserId: person.id, owner: person, people: [person], agents, shares: [] } as RoomDetail;
  const directory = { available: () => [], loading: () => false, refresh: () => undefined } as unknown as ReturnType<typeof createRoomDirectory>;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-19T08:01:12Z"));
  const fetchRequest = vi.fn(async (_url: string) => Response.json({
    id: "r_7", role: "user", text: "Count the pears", timestamp: Date.parse("2026-12-19T08:00:00Z"),
  }));
  vi.stubGlobal("fetch", fetchRequest);
  const onOpenRun = vi.fn();
  const stop = render(() => <RoomPanel room={{ id: "orchard" }} detail={detail} agents={agents} directory={directory} multiUser={false}
    status={{
      roomRuns: [{ agentId: "pilot", messageId: "r_7", runId: "run-1", startedBy: person }],
      roomQueued: [{ agentId: "scout", messageId: "r_8" }],
    }}
    filesLoading={false} filesError={false} onRefresh={async () => true} onRefreshFiles={() => undefined}
    onUpload={() => undefined} onDropFiles={() => undefined} uploading={false} onShare={() => undefined}
    onOpenRun={onOpenRun} onClose={() => undefined} onExit={() => undefined} />, root);
  try {
    await vi.advanceTimersByTimeAsync(0);
    const working = q().getByRole("button", { name: "Pilot is working. Open the run" });
    expect(within(working).getByText("1:12")).toBeTruthy();
    expect(q().getByText("Received")).toBeTruthy();
    expect(q().getByText("Free")).toBeTruthy();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(within(working).getByText("1:13")).toBeTruthy();
    expect(fetchRequest.mock.calls.filter(([url]) => url === "/api/rooms/orchard/feed/messages/r_7")).toHaveLength(1);
    fireEvent.click(working);
    expect(onOpenRun).toHaveBeenCalledWith({ agentId: "pilot", name: "Pilot", messageId: "r_7", runId: "run-1" });
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});
