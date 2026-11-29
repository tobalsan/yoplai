import crypto from "node:crypto";
import type { Context } from "hono";
import { MAX_UPLOAD_SIZE_BYTES, resolveUploadMimeType, UploadTypeError } from "../media/upload.js";
import { extractProjectFile } from "./extraction.js";
import type { ChatProjectFile, ChatProjectStore } from "./store.js";

export function fileListItem({ text, ...file }: ChatProjectFile) {
  return { ...file, extracted: Boolean(text) };
}

export async function uploadProjectFile(
  c: Context,
  store: ChatProjectStore,
  id: string,
  mayWrite?: () => boolean,
) {
  const body = await c.req.parseBody();
  const upload = body.file;
  if (!(upload instanceof File)) return c.json({ error: "File required" }, 400);
  if (upload.size > MAX_UPLOAD_SIZE_BYTES) return c.json({ error: "File exceeds the 25MB upload limit" }, 413);
  let mimeType: string;
  try { mimeType = resolveUploadMimeType(upload.type, upload.name); }
  catch (error) { if (error instanceof UploadTypeError) return c.json({ error: error.message }, 400); throw error; }
  const file = { id: crypto.randomUUID(), name: upload.name.split(/[\\/]/).pop()!.slice(0, 200), mimeType, size: upload.size, createdAt: Date.now() };
  const bytes = Buffer.from(await upload.arrayBuffer());
  if (!await store.addFile(id, file, bytes, mayWrite)) return c.json({ error: "Project not found" }, 404);
  await extractProjectFile(store, id, file);
  return c.json(file, 201);
}
