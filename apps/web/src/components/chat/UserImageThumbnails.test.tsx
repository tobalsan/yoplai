import { afterEach, expect, it } from "vitest";
import { fireEvent, getByRole, queryByRole, waitFor } from "@testing-library/dom";
import { render } from "solid-js/web";
import type { FileBlock } from "@mage/shared";
import { ChatReadOnlyContext } from "./ChatBlocks";
import { LegacyUserMessage, UserImageThumbnails } from "./UserImageThumbnails";

let dispose: (() => void) | undefined;
afterEach(() => dispose?.());

const file = (filename: string, direction: FileBlock["direction"], mimeType = "image/png"): FileBlock =>
  ({ type: "file", fileId: "f-" + filename, filename, mimeType, size: 10, direction });

function mount(files: FileBlock[], readOnly = false, content = "") {
  const root = document.createElement("div");
  dispose = render(() => <ChatReadOnlyContext.Provider value={readOnly}><LegacyUserMessage class="message user" content={content} files={files} time={<div class="message-time" />} /></ChatReadOnlyContext.Provider>, root);
  return root;
}

it("shows an inbound image as a thumbnail and other files as names", () => {
  const root = mount([file("tile.png", "inbound"), file("plan.pdf", "inbound", "application/pdf")], false, "> Orchard map\n\nSee **north**.");
  expect(getByRole(root, "button", { name: "Open tile.png" })).toBeTruthy();
  expect(root.querySelector(".message-files")?.textContent).toContain("plan.pdf");
  expect(root.querySelector(".message-files")?.textContent).not.toContain("tile.png");
  expect(root.querySelector("blockquote p")?.textContent).toBe("Orchard map");
  expect(root.querySelector("strong")?.textContent).toBe("north");
});

it("keeps an outbound image as a name, and read-only views name-only", () => {
  expect(queryByRole(mount([file("out.png", "outbound")]), "button")).toBeNull();
  dispose?.();
  const root = mount([file("tile.png", "inbound")], true, "See `tile`.");
  expect(queryByRole(root, "button")).toBeNull();
  expect(root.textContent).toContain("tile.png");
  expect(root.querySelector("code")?.textContent).toBe("tile");
});

it("loads a room thumbnail at the URL supplied by its caller", () => {
  const root = document.createElement("div");
  dispose = render(() => <UserImageThumbnails
    images={[{ fileId: "actual-file", filename: "tile.png", mimeType: "image/png" }]}
    resolveUrl={(image) => "/api/rooms/orchard/files/" + image.fileId} onError={() => {}} />, root);
  expect(getByRole(root, "img", { name: "tile.png" }).getAttribute("src")).toBe("/api/rooms/orchard/files/actual-file");
});

it("opens the selected preview in the message gallery", async () => {
  const root = mount([file("north.png", "inbound"), file("south.png", "inbound")]);
  document.body.append(root);
  try {
    fireEvent.click(getByRole(root, "button", { name: "Open south.png" }));
    const dialog = await waitFor(() => getByRole(document.body, "dialog", { name: "south.png" }));
    fireEvent.click(getByRole(dialog, "button", { name: "Previous" }));
    expect(getByRole(document.body, "dialog", { name: "north.png" })).toBeTruthy();
  } finally {
    root.remove();
  }
});
