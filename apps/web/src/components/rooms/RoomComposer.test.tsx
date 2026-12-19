// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { createChatAttachmentRuntime } from "../../lib/chat-runtime";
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
  dispose = render(() => <RoomComposer agents={agents} workingAgentIds={["ray"]} registerInsert={() => {}} onSend={onSend}
    files={createChatAttachmentRuntime()} roomName="Tax" />, root);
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

it("keeps Send available with a draft and leaves run controls out of the composer", () => {
  type("@pom check the orchard");
  const composer = within(root);
  expect(composer.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(false);
  expect(composer.queryByRole("button", { name: /stop/i })).toBeNull();
  expect(composer.queryByText(/reads this before|Sends when|Stops .* sends this/)).toBeNull();
});

it("previews only image attachments and lets the user remove a file", () => {
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:tile-preview"; }
    static revokeObjectURL() {}
  });
  try {
    const page = within(root);
    fireEvent.change(page.getByLabelText("Choose attachments"), { target: { files: [
      new File(["image"], "tile.png", { type: "image/png" }),
      new File(["variety,count"], "orchard.csv", { type: "text/csv" }),
    ] } });
    expect(page.getByRole("button", { name: "Remove orchard.csv" })).toBeTruthy();
    expect(root.querySelectorAll("img")).toHaveLength(1);
    fireEvent.click(page.getByRole("button", { name: "Remove tile.png" }));
    expect(page.queryByRole("button", { name: "Remove tile.png" })).toBeNull();
    expect(root.querySelectorAll("img")).toHaveLength(0);
    expect(page.getByRole("button", { name: "Remove orchard.csv" })).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
});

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
  expect(within(root).getByText('No agent named "xyz" in this room')).toBeTruthy();
});

it("labels working agents and shows the picker shortcuts", () => {
  type("@");
  const page = within(root);
  expect(within(page.getByRole("option", { name: /Ray/ })).getByText("Working")).toBeTruthy();
  expect(within(page.getByRole("option", { name: /Connie/ })).queryByText("Working")).toBeNull();
  expect(page.getByText("↑↓ to choose · Enter to insert · Esc to close")).toBeTruthy();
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

it("prepends the borrowed agent's mention, preserves the draft and focuses the end", () => {
  const iris = { id: "iris@remote", name: "Iris", wireId: "iris@remote", borrowed: true };
  let reply: ((agent: RoomAgentProfile) => void) | undefined;
  dispose?.();
  dispose = render(() => <RoomComposer agents={[iris]} registerInsert={() => {}}
    registerReply={(action) => { reply = action; }}
    onSend={onSend} files={createChatAttachmentRuntime()} roomName="Tax" />, root);

  reply?.(iris);
  expect(box().value).toBe("@iris ");
  expect(document.activeElement).toBe(box());
  expect(box().selectionStart).toBe(6);

  type("please check @");
  reply?.(iris);
  expect(box().value).toBe("@iris please check @");
  expect(box().selectionStart).toBe(20);
  expect(menu()).toBeNull();

  type("please ask @IRIS", 3);
  box().blur();
  reply?.(iris);
  expect(box().value).toBe("please ask @IRIS");
  expect(box().selectionStart).toBe(3);
  expect(document.activeElement).toBe(box());
});

it("paints only the mentions that can be delivered, preserving literal draft text", () => {
  dispose?.();
  dispose = render(() => <RoomComposer agents={[
    { id: "Ray", name: "Ray", wireId: "Ray" },
    { id: "ray", name: "ray", wireId: "ray" },
    { id: "iris@remote", name: "Iris", wireId: "iris@remote", borrowed: true },
  ]} registerInsert={() => {}} onSend={onSend} files={createChatAttachmentRuntime()} roomName="Tax" />, root);

  type("@Ray @ray @RAY @bob a@ray @IRIS <hello>\n");
  const highlights = Array.from(root.querySelectorAll(".room-comp-mention"));
  expect(highlights.map((span) => span.textContent)).toEqual(["@Ray", "@ray", "@IRIS"]);
  expect(highlights[0].parentElement?.textContent).toBe("@Ray @ray @RAY @bob a@ray @IRIS <hello>\n");
});

it("queues picked files, lets me remove them, and sends a file without text", async () => {
  const ui = within(root);
  const picker = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
  try {
    fireEvent.click(ui.getByRole("button", { name: "Attach files" }));
    expect(picker).toHaveBeenCalledOnce();
    const keep = new File(["Pear forecast"], "brief.txt", { type: "text/plain" });
    fireEvent.change(ui.getByLabelText("Choose attachments"), { target: { files: [
      keep, new File(["Discard"], "discard.txt", { type: "text/plain" }),
    ] } });
    expect(ui.getByText("brief.txt")).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(ui.getByRole("button", { name: "Remove discard.txt" }));
    expect(ui.queryByText("discard.txt")).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledWith(
      "Attached file(s).", expect.any(String), [expect.objectContaining({ file: keep, name: "brief.txt" })],
    ));
  } finally {
    picker.mockRestore();
  }
});
