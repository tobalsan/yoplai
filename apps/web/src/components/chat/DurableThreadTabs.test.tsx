// @vitest-environment jsdom
import { fireEvent, getByRole, getByText, queryByRole, queryByText } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { delegateEvents, render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DurableThread } from "../../api/durable";
import { DurableThreadTabs, filterThreads, formatThreadAge } from "./DurableThreadTabs";

const first = { id: "glaze", title: "Matte glaze", preview: "Try a thin coat.", createdAt: 1, lastActivityAt: 1, closed: true, generation: 1 };
const second = { ...first, id: "kiln", title: "Kiln schedule", preview: "Glaze is ready." };
let dispose: (() => void) | undefined;

beforeEach(() => delegateEvents(["click", "input", "keydown"]));
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
});

function mount(items: DurableThread[] = [first, second]) {
  const [active, select] = createSignal<string>();
  const [currentItems, setItems] = createSignal(items);
  const threads = {
    items: currentItems, active, select,
    busy: () => false, error: () => "", refresh: vi.fn(),
    open: vi.fn(async (_id: string) => {}), start: vi.fn(async () => {}), close: vi.fn(async (_thread: DurableThread) => {}),
  };
  dispose = render(() => <DurableThreadTabs agentId="studio" threads={threads} />, document.body);
  const trigger = getByRole(document.body, "button", { name: /^Threads/ });
  return { threads, trigger, setItems, menu: () => getByRole(document.body, "menu", { name: "Closed threads" }) };
}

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
