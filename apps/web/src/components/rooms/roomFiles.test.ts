// @vitest-environment jsdom
import { expect, it } from "vitest";
import { fileIcons, roomFileKind } from "./roomFiles";

const file = (name: string, mimeType = "application/octet-stream") => ({ id: "f1", name, size: 10, mimeType });

it.each([
  ["photo.png", "image"], ["PHOTO.JPG", "image"], ["a.jpeg", "image"], ["a.gif", "image"], ["a.webp", "image"],
  ["notes.md", "markdown"], ["README.MD", "markdown"],
  ["log.txt", "text"],
  ["paper.pdf", "pdf"], ["Paper.PDF", "pdf"],
  ["report.docx", "docx"], ["SHEET.XLSX", "xlsx"],
  ["report.doc", "other"], ["sheet.xls", "other"], ["report.docm", "other"], ["sheet.xlsm", "other"], ["slides.pptx", "other"], ["data.csv", "csv"],
  ["logo.svg", "other"], ["page.html", "html"], ["page.HTM", "html"], ["Makefile", "other"], ["archive.tar.gz", "other"],
] as const)("%s is %s", (name, kind) => {
  expect(roomFileKind(file(name))).toBe(kind);
});

it.each([
  ["image/png", "image"], ["image/jpeg", "image"], ["image/gif", "image"], ["image/webp", "image"], ["IMAGE/PNG", "image"],
  ["text/markdown", "markdown"], ["text/plain", "text"], ["text/plain; charset=utf-8", "text"], ["application/pdf", "pdf"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["image/svg+xml", "other"], ["text/html", "html"], ["text/csv", "csv"], ["application/octet-stream", "other"], ["", "other"],
] as const)("a file with no extension and type %s is %s", (mimeType, kind) => {
  expect(roomFileKind(file("download", mimeType))).toBe(kind);
});

it("trusts the extension over the declared type", () => {
  expect(roomFileKind(file("logo.svg", "image/png"))).toBe("other");
  expect(roomFileKind(file("notes.md", "application/octet-stream"))).toBe("markdown");
});

it("uses the Word icon for modern and legacy Word documents", () => {
  expect(fileIcons.docx).toBe("file-type-corner");
  expect(fileIcons.doc).toBe("file-type-corner");
});
