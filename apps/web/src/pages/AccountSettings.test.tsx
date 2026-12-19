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
import { resetLocalProfileForTests } from "../api/local-profile";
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
let quotaSetting: { pollingEnabled: boolean; display: "used" | "left" };
let quotaPuts: unknown[];

function serve(overrides: (url: string, init?: RequestInit) => Response | undefined = () => undefined) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const custom = overrides(url, init);
    if (custom) return custom;
    if (url === "/api/me/durable-mode") return Response.json({ enabled: true });
    if (url === "/api/me/profile") return Response.json({ name: null, email: null, photoUrl: null, gravatarUrl: null });
    if (url === "/api/admin/model-quota" && method === "GET") return Response.json({ generatedAt: 1, ...quotaSetting, logins: [] });
    if (url === "/api/admin/model-quota" && method === "PUT") {
      const change = JSON.parse(String(init?.body)) as { enabled?: boolean; display?: "used" | "left" };
      quotaPuts.push(change);
      quotaSetting = { pollingEnabled: change.enabled ?? quotaSetting.pollingEnabled, display: change.display ?? quotaSetting.display };
      return Response.json(quotaSetting);
    }
    if (url === "/api/relay/gateways") return Response.json({ gateways: [{ name: "Studio" }] });
    if (url === "/api/rooms?archived=1") return Response.json({ items: local });
    if (url === "/api/relay/gateways/Studio/api/rooms?archived=1") return Response.json({ items: linked });
    calls.push(`${method} ${url}`);
    return Response.json({ ok: true });
  }));
}

