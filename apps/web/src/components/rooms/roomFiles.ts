import type { IconName } from "../ui/Icon";
import type { ChatProjectFile } from "../../api/chat-projects";
import { formatFileSize } from "../../lib/attachments";
import { formatFeedDay } from "../chat/FeedTranscript";

export const fileIcons: Partial<Record<string, IconName>> = {
  pdf: "file-type", xlsx: "file-spreadsheet", xls: "file-spreadsheet", csv: "file-spreadsheet", md: "file-text", txt: "file-text",
  docx: "file-type-corner", doc: "file-type-corner",
  html: "file-code", htm: "file-code",
  png: "file-image", jpg: "file-image", jpeg: "file-image", gif: "file-image", webp: "file-image", svg: "file-image",
  mp4: "file-video-camera", mov: "file-video-camera", webm: "file-video-camera", m4v: "file-video-camera",
};

type FileType = Pick<ChatProjectFile, "name" | "mimeType">;

export function fileExtension(file: FileType) {
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(file.name)?.[1]?.toLowerCase() ?? file.mimeType.split("/")[1]?.split(/[+;]/)[0]?.toLowerCase() ?? "";
  return ext;
}

export function roomFileIcon(file: FileType): IconName {
  const ext = fileExtension(file);
  return Object.hasOwn(fileIcons, ext) ? fileIcons[ext] ?? "file" : "file";
}

const fileKinds: Record<string, string> = {
  xlsx: "Spreadsheet", xls: "Spreadsheet", csv: "Spreadsheet", md: "Markdown", txt: "Text", docx: "Document", doc: "Document",
};

export function fileTypeLabel(file: FileType) {
  const ext = fileExtension(file);
  return Object.hasOwn(fileKinds, ext) ? fileKinds[ext]! : (ext && ext.length <= 5 ? ext.toUpperCase() : "");
}

export function fileMeta(file: ChatProjectFile) {
  return [fileTypeLabel(file), formatFileSize(file.size), file.createdAt ? formatFeedDay(file.createdAt) : ""].filter(Boolean).join(" · ");
}

export type RoomFileKind = "image" | "markdown" | "text" | "pdf" | "docx" | "xlsx" | "html" | "csv" | "other";

/** Types the client puts on the preview blob, whatever the server says: only these are ever rendered. */
const imageTypes: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const extensionKinds: Record<string, RoomFileKind> = { ...Object.fromEntries(Object.keys(imageTypes).map((ext) => [ext, "image"])), md: "markdown", txt: "text", pdf: "pdf", docx: "docx", xlsx: "xlsx", html: "html", htm: "html", csv: "csv" };
const typeKinds: Record<string, RoomFileKind> = {
  ...Object.fromEntries(Object.values(imageTypes).map((type) => [type, "image"])),
  "text/markdown": "markdown", "text/plain": "text", "application/pdf": "pdf",
  "text/html": "html", "text/csv": "csv",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
};

const extensionOf = (name: string) => /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
const baseType = (mimeType: string) => mimeType.split(";")[0]!.trim().toLowerCase();

/** The extension decides the preview kind. The declared type only covers names without an extension. */
export function roomFileKind(file: Pick<ChatProjectFile, "name" | "mimeType">): RoomFileKind {
  const ext = extensionOf(file.name);
  if (ext && Object.hasOwn(extensionKinds, ext)) return extensionKinds[ext]!;
  if (ext) return "other";
  const type = baseType(file.mimeType);
  return Object.hasOwn(typeKinds, type) ? typeKinds[type]! : "other";
}

/** The type to put on a preview blob: chosen by what the file is, never by what the server declared. */
export function roomFileBlobType(file: Pick<ChatProjectFile, "name" | "mimeType">, kind: "image" | "pdf") {
  if (kind === "pdf") return "application/pdf";
  const ext = extensionOf(file.name);
  return (ext && Object.hasOwn(imageTypes, ext) ? imageTypes[ext] : baseType(file.mimeType)) as string;
}
