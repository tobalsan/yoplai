// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findByRole, findByText, findByTitle, fireEvent, getByRole, queryByRole } from "@testing-library/dom";
import { render } from "solid-js/web";
import type { ChatProjectFile } from "../../api/chat-projects";
import { RoomFilePreview } from "./RoomFilePreview";

const room = { id: "room 1" };
const href = "/api/rooms/room%201/files/file%201";
const added = Date.UTC(2020, 0, 15, 12);
let dispose: (() => void) | undefined;
let host: HTMLElement;
let onClose: ReturnType<typeof vi.fn>;
let fetched: ReturnType<typeof vi.fn>;
let created: Blob[];
let revoked: string[];

const file = (name: string, extra: Partial<ChatProjectFile> = {}): ChatProjectFile =>
  ({ id: "file 1", name, size: 2048, mimeType: "application/octet-stream", createdAt: added, ...extra });

function open(target: ChatProjectFile, body: BlobPart = "bytes", init: ResponseInit = {}) {
  fetched.mockResolvedValue(new Response(body, init));
  dispose = render(() => <RoomFilePreview room={room} file={target} onClose={onClose} />, host);
}
const dialog = () => getByRole(document.body, "dialog");

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  onClose = vi.fn();
  fetched = vi.fn();
  created = [];
  revoked = [];
  vi.stubGlobal("fetch", fetched);
  URL.createObjectURL = (blob: Blob | MediaSource) => { created.push(blob as Blob); return "blob:preview-" + created.length; };
  URL.revokeObjectURL = (url: string) => { revoked.push(url); };
});
afterEach(() => { dispose?.(); dispose = undefined; vi.unstubAllGlobals(); document.body.innerHTML = ""; });

