// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findByText, findByTitle, fireEvent, getAllByRole, getByRole, queryByRole } from "@testing-library/dom";
import { render } from "solid-js/web";
import type { ChatProjectFile } from "../../api/chat-projects";
import { openPdf } from "../viewer/pdf";
import { RoomFilePreview } from "./RoomFilePreview";

vi.mock("../viewer/pdf", () => ({ openPdf: vi.fn(() => new Promise(() => {})), PDF_PAGE_CAP: 50, PDF_LIMIT: 25 * 1024 * 1024 }));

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
const fixture = (name: string) => new Uint8Array(readFileSync(new NodeURL(`./fixtures/${name}`, import.meta.url)));
const viewerImage = () => vi.waitFor(() => { const image = document.querySelector<HTMLImageElement>(".viewer-image"); expect(image).toBeTruthy(); return image!; });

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

it("opens an image in the zoomable viewer, with the room file as its download", async () => {
  open(file("photo.png", { mimeType: "image/png" }), new Uint8Array([137, 80, 78, 71]));
  expect(await viewerImage()).toHaveProperty("src", "blob:preview-1");
  expect(dialog().getAttribute("aria-label")).toBe("photo.png");
  expect(dialog().querySelector(".viewer-count")!.textContent).toBe("");
  expect(queryByRole(dialog(), "button", { name: "Next" })).toBeNull();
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
  open(file("log.txt"), "text");
  await findByText(dialog(), "text");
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

it("allows inline styles and embedded fonts inside the Markdown frame", async () => {
  open(file("notes.md"), "![tracker](https://example.com/pixel.png)");
  const frame = await findByTitle(dialog(), "Preview of notes.md") as HTMLIFrameElement;
  const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  expect(doc.querySelector("meta[http-equiv='Content-Security-Policy']")?.getAttribute("content")).toBe("default-src 'none'; style-src 'unsafe-inline'; font-src data:");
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

it("opens a PDF in the viewer, from a PDF blob, with the room file as its download", async () => {
  open(file("paper.pdf", { mimeType: "text/html" }), "%PDF-1.4");
  await vi.waitFor(() => expect(dialog().querySelector(".viewer-pages")).toBeTruthy());
  expect(openPdf).toHaveBeenCalledWith("blob:preview-1", expect.anything());
  expect(created[0]!.type).toBe("application/pdf");
  expect(dialog().querySelector("iframe")).toBeNull();
  expect(getByRole(dialog(), "link", { name: "Download" }).getAttribute("href")).toBe(href);
});

it.each([["a.png", "text/html", "image/png"], ["a.JPG", "text/html", "image/jpeg"], ["a.webp", "", "image/webp"], ["noext", "image/gif", "image/gif"]])(
  "types %s (declared %s) as %s by what it is", async (name, declared, type) => {
    open(file(name, { mimeType: declared }), "bytes");
    await viewerImage();
    expect(created[0]!.type).toBe(type);
  });

it("releases the preview blob when closed", async () => {
  open(file("photo.png"));
  await viewerImage();
  dispose?.();
  dispose = undefined;
  expect(revoked).toEqual(["blob:preview-1"]);
});

it.each([["report.doc", "Document"], ["sheet.xls", "Spreadsheet"]])("describes %s without fetching it", (name, label) => {
  open(file(name, { size: 2048 }));
  expect(getByRole(dialog(), "heading", { name })).toBeTruthy();
  expect(dialog().textContent).toContain(label);
  expect(dialog().textContent).toContain("2.0 KB");
  expect(dialog().textContent).toMatch(/Added\s*\S.*Jan 15, 2020/);
  expect(getByRole(dialog(), "link", { name: "Download" }).getAttribute("href")).toBe(href);
  expect(queryByRole(dialog(), "img")).toBeNull();
  expect(dialog().querySelector("iframe, pre")).toBeNull();
  expect(fetched).not.toHaveBeenCalled();
});

it("renders a Word document at the size cap in a sandbox with embedded images and inert links", async () => {
  open(file("quarterly-plan.docx", { size: 5 * 1024 * 1024 }), fixture("quarterly-plan.docx"));
  const frame = await findByTitle(dialog(), "Preview of quarterly-plan.docx") as HTMLIFrameElement;
  expect(frame.tagName).toBe("IFRAME");
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(frame.hasAttribute("src")).toBe(false);
  const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  expect(doc.querySelector("h1")?.textContent).toBe("Quarterly plan");
  expect(doc.querySelector("strong")?.textContent).toBe("Bold plan");
  expect(doc.querySelector("em")?.textContent).toBe("Italic note");
  expect(doc.querySelector("ul li")?.textContent).toBe("Review samples");
  expect(doc.querySelector("ol li")?.textContent).toBe("Send draft");
  expect(doc.querySelector("td")?.textContent).toBe("Widget A");
  expect(doc.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
  expect(doc.querySelector("a")?.textContent).toBe("Draft link");
  expect(doc.querySelector("[href], script")).toBeNull();
  expect(doc.body.textContent).toContain("<script>example</script>");
  expect(doc.querySelector("meta[http-equiv='Content-Security-Policy']")?.getAttribute("content")).toBe("default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:");
  expect(fetched).toHaveBeenCalledOnce();
});

it("previews a workbook at the size cap with selectable sheets and plain cell text", async () => {
  open(file("stock.xlsx", { size: 5 * 1024 * 1024 }), fixture("stock.xlsx"));
  const markup = "<b>x</b><script>example</script>";
  const cell = await findByText(dialog(), markup);
  expect(cell.tagName).toBe("TD");
  expect(cell.childElementCount).toBe(0);
  const stock = getByRole(dialog(), "tab", { name: "Stock", selected: true });
  const orders = getByRole(dialog(), "tab", { name: "Orders", selected: false });
  const empty = getByRole(dialog(), "tab", { name: "Empty", selected: false });
  expect(getByRole(dialog(), "row", { name: "1 Widget A 17.25 TRUE 2026-02-03 2026-02-04 08:15 " + markup })).toBeTruthy();

  fireEvent.click(orders);
  expect(getByRole(dialog(), "tab", { name: "Orders", selected: true })).toBe(orders);
  expect(getByRole(dialog(), "cell", { name: "Widget B" })).toBeTruthy();
  expect(getByRole(dialog(), "cell", { name: "FALSE" })).toBeTruthy();
  expect(queryByRole(dialog(), "cell", { name: "Widget A" })).toBeNull();
  fireEvent.click(empty);
  expect(await findByText(dialog(), "This sheet is empty.")).toBeTruthy();
  expect(getByRole(dialog(), "tab", { name: "Stock", selected: false })).toBe(stock);
  expect(fetched).toHaveBeenCalledOnce();
});

it("cycles through the sheet tabs and toolbar controls in both directions", async () => {
  open(file("stock.xlsx"), fixture("stock.xlsx"));
  await findByText(dialog(), "Widget A");
  const close = getByRole(dialog(), "button", { name: "Close" });
  const download = getByRole(dialog(), "link", { name: "Download" });
  const [stock, orders, empty] = getAllByRole(dialog(), "tab");
  for (const next of [stock, orders, empty, download, close]) {
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(document.activeElement).toBe(next);
  }
  fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(download);
  fireEvent.keyDown(download, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(empty);
});

it("caps a single-sheet workbook at row 500 and column AX", async () => {
  open(file("inventory.xlsx"), fixture("inventory.xlsx"));
  const last = await findByText(dialog(), "Last visible");
  const table = getByRole(dialog(), "table", { name: "Inventory" }) as HTMLTableElement;
  expect(queryByRole(dialog(), "tablist")).toBeNull();
  expect(dialog().textContent).toContain("Showing first 500 rows and 50 columns — download for full file");
  expect(table.tBodies[0]?.rows).toHaveLength(500);
  expect(table.tHead?.rows[0]?.cells).toHaveLength(51); // The corner precedes 50 spreadsheet columns.
  expect(table.tHead?.rows[0]?.cells[50]?.textContent).toBe("AX");
  expect(last.parentElement?.firstElementChild?.textContent).toBe("500");
  expect(table.textContent).not.toContain("Hidden row");
  expect(table.textContent).not.toContain("Hidden column");
});

it.each([
  ["photo.png", 10 * 1024 * 1024], ["paper.pdf", 10 * 1024 * 1024], ["notes.md", 1024 * 1024], ["log.txt", 1024 * 1024],
  ["plan.docx", 5 * 1024 * 1024], ["stock.xlsx", 5 * 1024 * 1024],
  ["page.html", 5 * 1024 * 1024], ["data.csv", 5 * 1024 * 1024],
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
  await viewerImage();
  expect(dialog().textContent).not.toContain("Loading preview…");
});

it.each(["photo.png", "page.html", "data.csv"])("offers Download when %s can no longer be fetched", async (name) => {
  open(file(name), JSON.stringify({ error: "not found" }), { status: 404 });
  expect(await findByText(dialog(), "Could not load the preview.")).toBeTruthy();
  expect(queryByRole(dialog(), "img")).toBeNull();
  expect(getByRole(dialog(), "link", { name: "Download" }).getAttribute("href")).toBe(href);
});

it("shows the same error when the request fails outright", async () => {
  fetched.mockRejectedValue(new TypeError("network"));
  dispose = render(() => <RoomFilePreview room={room} file={file("log.txt")} onClose={onClose} />, host);
  expect(await findByText(dialog(), "Could not load the preview.")).toBeTruthy();
});

it.each([
  ["plan.docx", "corrupt bytes"], ["stock.xlsx", "corrupt bytes"],
  ["plan.docx", fixture("stock.xlsx")], ["stock.xlsx", fixture("quarterly-plan.docx")],
] as const)("offers Download when %s contains invalid bytes", async (name, bytes) => {
  open(file(name), bytes);
  expect(await findByText(dialog(), "Could not load the preview.")).toBeTruthy();
  expect(getByRole(dialog(), "link", { name: "Download" }).getAttribute("href")).toBe(href);
});

it.each([["notes.md", "# Plan"], ["quarterly-plan.docx", fixture("quarterly-plan.docx")], ["page.html", "<p>Demo</p>"]] as const)(
  "takes focus back from the %s frame so Escape still reaches the dialog", async (name, bytes) => {
  open(file(name), bytes);
  const frame = await findByTitle(dialog(), "Preview of " + name) as HTMLIFrameElement;
  frame.focus();
  expect(document.activeElement).toBe(frame);
  window.dispatchEvent(new Event("blur"));
  await vi.waitFor(() => expect(document.activeElement).toBe(getByRole(dialog(), "button", { name: "Close" })));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});

it.each([
  ["photo.png", "bytes"], ["quarterly-plan.docx", fixture("quarterly-plan.docx")], ["stock.xlsx", fixture("stock.xlsx")],
  ["page.html", "<p>Demo</p>"], ["data.csv", "A,B"],
] as const)("cancels %s when its preview closes while loading", async (name, bytes) => {
  let release!: (response: Response) => void;
  fetched.mockReturnValue(new Promise<Response>((resolve) => { release = resolve; }));
  dispose = render(() => <RoomFilePreview room={room} file={file(name)} onClose={onClose} />, host);
  const signal = fetched.mock.calls[0]![1].signal as AbortSignal;
  dispose();
  dispose = undefined;
  expect(signal.aborted).toBe(true);
  release(new Response(bytes));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(created).toHaveLength(0);
  expect(queryByRole(document.body, "dialog")).toBeNull();
});

it.each([
  ["\n<!DOCTYPE html>", "<html><head>"],
  ["", "<head>"],
])("keeps HTML in a sandboxed frame with the policy before the page content (%j)", async (doctype, opening) => {
  const script = "document.body.dataset.ready = 'yes';";
  const style = "p { color: green; }";
  open(file("page.html"), doctype + opening + "<script>" + script + "</script><style>" + style + "</style></head><body><p>Demo</p></body>");
  const frame = await findByTitle(dialog(), "Preview of page.html") as HTMLIFrameElement;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.hasAttribute("src")).toBe(false);
  const html = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  expect(html.doctype?.name).toBe(doctype ? "html" : undefined);
  if (doctype) expect(frame.srcdoc.startsWith(doctype)).toBe(true);
  expect(html.head.firstElementChild?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
  expect(html.head.firstElementChild?.getAttribute("content")).toBe(
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:",
  );
  expect(html.head.querySelector("script")?.textContent).toBe(script);
  expect(html.head.querySelector("style")?.textContent).toBe(style);
  expect(document.querySelector("script")).toBeNull();
});

it("puts Source in the Tab cycle and toggles between verbatim text and the HTML frame", async () => {
  const source = '<!doctype html>\n<p onclick="alert(1)">Demo</p>';
  open(file("page.html"), source);
  await findByTitle(dialog(), "Preview of page.html");
  const toggle = getByRole(dialog(), "button", { name: "Source" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  fireEvent.keyDown(document.activeElement!, { key: "Tab" });
  expect(document.activeElement).toBe(toggle);
  fireEvent.keyDown(toggle, { key: "Tab" });
  expect(document.activeElement).toBe(getByRole(dialog(), "link", { name: "Download" }));
  fireEvent.click(toggle);
  const text = dialog().querySelector("pre");
  expect(text?.textContent).toBe(source);
  expect(text?.children).toHaveLength(0);
  expect(dialog().querySelector("iframe")).toBeNull();
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(toggle);
  expect(dialog().querySelector("iframe")).toBeTruthy();
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
});

it.each([
  ["\uFEFFName,Address,Notes\nAda,\"12 First St, Paris\",<b>x</b>\nBob"],
  ["\uFEFFName;Address;Notes\nAda;12 First St, Paris;<b>x</b>\nBob"],
])("shows CSV as a rectangular sheet with plain cell text", async (source) => {
  open(file("data.csv"), source);
  await findByText(dialog(), "12 First St, Paris");
  const table = getByRole(dialog(), "table", { name: "data.csv" });
  const rows = getAllByRole(table, "row");
  expect(getAllByRole(rows[1]!, "cell").map((cell) => cell.textContent)).toEqual(["Name", "Address", "Notes"]);
  expect(getAllByRole(rows[2]!, "cell").map((cell) => cell.textContent)).toEqual(["Ada", "12 First St, Paris", "<b>x</b>"]);
  expect(getAllByRole(rows[3]!, "cell").map((cell) => cell.textContent)).toEqual(["Bob", "", ""]);
  expect(table.querySelector("b")).toBeNull();
  expect(queryByRole(dialog(), "tablist")).toBeNull();
});

it("shows the empty sheet message for an empty CSV", async () => {
  open(file("empty.csv"), "");
  await findByText(dialog(), "This sheet is empty.");
  expect(queryByRole(dialog(), "table")).toBeNull();
});

it("caps the CSV grid at row 500 and column AX even when the first row is short", async () => {
  const wideRow = ["Wide", ...Array<string>(49).fill("Shown"), "Hidden column"].join(",");
  const rows = ["First,Value", wideRow, ...Array<string>(497).fill("Next"), "Last visible", "Hidden row"];
  open(file("large.csv"), rows.join("\n"));
  const note = await findByText(dialog(), "Showing first 500 rows and 50 columns — download for full file");
  expect(note).toBeTruthy();
  const table = getByRole(dialog(), "table", { name: "large.csv" }) as HTMLTableElement;
  expect(table.tBodies[0]?.rows).toHaveLength(500);
  expect(getAllByRole(table, "columnheader")).toHaveLength(50);
  expect(getByRole(table, "columnheader", { name: "AX" })).toBeTruthy();
  expect(table.tBodies[0]?.rows[499]?.textContent).toBe("500Last visible");
  expect(table.textContent).not.toContain("Hidden");
});
