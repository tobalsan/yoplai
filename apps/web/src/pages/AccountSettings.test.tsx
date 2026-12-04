// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "solid-js/web";
import { fireEvent, waitFor, within } from "@testing-library/dom";

const { navigateMock, showToastMock, refreshRoomsMock } = vi.hoisted(() => ({
  navigateMock: vi.fn(), showToastMock: vi.fn(), refreshRoomsMock: vi.fn(),
}));

vi.mock("@solidjs/router", () => ({ useNavigate: () => navigateMock }));
vi.mock("../lib/toast", () => ({ showToast: showToastMock }));
vi.mock("../lib/rooms", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/rooms")>(), refreshRooms: refreshRoomsMock,
}));

import { saveDurableMode } from "../api/durable-mode";
import { setCapabilitiesForTests } from "../lib/capabilities";
import { setDetailLevel } from "../lib/detail-level";
import { AccountSettings } from "./AccountSettings";

const hoursAgo = (hours: number) => Date.now() - hours * 3_600_000;
const row = (id: string, name: string, role: "owner" | "write" | "read", archivedAt: number) =>
  ({ id, name, role, ownerUserId: "u1", archived: true, archivedAt, pinned: false, unread: false, working: false });

let root: HTMLDivElement;
let dispose: () => void;
let calls: string[];
let local: ReturnType<typeof row>[];
let linked: ReturnType<typeof row>[];

function serve(overrides: (url: string, init?: RequestInit) => Response | undefined = () => undefined) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const custom = overrides(url, init);
    if (custom) return custom;
    if (url === "/api/me/durable-mode") return Response.json({ enabled: true });
    if (url === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Studio" }] });
    if (url === "/api/rooms?archived=1") return Response.json({ items: local });
    if (url === "/api/relay/gateways/Studio/api/rooms?archived=1") return Response.json({ items: linked });
    calls.push(`${method} ${url}`);
    return Response.json({ ok: true });
  }));
}

beforeEach(() => {
  calls = [];
  local = [row("orchard", "Orchard", "owner", hoursAgo(3)), row("meadow", "Meadow", "read", hoursAgo(50))];
  linked = [row("vineyard", "Vineyard", "owner", hoursAgo(1))];
  navigateMock.mockReset();
  showToastMock.mockReset();
  refreshRoomsMock.mockReset();
  root = document.createElement("div");
  document.body.appendChild(root);
});

afterEach(() => {
  dispose?.();
  root.remove();
  vi.unstubAllGlobals();
});

const mount = () => { dispose = render(() => <AccountSettings />, root); return within(root); };
const rowOf = async (page: ReturnType<typeof mount>, name: string) =>
  within((await page.findByText(name)).closest("li") as HTMLElement);

