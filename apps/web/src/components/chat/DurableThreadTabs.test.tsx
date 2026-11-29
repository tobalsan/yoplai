// @vitest-environment jsdom
import { fireEvent, getByRole, getByText, queryByRole, queryByText } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { delegateEvents, render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DurableThread } from "../../api/durable";
import { setImpersonationStatus } from "../ImpersonationBanner";
import { createDurableThreads, DurableThreadTabs, filterThreads, formatThreadAge } from "./DurableThreadTabs";

const first = { id: "glaze", title: "Matte glaze", preview: "Try a thin coat.", createdAt: 1, lastActivityAt: 1, closed: true, generation: 1 };
const second = { ...first, id: "kiln", title: "Kiln schedule", preview: "Glaze is ready." };
let dispose: (() => void) | undefined;

beforeEach(() => delegateEvents(["click", "input", "keydown"]));
afterEach(() => {
  dispose?.();
  setImpersonationStatus(null);
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function mount(items: DurableThread[] = [first, second]) {
  const [active, select] = createSignal<string>();
  const [currentItems, setItems] = createSignal(items);
  const threads = {
    items: currentItems, active, select,
    busy: () => false, error: () => "", refresh: vi.fn(),
    open: vi.fn(async (_id: string) => {}), start: vi.fn(async () => {}), close: vi.fn(async (_thread: DurableThread) => {}),
    remove: vi.fn(async (_thread: DurableThread) => true),
  };
  dispose = render(() => <DurableThreadTabs agentId="studio" threads={threads} />, document.body);
  const trigger = getByRole(document.body, "button", { name: /^Threads/ });
  return { threads, trigger, setItems, menu: () => getByRole(document.body, "menu", { name: "Closed threads" }) };
}

it("confirms deletion in the row and restores focus on Cancel or Escape", () => {
  const { trigger, menu } = mount();
  trigger.click();
  const row = () => getByRole(menu(), "menuitem", { name: /Matte glaze/ });
  const trash = () => getByRole(menu(), "button", { name: "Delete Matte glaze" });
  expect(trash().parentElement).toBe(row().parentElement);
  expect(trash().tabIndex).toBe(-1);
  expect(getByRole(menu(), "button", { name: "Delete Kiln schedule" })).toBeTruthy();

  trash().click();
  const confirmation = () => getByRole(menu(), "group", { name: "Delete Matte glaze" });
  expect(getByText(confirmation(), "Delete for good?")).toBeTruthy();
  expect(queryByRole(menu(), "menuitem", { name: /Matte glaze/ })).toBeNull();
  expect(document.activeElement).toBe(getByRole(confirmation(), "button", { name: "Delete" }));
  getByRole(confirmation(), "button", { name: "Cancel" }).click();
  expect(document.activeElement).toBe(row());

  trash().click();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(document.activeElement).toBe(row());
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
});

it("updates the count and focus after deleting threads, including a 404 on retry", async () => {
  let saved = [first, second];
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/agents/studio/threads" && !init?.method) return Response.json(saved);
    if (init?.method === "DELETE") {
      requests.push(path);
      const id = path.split("/").at(-1);
      saved = saved.filter((thread) => thread.id !== id);
      return new Response(null, { status: id === "glaze" ? 204 : 404 });
    }
    return new Response(null, { status: 500 });
  }));
  dispose = render(() => {
    const [active, select] = createSignal<string>();
    const threads = createDurableThreads(() => "studio", active, select);
    return <DurableThreadTabs agentId="studio" threads={threads} />;
  }, document.body);

  const trigger = getByRole(document.body, "button", { name: /^Threads/ });
  trigger.click();
  const menu = getByRole(document.body, "menu", { name: "Closed threads" });
  await vi.waitFor(() => getByRole(menu, "button", { name: "Delete Matte glaze" })).then((trash) => trash.click());
  getByRole(menu, "button", { name: "Delete" }).click();
  await vi.waitFor(() => expect(document.activeElement).toBe(getByRole(menu, "menuitem", { name: /Kiln schedule/ })));
  expect(queryByRole(menu, "menuitem", { name: /Matte glaze/ })).toBeNull();
  expect(getByText(document.body, "Closed threads").textContent).toBe("Closed threads 1");

  getByRole(menu, "button", { name: "Delete Kiln schedule" }).click();
  getByRole(menu, "button", { name: "Delete" }).click();
  await vi.waitFor(() => expect(getByText(menu, "No closed threads")).toBeTruthy());
  expect(document.activeElement).toBe(getByRole(menu, "menuitem", { name: "New thread" }));
  expect(getByText(document.body, "Closed threads").textContent?.trim()).toBe("Closed threads");
  expect(requests).toEqual(["/api/agents/studio/threads/glaze", "/api/agents/studio/threads/kiln"]);
});