beforeEach(() => {
  calls = [];
  quotaSetting = { pollingEnabled: true, display: "used" };
  quotaPuts = [];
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
  resetLocalProfileForTests();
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
    expect(page.getByText("Archived rooms leave the sidebar. Open one to read it, or restore it.")).toBeTruthy();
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

  it("shows relative dates for rooms archived weeks or months ago", async () => {
    local = [
      row("orchard", "Orchard", "owner", hoursAgo(14 * 24)),
      row("meadow", "Meadow", "read", hoursAgo(35 * 24)),
    ];
    linked = [row("vineyard", "Vineyard", "owner", hoursAgo(65 * 24))];
    serve();
    const page = mount();
    expect(await page.findByText("Archived 2 weeks ago")).toBeTruthy();
    expect(page.getByText("Archived last month")).toBeTruthy();
    expect(page.getByText("Studio · Archived 2 months ago")).toBeTruthy();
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
  localStorage.removeItem("mage:detail-level");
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
    expect(localStorage.getItem("mage:detail-level")).toBe("full");

    setCapabilitiesForTests({ multiUser: true, user: { id: "reader", role: "user" } });
    expect(page.queryByRole("radiogroup", { name: "Conversation detail" })).toBeNull();
    expect(localStorage.getItem("mage:detail-level")).toBe("full");
    setCapabilitiesForTests({ multiUser: true, user: { id: "owner", role: "superadmin" } });
    expect(page.getByRole("radio", { name: "Full", checked: true })).toBeTruthy();
  } finally {
    setCapabilitiesForTests({ multiUser: false });
    setDetailLevel("simple");
  }
});

describe("Usage limits setting", () => {
  it("sits below Conversation detail and shows the used/left choice only while on", async () => {
    serve();
    const page = mount();
    const toggle = await page.findByRole("switch", { name: "Usage limits" });
    const detail = page.getByRole("radiogroup", { name: "Conversation detail" });
    expect(detail.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(page.getByRole("radiogroup", { name: "Show usage as" })).toBeTruthy();

    fireEvent.click(toggle);
    await waitFor(() => expect(page.queryByRole("radiogroup", { name: "Show usage as" })).toBeNull());
    expect(quotaPuts).toEqual([{ enabled: false }]);
    await waitFor(() => expect(toggle.getAttribute("aria-busy")).toBe("false"));
    fireEvent.click(toggle);
    expect(await page.findByRole("radiogroup", { name: "Show usage as" })).toBeTruthy();
    expect(quotaPuts).toEqual([{ enabled: false }, { enabled: true }]);
  });

  it("saves Left and Used by click or arrow keys", async () => {
    quotaSetting = { pollingEnabled: true, display: "left" };
    serve();
    const page = mount();
    const group = within(await page.findByRole("radiogroup", { name: "Show usage as" }));
    const left = group.getByRole("radio", { name: "Left", checked: true });
    expect(left.tabIndex).toBe(0);
    left.focus();
    fireEvent.keyDown(left, { key: "ArrowLeft" });
    const used = group.getByRole("radio", { name: "Used", checked: true });
    expect(used).toBe(document.activeElement);
    await waitFor(() => expect(quotaPuts).toEqual([{ display: "used" }]));
    fireEvent.click(used);
    fireEvent.click(group.getByRole("radio", { name: "Left" }));
    await waitFor(() => expect(quotaPuts).toEqual([{ display: "used" }, { display: "left" }]));
    expect(group.getByRole("radio", { name: "Left", checked: true })).toBeTruthy();
  });

  it("reverts and says so when saving fails", async () => {
    serve((url, init) => url === "/api/admin/model-quota" && init?.method === "PUT" ? new Response(null, { status: 500 }) : undefined);
    const page = mount();
    const group = within(await page.findByRole("radiogroup", { name: "Show usage as" }));
    fireEvent.click(group.getByRole("radio", { name: "Left" }));
    expect((await page.findByRole("alert")).textContent).toBe("Could not save. Try again.");
    expect(group.getByRole("radio", { name: "Used", checked: true })).toBeTruthy();
  });

  it("rolls back to the saved setting when a queued save fails after an earlier one succeeded", async () => {
    let puts = 0;
    serve((url, init) => url === "/api/admin/model-quota" && init?.method === "PUT" && ++puts === 2 ? new Response(null, { status: 500 }) : undefined);
    const page = mount();
    const group = within(await page.findByRole("radiogroup", { name: "Show usage as" }));
    fireEvent.click(group.getByRole("radio", { name: "Left" }));
    // Clicked while the Left save is in flight: queued, then rejected by the gateway.
    fireEvent.click(group.getByRole("radio", { name: "Used" }));
    expect((await page.findByRole("alert")).textContent).toBe("Could not save. Try again.");
    expect(quotaPuts).toEqual([{ display: "left" }]);
    await waitFor(() => expect(group.getByRole("radio", { name: "Left", checked: true })).toBeTruthy());
    // Used is selectable again, so the user can retry.
    fireEvent.click(group.getByRole("radio", { name: "Used" }));
    await waitFor(() => expect(quotaPuts).toEqual([{ display: "left" }, { display: "used" }]));
    expect(group.getByRole("radio", { name: "Used", checked: true })).toBeTruthy();
  });

  it("stays hidden when the gateway refuses the quota setting", async () => {
    serve((url) => url === "/api/admin/model-quota" ? new Response(null, { status: 403 }) : undefined);
    const page = mount();
    await page.findByText("Natural conversations");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(page.queryByRole("switch", { name: "Usage limits" })).toBeNull();
  });
});

it("saves profile fields on blur and Enter, restores on Escape, and rejects clearing a saved field", async () => {
  setCapabilitiesForTests({ multiUser: false });
  let profile = { name: null, email: null, photoUrl: null, gravatarUrl: null };
  const writes: unknown[] = [];
  serve((path, init) => {
    if (path !== "/api/me/profile") return;
    if (init?.method === "PATCH") {
      const change = JSON.parse(String(init.body));
      writes.push(change);
      profile = { ...profile, ...change };
    }
    return Response.json(profile);
  });
  const page = mount();
  const name = await page.findByRole("textbox", { name: "Name" }) as HTMLInputElement;
  const email = page.getByRole("textbox", { name: "Email" }) as HTMLInputElement;
  await waitFor(() => expect(name.disabled).toBe(false));
  name.focus();
  fireEvent.input(name, { target: { value: "  Alex Moreau  " } });
  name.blur();
  await page.findByText("Saved");
  expect(name.value).toBe("Alex Moreau");
  fireEvent.input(email, { target: { value: "alex@example.com" } });
  fireEvent.keyDown(email, { key: "Enter" });
  await waitFor(() => expect(page.getAllByText("Saved")).toHaveLength(2));
  expect(writes).toEqual([{ name: "Alex Moreau" }, { email: "alex@example.com" }]);

  fireEvent.input(name, { target: { value: "Changed" } });
  fireEvent.keyDown(name, { key: "Escape" });
  expect(name.value).toBe("Alex Moreau");
  name.focus();
  fireEvent.input(name, { target: { value: "" } });
  name.blur();
  expect(page.getByText("Enter your name.")).toBeTruthy();
  expect(name.getAttribute("aria-invalid")).toBe("true");
  expect(writes).toHaveLength(2);
});

it("reports the photo source, rejects unsuitable files, and restores Gravatar on remove", async () => {
  setCapabilitiesForTests({ multiUser: false });
  const image = "https://gravatar.com/avatar/example?s=256&d=404";
  const values = {
    name: null,
    email: null as string | null,
    photoUrl: null as string | null,
    gravatarUrl: null as string | null,
  };
  const writes: string[] = [];
  serve((path, init) => {
    if (!path.startsWith("/api/me/profile")) return;
    if (init?.method === "PATCH") {
      values.email = JSON.parse(String(init.body)).email;
      values.gravatarUrl = image;
    }
    if (init?.method === "PUT") {
      writes.push("PUT");
      values.photoUrl = "/api/me/profile/photo?v=1";
    }
    if (init?.method === "DELETE") {
      writes.push("DELETE");
      values.photoUrl = null;
    }
    return Response.json(values);
  });
  const page = mount();
  expect(await page.findByText("Upload a photo, or add your email below to use your Gravatar.")).toBeTruthy();
  const email = page.getByRole("textbox", { name: "Email" }) as HTMLInputElement;
  await waitFor(() => expect(email.disabled).toBe(false));
  fireEvent.input(email, { target: { value: "alex@example.com" } });
  fireEvent.keyDown(email, { key: "Enter" });
  await page.findByText("No photo yet. Upload one here, or add one on Gravatar for your email.");
  const avatar = () => root.querySelector(".profile-settings-avatar img")!;
  expect(avatar().getAttribute("src")).toBe(image);
  fireEvent.load(avatar());
  expect(page.getByText("From Gravatar, for alex@example.com.")).toBeTruthy();

  const picker = root.querySelector('input[type="file"]')!;
  fireEvent.change(picker, { target: { files: [new File(["bad"], "bad.svg", { type: "image/svg+xml" })] } });
  expect(page.getByText("Use a PNG, JPEG, WebP or GIF image under 5 MB.")).toBeTruthy();
  expect(writes).toEqual([]);
  fireEvent.change(picker, { target: { files: [new File(["png"], "photo.png", { type: "image/png" })] } });
  await page.findByText("Your uploaded photo. Remove it to go back to your Gravatar or the default icon.");
  expect(avatar().getAttribute("src")).toBe("/api/me/profile/photo?v=1");
  expect(page.getByRole("button", { name: "Change photo" })).toBeTruthy();
  fireEvent.click(page.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(avatar().getAttribute("src")).toBe(image));
  fireEvent.load(avatar());
  expect(page.getByText("From Gravatar, for alex@example.com.")).toBeTruthy();
  expect(writes).toEqual(["PUT", "DELETE"]);
});

it("keeps local profile fields hidden in multi-user General settings", () => {
  setCapabilitiesForTests({ multiUser: true, user: { id: "profile-settings-member" } });
  serve();
  const page = mount();
  expect(page.queryByRole("textbox", { name: "Name" })).toBeNull();
  expect(page.queryByRole("textbox", { name: "Email" })).toBeNull();
  expect(page.queryByRole("button", { name: "Upload photo" })).toBeNull();
  expect(fetch).not.toHaveBeenCalledWith("/api/me/profile", expect.anything());
});
