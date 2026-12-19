import { fireEvent, within } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { ComposerAttachmentNotices } from "./PendingAttachments";
import { createFileDrop } from "./file-drop";

it("uses one banner across drop targets, hands over the files and reports a refusal when busy", () => {
  const root = document.body.appendChild(document.createElement("div"));
  const [busy, setBusy] = createSignal(false);
  const onFiles = vi.fn();
  const onRefusal = vi.fn();
  const dispose = render(() => {
    let host: HTMLElement | undefined;
    const drop = createFileDrop({
      root: () => host, canAttach: () => !busy(), onFiles, onRefusal,
      refusal: () => busy() ? "Wait for the current upload." : "",
    });
    return <main ref={host}><div class="messages" role="log" /><div class="input-pill"><textarea aria-label="Draft" /><button class="attach-btn">Attach files</button></div><ComposerAttachmentNotices drop={drop.isFileDragActive()} /></main>;
  }, root);
  try {
    const view = within(root);
    const history = view.getByRole("log");
    const file = new File(["Plan"], "plan.txt", { type: "text/plain" });
    const dataTransfer = { types: ["Files"], files: [file] };
    for (const target of [history, view.getByRole("textbox", { name: "Draft" }), view.getByRole("button", { name: "Attach files" })]) {
      fireEvent.dragEnter(target, { dataTransfer });
      expect(view.getByText("Drop files into the chat.")).toBeTruthy();
      fireEvent.drop(target, { dataTransfer });
      expect(view.queryByText("Drop files into the chat.")).toBeNull();
      expect(onFiles).toHaveBeenLastCalledWith([file]);
    }

    setBusy(true);
    fireEvent.dragEnter(history, { dataTransfer });
    expect(view.queryByText("Drop files into the chat.")).toBeNull();
    fireEvent.drop(history, { dataTransfer });
    expect(onFiles).toHaveBeenCalledTimes(3);
    expect(onRefusal).toHaveBeenCalledWith("Wait for the current upload.");
  } finally {
    dispose();
    root.remove();
  }
});