describe("Archived rooms section", () => {
  it("lists archived rooms of every gateway and offers restore and delete to owners only", async () => {
    serve();
    const page = mount();
    const orchard = await rowOf(page, "Orchard");
    expect(orchard.getByText(/Archived 3h ago/)).toBeTruthy();
    expect(orchard.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(orchard.getByRole("button", { name: "Restore" })).toBeTruthy();
    expect(orchard.getByRole("button", { name: "Delete" })).toBeTruthy();

    const meadow = await rowOf(page, "Meadow");
    expect(meadow.getByText(/Archived 2d ago/)).toBeTruthy();
    expect(meadow.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(meadow.queryByRole("button", { name: "Restore" })).toBeNull();
    expect(meadow.queryByRole("button", { name: "Delete" })).toBeNull();

    const vineyard = await rowOf(page, "Vineyard");
    expect(vineyard.getByText(/Studio/)).toBeTruthy();
    expect(vineyard.getByText(/Archived 1h ago/)).toBeTruthy();
  });

  it("opens an archived room on its own gateway", async () => {
    serve();
    const page = mount();
    fireEvent.click((await rowOf(page, "Vineyard")).getByRole("button", { name: "Open" }));
    expect(navigateMock).toHaveBeenCalledWith("/rooms/Studio/vineyard");
    fireEvent.click((await rowOf(page, "Orchard")).getByRole("button", { name: "Open" }));
    expect(navigateMock).toHaveBeenCalledWith("/rooms/orchard");
  });

  it("restores a room, removes its row and refreshes the sidebar", async () => {
    serve();
    const page = mount();
    fireEvent.click((await rowOf(page, "Vineyard")).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(page.queryByText("Vineyard")).toBeNull());
    expect(calls).toEqual(["DELETE /api/relay/gateways/Studio/api/rooms/vineyard/archive"]);
    expect(refreshRoomsMock).toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledWith("Room restored", "success");
    expect(page.getByText("Orchard")).toBeTruthy();
  });

  it("deletes a room only after confirmation", async () => {
    serve();
    const page = mount();
    fireEvent.click((await rowOf(page, "Orchard")).getByRole("button", { name: "Delete" }));
    const dialog = within(await within(document.body).findByRole("alertdialog", { name: "Delete archived room?" }));
    expect(dialog.getByText("This will permanently delete the room and all its history.")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(within(document.body).queryByRole("alertdialog")).toBeNull());
    expect(calls).toEqual([]);

    fireEvent.click((await rowOf(page, "Orchard")).getByRole("button", { name: "Delete" }));
    fireEvent.click(within(await within(document.body).findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(page.queryByText("Orchard")).toBeNull());
    expect(calls).toEqual(["DELETE /api/rooms/orchard"]);
    expect(refreshRoomsMock).toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledWith("Room deleted", "success");
  });

  it("keeps the row and shows the error when restoring fails", async () => {
    serve((url, init) => url === "/api/rooms/orchard/archive" && init?.method === "DELETE"
      ? Response.json({ error: "Insufficient room access" }, { status: 403 }) : undefined);
    const page = mount();
    fireEvent.click((await rowOf(page, "Orchard")).getByRole("button", { name: "Restore" }));
    expect((await page.findByRole("alert")).textContent).toContain("Insufficient room access");
    expect(page.getByText("Orchard")).toBeTruthy();
  });

  it("says so when no room is archived", async () => {
    local = [];
    linked = [];
    serve();
    const page = mount();
    expect(await page.findByText("No archived rooms.")).toBeTruthy();
  });

  it("shows a load error with a retry", async () => {
    let failing = true;
    serve((url) => url === "/api/rooms?archived=1" && failing ? Response.json({ error: "down" }, { status: 500 }) : undefined);
    const page = mount();
    expect((await page.findByText(/Could not load archived rooms/)).textContent).toContain("down");
    failing = false;
    fireEvent.click(page.getByRole("button", { name: "Retry archived rooms" }));
    expect(await page.findByText("Orchard")).toBeTruthy();
  });

  it("reports linked gateways that cannot be read instead of showing a partial list as complete", async () => {
    serve((url) => url === "/api/relay/gateways" ? Response.json({ error: "down" }, { status: 500 }) : undefined);
    const page = mount();
    expect(await page.findByText("Orchard")).toBeTruthy();
    expect((await page.findByRole("alert")).textContent).toContain("Could not load archived rooms from linked gateways.");
    expect(page.queryByText("No archived rooms.")).toBeNull();
  });

  it("stays hidden while Durable mode is off", async () => {
    // The preference is cached per account, so switch it off through the API first.
    serve((url, init) => url === "/api/me/durable-mode" && init?.method === "PUT"
      ? Response.json({ enabled: JSON.parse(String(init.body)).enabled }) : undefined);
    await saveDurableMode(false);
    try {
      const page = mount();
      await waitFor(() => expect(page.getByRole("switch").getAttribute("aria-checked")).toBe("false"));
      expect(page.queryByText("Archived rooms")).toBeNull();
      expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("archived=1"), expect.anything());
    } finally {
      await saveDurableMode(true);
    }
  });
});

it("lets an eligible user choose Conversation detail with arrow keys and keeps the saved value for members", () => {
  setCapabilitiesForTests({ multiUser: false });
  setDetailLevel("simple");
  localStorage.removeItem("yoplai:detail-level");
  serve();
  const page = mount();
  try {
    expect(page.getByRole("heading", { level: 1, name: "General" })).toBeTruthy();
    const group = within(page.getByRole("radiogroup", { name: "Conversation detail" }));
    const simple = group.getByRole("radio", { name: "Simple", checked: true });
    const full = group.getByRole("radio", { name: "Full", checked: false });
    expect(simple.tabIndex).toBe(0);
    expect(full.tabIndex).toBe(-1);
    simple.focus();
    fireEvent.keyDown(simple, { key: "ArrowRight" });
    expect(group.getByRole("radio", { name: "Full", checked: true })).toBe(document.activeElement);
    expect(localStorage.getItem("yoplai:detail-level")).toBe("full");

    setCapabilitiesForTests({ multiUser: true, user: { id: "reader", role: "user" } });
    expect(page.queryByRole("radiogroup", { name: "Conversation detail" })).toBeNull();
    expect(localStorage.getItem("yoplai:detail-level")).toBe("full");
    setCapabilitiesForTests({ multiUser: true, user: { id: "owner", role: "superadmin" } });
    expect(page.getByRole("radio", { name: "Full", checked: true })).toBeTruthy();
  } finally {
    setCapabilitiesForTests({ multiUser: false });
    setDetailLevel("simple");
  }
});
