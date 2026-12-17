import { randomUUID } from "node:crypto";
import path from "node:path";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { DEFAULT_IMAGE_LIMITS, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { toolResultWithImages } from "../durable/tool-definition.js";
import { isSafeChatProjectId, MAX_PROJECT_FILE_TEXT_CHARS, type ChatProjectStore } from "../chat-projects/store.js";
import { isRawTextMimeType } from "../media/text-types.js";
import { MAX_UPLOAD_SIZE_BYTES, resolveUploadMimeType, UploadTypeError } from "../media/upload.js";
import { extractProjectFile } from "../chat-projects/extraction.js";
import { projectNotesTail } from "../chat-projects/context-resolver.js";
import { formatProjectFiles } from "../chat-projects/file-context.js";

type RoomProject = { id: string; store: ChatProjectStore; visibleFilesDir?: string | null };

const binaryPathPrefix = "No text available. Binary file at ";
const remoteBinary = "No text available for this binary file.";

export function omitRemoteRoomFilePaths(name: string, args: unknown, value: unknown): unknown {
  const fileId = (args as { fileId?: unknown } | undefined)?.fileId;
  if (name === "room_file_read" && typeof value === "string" && typeof fileId === "string" &&
      value.startsWith(binaryPathPrefix) && value.endsWith("/" + fileId + ".") && !value.includes("\n")) return remoteBinary;
  if (name !== "room_files_list" || typeof value !== "object" || !value || !("items" in value) || !Array.isArray(value.items)) return value;
  return { ...value, items: value.items.map((item: unknown) => {
    if (!item || typeof item !== "object" || !("path" in item)) return item;
    const file = { ...item };
    delete file.path;
    return file;
  }) };
}

export async function roomProjectPrompt({ id, store }: RoomProject) {
  const [project, notes, files] = await Promise.all([store.get(id), store.getNotes(id), store.listFiles(id)]);
  return {
    instructions: project?.instructions,
    notes: projectNotesTail(notes),
    files: formatProjectFiles(files, "Additional files omitted from context. Use room_files_list to see every room file."),
  };
}

export function executeRoomProjectTool(name: string, args: unknown, project: RoomProject, author: string, mayWrite: () => boolean) {
  return name === roomNotesTool.name ? appendRoomNote(args, project, author, mayWrite)
    : executeRoomFileTool(name, args, project, mayWrite);
}

const fileId = { type: "string", description: "Room file ID from room_files_list or the room files section." };
const text = { type: "string", description: "The complete text to save." };

export const roomFileTools = [
  {
    name: "room_files_list",
    description: "List the files shared in this room.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "room_file_read",
    description: "Read a shared room file: text for documents, the image itself for images.",
    parameters: { type: "object", properties: { fileId }, required: ["fileId"] },
  },
  {
    name: "room_file_create",
    description: "Create a shared text file. Returns its file ID and final name.",
    parameters: {
      type: "object", properties: { name: { type: "string", description: "Filename with a supported text extension." }, text },
      required: ["name", "text"],
    },
  },
  {
    name: "room_file_attach",
    description: "Attach a binary or large file by path. For short text you write yourself, use room_file_create.",
    parameters: {
      type: "object", properties: {
        path: { type: "string", description: "Absolute path or path relative to your workspace." },
        name: { type: "string", description: "Optional room filename. Defaults to the source basename." },
      },
      required: ["path"],
    },
  },
  {
    name: "room_file_update",
    description: "Replace the complete text of an existing room file while keeping its name and ID.",
    parameters: { type: "object", properties: { fileId, text }, required: ["fileId", "text"] },
  },
];

export const roomNotesTool = {
  name: "room_notes_append",
  description: "Append a note for the people and agents in this room.",
  parameters: { type: "object", properties: { text }, required: ["text"] },
};

export async function appendRoomNote(
  args: unknown, { id, store }: { id: string; store: ChatProjectStore }, author: string, mayWrite: () => boolean,
) {
  const text = (args as { text?: unknown } | undefined)?.text;
  if (typeof text !== "string" || !text.trim()) return failure("Note text is required.");
  await store.appendNotes(id, text, author, mayWrite);
  return { saved: true };
}

// Only formats every vision provider accepts. SVG is also an accepted upload and stays on the text path.
const VIEWABLE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
let imageProcessor: Promise<ImageProcessor> | undefined;

// Loaded on first use: Photon's WebAssembly is heavy.
function loadImageProcessor() {
  imageProcessor ??= import("@earendil-works/pi-durable/images/node").then(({ createNodePhotonImages }) => createNodePhotonImages());
  imageProcessor.catch(() => { imageProcessor = undefined; });
  return imageProcessor;
}

async function viewImage(id: string, fileId: string, store: ChatProjectStore) {
  const stored = await store.downloadFile(id, fileId);
  if (!stored) return failure("File not found.");
  const processor = await loadImageProcessor().catch(() => undefined);
  if (!processor) return failure("Image viewing is unavailable on this gateway.");
  const fitted = await fitImage(stored.bytes, stored.file.mimeType, DEFAULT_IMAGE_LIMITS, processor);
  if (fitted.kind === "omitted") return failure(fitted.note);
  return toolResultWithImages([`${stored.file.name} (${stored.file.mimeType})`, ...fitted.notes].join("\n"), [fitted.image]);
}

function failure(error: string) {
  return { isError: true, error };
}

function validRoomFilename(name: string) {
  return name.length > 0 && name.length <= 200 && !/[\\/]/.test(name) && !name.includes("\0");
}

export function roomAttachmentMetadata(name: unknown) {
  const filename = typeof name === "string" ? name.trim() : "";
  if (!validRoomFilename(filename)) throw new Error("Provide a filename of up to 200 characters.");
  return { name: filename, mimeType: resolveUploadMimeType(undefined, filename) };
}

export const ROOM_FILE_CHUNK_BYTES = 256 * 1024;
// Sources yield full chunks followed by the declared size's final remainder.
export type RoomAttachment = { size: number; bytes: AsyncIterable<Uint8Array> };

export async function attachRoomFile(
  { id, store }: RoomProject, source: RoomAttachment, name: string, mayWrite: () => boolean,
) {
  const metadata = roomAttachmentMetadata(name);
  const added = await store.addFileFromStream(id, metadata, source.bytes, mayWrite);
  const file = added.status === "added" ? await extractProjectFile(store, id, added.file) : added.file;
  return { id: file.id, name: file.name, status: added.status, ...(file.extractionError && { extractionError: file.extractionError }) };
}

export async function executeRoomFileTool(
  name: string,
  args: unknown,
  { id, store, visibleFilesDir = store.filesDirectory(id) }: RoomProject,
  mayWrite: () => boolean,
) {
  if (!store.exists(id)) return failure("Room project not found.");
  const input = args as { fileId?: unknown; name?: unknown; text?: unknown } | undefined;
  switch (name) {
    case "room_files_list":
      return { items: (await store.listFiles(id)).map(({ id: fileId, name, mimeType, size, createdAt, text }) =>
        ({ id: fileId, name, mimeType, size, createdAt, extracted: Boolean(text), ...(visibleFilesDir && { path: path.join(visibleFilesDir, fileId) }) })) };
    case "room_file_read": {
      const fileId = input?.fileId;
      const file = typeof fileId === "string" && isSafeChatProjectId(fileId) &&
        (await store.listFiles(id)).find((item) => item.id === fileId);
      if (!file) return failure("File not found.");
      if (VIEWABLE_IMAGE_TYPES.has(file.mimeType)) return viewImage(id, file.id, store);
      return file.text || file.extractionError || file.extractionNote ||
        (visibleFilesDir ? binaryPathPrefix + path.join(visibleFilesDir, file.id) + "." : remoteBinary);
    }
    case "room_file_create":
    case "room_file_update": {
      const text = input?.text;
      if (typeof text !== "string") return failure("File text is required.");
      if (Buffer.byteLength(text) > MAX_UPLOAD_SIZE_BYTES) return failure("File exceeds the 25MB upload limit.");
      const bytes = Buffer.from(text);
      if (name === "room_file_update") {
        if (typeof input?.fileId !== "string") return failure("File not found.");
        const result = await store.replaceTextFile(id, input.fileId, bytes, mayWrite);
        if (result.status === "missing") return failure("File not found.");
        if (result.status === "unsupported") return failure("This file is not plain text. Create a new file.");
        return { id: result.file.id, name: result.file.name };
      }
      const filename = typeof input?.name === "string" ? input.name.trim() : "";
      if (!validRoomFilename(filename)) {
        return failure("Provide a filename of up to 200 characters.");
      }
      let mimeType: string;
      try { mimeType = resolveUploadMimeType(undefined, filename); }
      catch (error) { if (error instanceof UploadTypeError) return failure(error.message); throw error; }
      if (!isRawTextMimeType(mimeType)) return failure("Choose a text file extension.");
      const result = await store.addFileDeduped(id, {
        id: randomUUID(), name: filename, mimeType, size: bytes.length, createdAt: Date.now(),
        text: bytes.toString("utf8").slice(0, MAX_PROJECT_FILE_TEXT_CHARS),
      }, bytes, mayWrite);
      return { id: result.file.id, name: result.file.name };
    }
  }
  return failure("Tool is no longer available.");
}
