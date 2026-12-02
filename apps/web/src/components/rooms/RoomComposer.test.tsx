// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { RoomComposer } from "./RoomComposer";
import type { RoomAgentProfile } from "../../lib/room-agents";

const agents: RoomAgentProfile[] = [
  { id: "ray", name: "Ray", wireId: "ray", role: "Portfolio advisor" },
  { id: "connie", name: "Connie", wireId: "connie", role: "Household admin" },
  { id: "pom", name: "Pom", wireId: "pom", avatar: "https://example.test/pom.png" },
];
let root: HTMLElement;
let dispose: (() => void) | undefined;
const onSend = vi.fn(async () => {});

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  onSend.mockClear();
  dispose = render(() => <RoomComposer agents={agents} registerInsert={() => {}} onSend={onSend} onAttach={() => {}}
    uploading={false} roomName="Tax" />, root);
});
afterEach(() => { dispose?.(); root.remove(); });

const box = () => within(root).getByRole<HTMLTextAreaElement>("combobox", { name: "Message" });
const menu = () => root.querySelector('[role="listbox"]');
function type(value: string, caret = value.length) {
  const el = box();
  el.focus();
  el.value = value;
  el.setSelectionRange(caret, caret);
  fireEvent.input(el);
}
const selected = () => root.querySelector('[role="option"][aria-selected="true"]')?.textContent ?? "";

it("opens only while the caret is in an @token, not on plain click", () => {
  type("hello");
  fireEvent.click(box());
  expect(menu()).toBeNull();
  type("hello @r");
  expect(menu()).not.toBeNull();
  expect(box().getAttribute("aria-expanded")).toBe("true");
  type("a@r");
  expect(menu()).toBeNull();
  type("hello @r", 3);
  fireEvent.click(box());
  expect(menu()).toBeNull();
});

it("wraps the highlight with the arrow keys", () => {
  type("@");
  expect(root.querySelectorAll('[role="option"]')).toHaveLength(3);
  fireEvent.keyDown(box(), { key: "ArrowUp" });
  expect(selected()).toContain("Pom");
  fireEvent.keyDown(box(), { key: "ArrowDown" });
  expect(selected()).toContain("Ray");
});

it("accepts with Tab and keeps focus in the textarea", () => {
  type("hi @co");
  fireEvent.keyDown(box(), { key: "Tab" });
  expect(box().value).toBe("hi @connie ");
  expect(box().selectionStart).toBe(11);
  expect(document.activeElement).toBe(box());
  expect(menu()).toBeNull();
});

it("accepts with Enter when open and sends when closed", () => {
  type("@p");
  fireEvent.keyDown(box(), { key: "Enter" });
  expect(box().value).toBe("@pom ");
  expect(onSend).not.toHaveBeenCalled();
  type("@pom check");
  const submit = vi.fn((event: Event) => event.preventDefault());
  root.querySelector("form")?.addEventListener("submit", submit);
  fireEvent.keyDown(box(), { key: "Enter" });
  expect(submit).toHaveBeenCalled();
});

it("closes on Escape and keeps the text", () => {
  type("@r");
  fireEvent.keyDown(box(), { key: "Escape" });
  expect(menu()).toBeNull();
  expect(box().value).toBe("@r");
});

it("shows an avatar per row and a no-match row", () => {
  type("@");
  expect(root.querySelectorAll('[role="option"] .room-agent-avatar')).toHaveLength(3);
  expect(root.querySelectorAll(".room-comp-menu img")).toHaveLength(3);
  type("@xyz");
  expect(menu()?.textContent).toBe('No agent named "xyz" in this room');
});

it("keeps focus and inserts on pointer selection", () => {
  type("hi @co");
  const option = within(root).getByRole("option", { name: /Connie/ });
  expect(fireEvent.pointerDown(option)).toBe(false);
  expect(document.activeElement).toBe(box());
  expect(menu()).not.toBeNull();
  fireEvent.click(option);
  expect(box().value).toBe("hi @connie ");
  expect(document.activeElement).toBe(box());
});

it("opens after punctuation and completes in place", () => {
  type("(@co");
  expect(root.querySelectorAll('[role="option"]')).toHaveLength(1);
  fireEvent.keyDown(box(), { key: "Tab" });
  expect(box().value).toBe("(@connie ");
});

it("opens at input start and after a newline, not after a word char", () => {
  type("@");
  expect(menu()).not.toBeNull();
  type("hello\n@");
  expect(menu()).not.toBeNull();
  type("a@");
  expect(menu()).toBeNull();
});