it("shows an image in the dialog with Download and Close", async () => {
  open(file("photo.png", { mimeType: "image/png" }), new Uint8Array([137, 80, 78, 71]));
  expect(await findByRole(dialog(), "img", { name: "photo.png" })).toHaveProperty("src", "blob:preview-1");
  expect(fetched.mock.calls[0]![0]).toBe(href);
  expect(fetched.mock.calls[0]![1]).toMatchObject({ credentials: "include" });
  const download = getByRole(dialog(), "link", { name: "Download" });
  expect(download.getAttribute("href")).toBe(href);
  expect(download.getAttribute("download")).toBe("photo.png");
  fireEvent.click(getByRole(dialog(), "button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledOnce();
});

it("closes on Escape without letting other Escape handlers see it", async () => {
  const other = vi.fn();
  document.addEventListener("keydown", other);
  open(file("photo.png"));
  await findByRole(dialog(), "img");
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  document.removeEventListener("keydown", other);
});

it("locks page scroll, focuses Close, and restores both when closed", () => {
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  open(file("photo.png"));
  expect(document.body.style.overflow).toBe("hidden");
  expect(document.activeElement).toBe(getByRole(dialog(), "button", { name: "Close" }));
  dispose?.();
  dispose = undefined;
  expect(document.body.style.overflow).toBe("");
  expect(document.activeElement).toBe(opener);
});

it("keeps Tab between Download and Close", () => {
  open(file("photo.png"));
  const download = getByRole(dialog(), "link", { name: "Download" });
  const close = getByRole(dialog(), "button", { name: "Close" });
  fireEvent.keyDown(close, { key: "Tab" });
  expect(document.activeElement).toBe(download);
  fireEvent.keyDown(download, { key: "Tab" });
  expect(document.activeElement).toBe(close);
  fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(download);
});

it("closes when the backdrop is clicked", () => {
  open(file("photo.png"));
  fireEvent.click(dialog().parentElement!);
  expect(onClose).toHaveBeenCalledOnce();
});

it("renders Markdown in a script-less sandboxed frame, with raw HTML shown as text", async () => {
  open(file("notes.md"), "# Plan\n\nSome **bold** words <script>window.hacked = true</script>\n\n[site](https://example.com)");
  const frame = await findByTitle(dialog(), "Preview of notes.md") as HTMLIFrameElement;
  expect(frame.tagName).toBe("IFRAME");
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(frame.hasAttribute("src")).toBe(false);
  const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  expect(doc.querySelector("h1")?.textContent).toBe("Plan");
  expect(doc.querySelector("strong")?.textContent).toBe("bold");
  expect(doc.querySelector("script")).toBeNull();
  expect(doc.body.textContent).toContain("<script>window.hacked = true</script>");
  expect(doc.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
  expect(document.querySelector("script")).toBeNull();
  expect((window as unknown as { hacked?: boolean }).hacked).toBeUndefined();
});

it("blocks everything but inline styles inside the Markdown frame", async () => {
  open(file("notes.md"), "![tracker](https://example.com/pixel.png)");
  const frame = await findByTitle(dialog(), "Preview of notes.md") as HTMLIFrameElement;
  const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  expect(doc.querySelector("meta[http-equiv='Content-Security-Policy']")?.getAttribute("content")).toBe("default-src 'none'; style-src 'unsafe-inline'");
  expect(doc.querySelector("img")).toBeNull();
});

it("shows a text file as plain text, never as markup", async () => {
  const text = "line one\n<script>window.hacked = true</script>\n<b>not bold</b> café";
  open(file("log.txt", { mimeType: "text/plain" }), new TextEncoder().encode(text));
  const pre = await findByText(dialog(), /line one/);
  expect(pre.tagName).toBe("PRE");
  expect(pre.textContent).toBe(text);
  expect(pre.children).toHaveLength(0);
  expect(document.querySelector("script")).toBeNull();
  expect(dialog().querySelector("b")).toBeNull();
});

it("opens a PDF in a frame backed by a PDF blob, without a sandbox", async () => {
  open(file("paper.pdf", { mimeType: "text/html" }), "%PDF-1.4");
  const frame = await findByTitle(dialog(), "Preview of paper.pdf");
  expect(frame.tagName).toBe("IFRAME");
  expect(frame.getAttribute("src")).toBe("blob:preview-1");
  expect(frame.hasAttribute("sandbox")).toBe(false);
  expect(created[0]!.type).toBe("application/pdf");
  expect(getByRole(dialog(), "link", { name: "Download" }).getAttribute("href")).toBe(href);
});

it.each([["a.png", "text/html", "image/png"], ["a.JPG", "text/html", "image/jpeg"], ["a.webp", "", "image/webp"], ["noext", "image/gif", "image/gif"]])(
  "types %s (declared %s) as %s by what it is", async (name, declared, type) => {
    open(file(name, { mimeType: declared }), "bytes");
    await findByRole(dialog(), "img");
    expect(created[0]!.type).toBe(type);
  });

it("releases the preview blob when closed", async () => {
  open(file("photo.png"));
  await findByRole(dialog(), "img");
  dispose?.();
  dispose = undefined;
  expect(revoked).toEqual(["blob:preview-1"]);
});

it("describes a file it cannot preview, without fetching it", () => {
  open(file("report.docx", { size: 2048 }));
  expect(getByRole(dialog(), "heading", { name: "report.docx" })).toBeTruthy();
  expect(dialog().textContent).toContain("Document");
  expect(dialog().textContent).toContain("2.0 KB");
  expect(dialog().textContent).toMatch(/Added\s*\S.*Jan 15, 2020/);
  expect(getByRole(dialog(), "link", { name: "Download" }).getAttribute("href")).toBe(href);
  expect(queryByRole(dialog(), "img")).toBeNull();
  expect(dialog().querySelector("iframe, pre")).toBeNull();
  expect(fetched).not.toHaveBeenCalled();
});

it.each([
  ["photo.png", 10 * 1024 * 1024], ["paper.pdf", 10 * 1024 * 1024], ["notes.md", 1024 * 1024], ["log.txt", 1024 * 1024],
])("says %s is too large to preview above %i bytes, without fetching it", (name, cap) => {
  open(file(name, { size: cap + 1 }));
  expect(dialog().textContent).toContain("Too large to preview");
  expect(getByRole(dialog(), "link", { name: "Download" }).getAttribute("href")).toBe(href);
  expect(dialog().querySelector("img, iframe, pre")).toBeNull();
  expect(fetched).not.toHaveBeenCalled();
});

it("still previews a file exactly at the cap", async () => {
  open(file("notes.md", { size: 1024 * 1024 }), "# Fits");
  await findByTitle(dialog(), "Preview of notes.md");
  expect(fetched).toHaveBeenCalledOnce();
});

it("says it is loading until the bytes arrive", async () => {
  open(file("photo.png"));
  expect(dialog().textContent).toContain("Loading preview…");
  await findByRole(dialog(), "img");
  expect(dialog().textContent).not.toContain("Loading preview…");
});

it("offers Download when the file can no longer be fetched", async () => {
  open(file("photo.png"), JSON.stringify({ error: "not found" }), { status: 404 });
  expect(await findByText(dialog(), "Could not load the preview.")).toBeTruthy();
  expect(queryByRole(dialog(), "img")).toBeNull();
  expect(getByRole(dialog(), "link", { name: "Download" }).getAttribute("href")).toBe(href);
});

it("shows the same error when the request fails outright", async () => {
  fetched.mockRejectedValue(new TypeError("network"));
  dispose = render(() => <RoomFilePreview room={room} file={file("log.txt")} onClose={onClose} />, host);
  expect(await findByText(dialog(), "Could not load the preview.")).toBeTruthy();
});

it("takes focus back from the Markdown frame, so Escape still reaches the dialog after a click into it", async () => {
  open(file("notes.md"), "# Plan");
  const frame = await findByTitle(dialog(), "Preview of notes.md") as HTMLIFrameElement;
  frame.focus();
  expect(document.activeElement).toBe(frame);
  window.dispatchEvent(new Event("blur"));
  await vi.waitFor(() => expect(document.activeElement).toBe(getByRole(dialog(), "button", { name: "Close" })));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("takes focus back from the PDF frame too, so Escape closes after a click into the viewer", async () => {
  open(file("paper.pdf"), "%PDF-1.4");
  const frame = await findByTitle(dialog(), "Preview of paper.pdf") as HTMLIFrameElement;
  frame.focus();
  window.dispatchEvent(new Event("blur"));
  await vi.waitFor(() => expect(document.activeElement).toBe(getByRole(dialog(), "button", { name: "Close" })));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("cancels a preview that is still loading when the dialog closes", async () => {
  let release!: (response: Response) => void;
  fetched.mockReturnValue(new Promise<Response>((resolve) => { release = resolve; }));
  dispose = render(() => <RoomFilePreview room={room} file={file("photo.png")} onClose={onClose} />, host);
  const signal = fetched.mock.calls[0]![1].signal as AbortSignal;
  dispose();
  dispose = undefined;
  expect(signal.aborted).toBe(true);
  release(new Response("bytes"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(created).toHaveLength(0);
});