it("shows a pending delete and lets the user retry an inline failure", async () => {
  const { trigger, menu, threads, setItems } = mount();
  let reject!: (error: Error) => void;
  threads.remove.mockImplementationOnce(() => new Promise<boolean>((_, fail) => { reject = fail; }));
  threads.remove.mockImplementationOnce(async () => {
    setItems([second]);
    return true;
  });
  trigger.click();
  getByRole(menu(), "button", { name: "Delete Matte glaze" }).click();
  getByRole(menu(), "button", { name: "Delete" }).click();
  expect(getByRole(menu(), "img", { name: "Deleting" })).toBeTruthy();
  expect(getByRole(menu(), "button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);

  reject(new DOMException("Request timed out", "TimeoutError"));
  const alert = await vi.waitFor(() => getByRole(menu(), "alert"));
  expect(getByText(alert, "Couldn’t delete this thread.")).toBeTruthy();
  expect(getByRole(menu(), "menuitem", { name: /Matte glaze/ })).toBeTruthy();
  expect(queryByRole(document.body, "alert")).toBe(alert);
  getByRole(alert, "button", { name: "Try again" }).click();
  expect(queryByRole(menu(), "alert")).toBeNull();
  expect(document.activeElement).toBe(getByRole(menu(), "button", { name: "Delete" }));
  getByRole(menu(), "button", { name: "Delete" }).click();
  await vi.waitFor(() => expect(queryByRole(menu(), "menuitem", { name: /Matte glaze/ })).toBeNull());
  expect(threads.remove).toHaveBeenCalledTimes(2);
});

it("opens one confirmation at a time and moves past it with the arrow keys", () => {
  const { trigger, menu, threads } = mount();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const glaze = () => getByRole(menu(), "menuitem", { name: /Matte glaze/ });
  const kiln = () => getByRole(menu(), "menuitem", { name: /Kiln schedule/ });

  fireEvent.keyDown(glaze(), { key: "Backspace" });
  expect(queryByRole(document.body, "searchbox")).toBeNull();
  const deleteButton = () => getByRole(menu(), "button", { name: "Delete" });
  expect(document.activeElement).toBe(deleteButton());
  fireEvent.keyDown(deleteButton(), { key: "ArrowDown" });
  expect(document.activeElement).toBe(kiln());
  expect(queryByRole(menu(), "group")).toBeNull();

  fireEvent.keyDown(kiln(), { key: "Delete" });
  getByRole(menu(), "button", { name: "Delete Matte glaze" }).click();
  expect(queryByRole(menu(), "group", { name: "Delete Kiln schedule" })).toBeNull();
  expect(getByRole(menu(), "group", { name: "Delete Matte glaze" })).toBeTruthy();
  getByRole(document.body, "button", { name: "Search closed threads" }).click();
  expect(queryByRole(menu(), "group")).toBeNull();
  expect(threads.remove).not.toHaveBeenCalled();
});

it("hides delete actions during impersonation and a pending reopen", async () => {
  const { trigger, menu, threads } = mount();
  setImpersonationStatus({ active: true, admin: { id: "admin" }, target: { id: "member", email: null, name: null } });
  trigger.click();
  expect(queryByRole(menu(), "button", { name: /^Delete / })).toBeNull();
  setImpersonationStatus({ active: false });
  expect(getByRole(menu(), "button", { name: "Delete Matte glaze" })).toBeTruthy();

  let finish!: () => void;
  threads.open.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  getByRole(menu(), "menuitem", { name: /Kiln schedule/ }).click();
  expect(getByRole(menu(), "img", { name: "Reopening" })).toBeTruthy();
  expect(queryByRole(menu(), "button", { name: /^Delete / })).toBeNull();
  finish();
  await vi.waitFor(() => expect(queryByRole(document.body, "menu")).toBeNull());
});

it("toggles title search, filters and highlights matches, and restores rows on Escape", () => {
  const { trigger, menu } = mount();
  trigger.click();
  expect(queryByRole(document.body, "searchbox")).toBeNull();
  const search = () => getByRole(document.body, "button", { name: "Search closed threads" });
  search().click();
  const input = getByRole(document.body, "searchbox", { name: "Search closed threads" });
  expect(document.activeElement).toBe(input);

  fireEvent.input(input, { target: { value: " GLAZE " } });
  expect(getByRole(menu(), "menuitem", { name: /Matte glaze/i })).toBeTruthy();
  expect(queryByRole(menu(), "menuitem", { name: /Kiln schedule/i })).toBeNull();
  expect(getByText(menu(), "glaze", { selector: "mark" })).toBeTruthy();
  expect(getByText(menu(), first.preview)).toBeTruthy();

  fireEvent.keyDown(input, { key: "Escape" });
  expect(queryByRole(document.body, "searchbox")).toBeNull();
  expect(document.activeElement).toBe(search());
  expect(getByRole(menu(), "menuitem", { name: /Kiln schedule/i })).toBeTruthy();
  expect(queryByText(menu(), "glaze", { selector: "mark" })).toBeNull();
});

it("moves focus through the rows and footer and waits for a keyboard reopen", async () => {
  const { trigger, menu, threads } = mount();
  let finish!: () => void;
  threads.open.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const glaze = getByRole(menu(), "menuitem", { name: /Matte glaze/i });
  const kiln = getByRole(menu(), "menuitem", { name: /Kiln schedule/i });
  const footer = getByRole(menu(), "menuitem", { name: "New thread" });
  expect(document.activeElement).toBe(glaze);
  fireEvent.keyDown(glaze, { key: "ArrowUp" });
  expect(document.activeElement).toBe(footer);
  fireEvent.keyDown(footer, { key: "ArrowDown" });
  expect(document.activeElement).toBe(glaze);
  fireEvent.keyDown(glaze, { key: "End" });
  expect(document.activeElement).toBe(footer);
  fireEvent.keyDown(footer, { key: "Home" });
  expect(document.activeElement).toBe(glaze);
  fireEvent.keyDown(glaze, { key: "ArrowDown" });
  expect(document.activeElement).toBe(kiln);
  // jsdom does not dispatch the native click for Enter on a focused button.
  fireEvent.click(kiln);
  expect(threads.open.mock.calls).toEqual([[second.id]]);
  expect(getByRole(kiln, "img", { name: "Reopening" })).toBeTruthy();
  expect(glaze.hasAttribute("disabled")).toBe(true);
  expect(footer.hasAttribute("disabled")).toBe(true);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");

  finish();
  await vi.waitFor(() => expect(queryByRole(document.body, "menu")).toBeNull());
  expect(document.activeElement).toBe(trigger);
});

it("starts search from the trigger and rows and reopens the first matching title from the input", async () => {
  const { trigger, menu, threads } = mount();
  trigger.focus();
  trigger.click();
  expect(document.activeElement).toBe(trigger);
  const input = () => getByRole(document.body, "searchbox") as HTMLInputElement;
  fireEvent.keyDown(trigger, { key: "k" });
  expect(input().value).toBe("k");
  expect(document.activeElement).toBe(input());
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  const kiln = getByRole(menu(), "menuitem", { name: /Kiln schedule/i });
  expect(document.activeElement).toBe(kiln);
  fireEvent.keyDown(kiln, { key: "ArrowUp" });
  expect(document.activeElement).toBe(input());

  getByRole(document.body, "button", { name: "Close search" }).click();
  expect(queryByRole(document.body, "searchbox")).toBeNull();
  const glaze = getByRole(menu(), "menuitem", { name: /Matte glaze/i });
  glaze.focus();
  fireEvent.keyDown(glaze, { key: "/" });
  expect(input().value).toBe("");
  fireEvent.input(input(), { target: { value: "cobalt" } });
  expect(getByText(menu(), "No matching threads")).toBeTruthy();
  getByRole(menu(), "button", { name: "Clear search" }).click();
  expect(input().value).toBe("");
  expect(document.activeElement).toBe(input());

  fireEvent.input(input(), { target: { value: "glaze" } });
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(threads.open.mock.calls).toEqual([[first.id]]);
  await vi.waitFor(() => expect(queryByRole(document.body, "menu")).toBeNull());
});

it("starts a thread from the empty popup and dismisses with Tab, Escape, or outside clicks", () => {
  const { trigger, menu, threads } = mount([]);
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(getByText(menu(), "No closed threads")).toBeTruthy();
  expect(queryByRole(document.body, "button", { name: "Search closed threads" })).toBeNull();
  const footer = () => getByRole(menu(), "menuitem", { name: "New thread" });
  expect(document.activeElement).toBe(footer());
  fireEvent.keyDown(footer(), { key: "Escape" });
  expect(document.activeElement).toBe(trigger);

  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  fireEvent.keyDown(footer(), { key: "Tab" });
  expect(queryByRole(document.body, "menu")).toBeNull();
  expect(document.activeElement).not.toBe(trigger);

  trigger.click();
  fireEvent.mouseDown(document.body);
  expect(queryByRole(document.body, "menu")).toBeNull();
  trigger.click();
  footer().click();
  expect(threads.start).toHaveBeenCalledOnce();
  expect(queryByRole(document.body, "menu")).toBeNull();
});

it("shares an open tab’s end slot between unread status and its close control", () => {
  const thread = { ...first, closed: false, lastActivityAt: Date.now() };
  const { threads } = mount([thread]);
  const mainItem = getByRole(document.body, "tab", { name: "Main" }).closest(".durable-thread-item");
  expect(mainItem).toBeTruthy();
  expect(queryByRole(mainItem as HTMLElement, "button")).toBeNull();

  const tab = getByRole(document.body, "tab", { name: thread.title });
  const item = tab.closest(".durable-thread-item") as HTMLElement;
  const close = getByRole(item, "button", { name: "Close Matte glaze" });
  const unread = getByRole(item, "img", { name: "Unread messages" });
  expect(close.closest(".durable-thread-end")).toBe(unread.closest(".durable-thread-end"));
  expect(close.getAttribute("tabindex")).toBe("-1");
  tab.click();
  expect(close.getAttribute("tabindex")).toBe("0");
  expect(queryByRole(item, "img", { name: "Unread messages" })).toBeNull();
  close.click();
  expect(threads.close.mock.calls).toEqual([[thread]]);
});

it("filters titles only, trimming whitespace and ignoring case", () => {
  expect(filterThreads([first, second], "  LaZe ")).toEqual([first]);
  expect(filterThreads([first, second], "  ")).toEqual([first, second]);
  expect(filterThreads([first, second], "thin coat")).toEqual([]);
});

it("formats activity in minutes, hours, yesterday, weekdays, and dates", () => {
  const now = new Date(2026, 10, 29, 12).getTime();
  const hour = 3_600_000;
  expect(formatThreadAge(now, now)).toBe("1m");
  expect(formatThreadAge(now - 5 * 60_000, now)).toBe("5m");
  expect(formatThreadAge(now - 2 * hour, now)).toBe("2h");
  expect(formatThreadAge(now - 26 * hour, now)).toBe("Yesterday");
  expect(formatThreadAge(new Date(2026, 10, 25, 12).getTime(), now)).toBe("Wed");
  expect(formatThreadAge(new Date(2026, 10, 20, 12).getTime(), now)).toBe("Nov 20");
});

it("keeps a closed row focused when a refresh replaces its title", async () => {
  const { trigger, menu, setItems, threads } = mount();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(document.activeElement).toBe(getByRole(menu(), "menuitem", { name: /Matte glaze/i }));

  setItems([{ ...first, title: "Glaze recipe" }, { ...second }]);
  const updated = getByRole(menu(), "menuitem", { name: /Glaze recipe/i });
  expect(document.activeElement).toBe(updated);
  fireEvent.keyDown(updated, { key: "ArrowDown" });
  const next = getByRole(menu(), "menuitem", { name: /Kiln schedule/i });
  expect(document.activeElement).toBe(next);
  fireEvent.click(next);
  expect(threads.open.mock.calls).toEqual([[second.id]]);
  await vi.waitFor(() => expect(queryByRole(document.body, "menu")).toBeNull());
});

it("returns keyboard focus to Main when closing the selected thread", async () => {
  const { threads, setItems } = mount([{ ...first, closed: false }]);
  const tab = getByRole(document.body, "tab", { name: first.title });
  tab.click();
  const close = getByRole(document.body, "button", { name: "Close Matte glaze" });
  threads.close.mockImplementationOnce(async () => {
    setItems([]);
    threads.select();
  });
  close.focus();
  close.click();
  await vi.waitFor(() => {
    expect(document.activeElement).toBe(getByRole(document.body, "tab", { name: "Main", selected: true }));
  });
});
