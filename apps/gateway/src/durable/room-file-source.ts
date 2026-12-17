import { constants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { resolveWorkspaceDir } from "../config/index.js";
import { MAX_UPLOAD_SIZE_BYTES } from "../media/upload.js";
import { isInsideWorkspaceFolder, touchesSecretFile } from "../relay/device-gate.js";
import { isSecretPath } from "../relay/device-secrets.js";
import { ROOM_FILE_CHUNK_BYTES, roomAttachmentMetadata, type RoomAttachment } from "../rooms/file-tools.js";
import type { ContainerExecutionEnv } from "./sandbox/container-env.js";

type SourceAccess = {
  workspace: string;
  conversationFiles: string;
  sandbox?: ReturnType<ContainerExecutionEnv["fileAccess"]>;
  sandboxRequired: boolean;
  signal?: AbortSignal;
};

export async function withRoomFileSource<T>(
  args: unknown, access: SourceAccess, attach: (source: RoomAttachment, name: string) => T,
): Promise<Awaited<T>> {
  const input = args as { path?: unknown; name?: unknown } | undefined;
  const requested = input?.path;
  if (typeof requested !== "string" || !requested.trim() || requested.includes("\0")) {
    throw new Error("Provide a file path.");
  }

  if (access.sandbox) {
    if (isSecretPath(path.posix.resolve("/workspace", requested))) throw new Error("Secret files cannot be attached.");
    const { name } = roomAttachmentMetadata(input?.name ?? path.posix.basename(requested));
    const bytes = await access.sandbox.read(requested, MAX_UPLOAD_SIZE_BYTES).catch((error: unknown) => {
      if (error instanceof Error && error.message === "Sandbox file exceeds the tool's size limit.") {
        throw new Error("File exceeds the 25MB upload limit.");
      }
      throw error;
    });
    async function* chunks() {
      for (let offset = 0; offset < bytes.length; offset += ROOM_FILE_CHUNK_BYTES) {
        yield bytes.subarray(offset, offset + ROOM_FILE_CHUNK_BYTES);
      }
    }
    access.signal?.throwIfAborted();
    return await attach({ size: bytes.length, bytes: chunks() }, name);
  }
  if (access.sandboxRequired) throw new Error("Sandbox container is unavailable.");

  const workspace = resolveWorkspaceDir(access.workspace);
  const target = path.resolve(workspace, requested);
  if (await touchesSecretFile(target)) throw new Error("Secret files cannot be attached.");
  const real = await fs.realpath(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new Error("File not found.");
    throw error;
  });
  if (!await isInsideWorkspaceFolder(workspace, real) && !await isInsideWorkspaceFolder(access.conversationFiles, real)) {
    throw new Error("Attach a file inside your workspace or this conversation's files folder.");
  }
  if (isSecretPath(real)) throw new Error("Secret files cannot be attached.");

  const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Path must point to a regular file.");
    if (stat.size > MAX_UPLOAD_SIZE_BYTES) throw new Error("File exceeds the 25MB upload limit.");
    const { name } = roomAttachmentMetadata(input?.name ?? path.basename(target));
    access.signal?.throwIfAborted();
    return await attach({ size: stat.size, bytes: readFileChunks(handle, stat.size, access.signal) }, name);
  } finally {
    await handle.close();
  }
}

async function* readFileChunks(handle: FileHandle, size: number, signal?: AbortSignal) {
  let position = 0;
  while (position < size) {
    const bytes = Buffer.allocUnsafe(Math.min(ROOM_FILE_CHUNK_BYTES, size - position));
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, position);
      if (bytesRead === 0) throw new Error("File size changed during transfer.");
      position += bytesRead;
      offset += bytesRead;
    }
    yield bytes;
  }
}
