import fs from "node:fs/promises";
import path from "node:path";
import { decodeRibbonAvatar } from "@mage/shared/ribbon-avatar";
import { readAvatarState } from "../agent-management/files.js";
import { resolveWorkspaceDir } from "../config/index.js";

export const AVATAR_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

/** Largest stored avatar a linked gateway fetches. A 4 MiB file is about 5.4 MB of base64, inside the room frame. */
export const MAX_AVATAR_BYTES = 4 * 1024 * 1024;

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

type Stored = { file: string; mime: string; version: string };
type AvatarAgent = { avatar?: string; workspace: string; workspaceDir?: string };

export function isManagedDefaultAvatar(agent: AvatarAgent): boolean {
  if (!agent.avatar || !/^(?:avatar-[a-f0-9-]{36}|default-(?:[1-9]|10))\.webp$/.test(agent.avatar)) return false;
  return readAvatarState(resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace), agent.avatar).builtIn === true;
}

/** A stored image inside the agent workspace that a remote gateway may fetch, else nothing. */
async function storedAvatar({ avatar, workspace }: AvatarAgent): Promise<Stored | undefined> {
  if (!avatar) return undefined;
  const mime = AVATAR_MIME_TYPES[path.extname(avatar).toLowerCase()];
  if (!mime) return undefined;
  try {
    const root = await fs.realpath(resolveWorkspaceDir(workspace));
    const file = await fs.realpath(path.resolve(root, avatar));
    if (!inside(root, file)) return undefined;
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_AVATAR_BYTES) return undefined;
    return { file, mime, version: `${Math.floor(stat.mtimeMs)}-${stat.ino}-${stat.size}` };
  } catch {
    return undefined;
  }
}

/**
 * What a remote gateway shows for an agent's avatar: emoji and http(s) as stored, a stored image as an opaque
 * version of the file (the viewer fetches the bytes on demand). Nothing when the file is unusable.
 */
export async function portableAvatar(agent: AvatarAgent): Promise<{ avatar: string } | { avatarVersion: string } | undefined> {
  const { avatar } = agent;
  if (!avatar || isManagedDefaultAvatar(agent)) return undefined;
  if (decodeRibbonAvatar(avatar)) return { avatar };
  if (/^\p{Emoji}/u.test(avatar) && avatar.length <= 4) return { avatar };
  if (/^https?:\/\//i.test(avatar)) return { avatar };
  const stored = await storedAvatar(agent);
  return stored && { avatarVersion: stored.version };
}

/** The stored image as the `room_avatar` reply: its type, version and base64 bytes. */
export async function readPortableAvatar(agent: AvatarAgent): Promise<{ mime: string; version: string; data: string } | undefined> {
  const stored = await storedAvatar(agent);
  if (!stored) return undefined;
  try {
    const bytes = await fs.readFile(stored.file);
    if (bytes.length > MAX_AVATAR_BYTES) return undefined;
    return { mime: stored.mime, version: stored.version, data: bytes.toString("base64") };
  } catch {
    return undefined;
  }
}
