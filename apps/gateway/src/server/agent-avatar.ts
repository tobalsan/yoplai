import fs from "node:fs/promises";
import path from "node:path";
import { resolveWorkspaceDir } from "../config/index.js";

export const AVATAR_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

/** Largest stored avatar sent inline to a linked gateway. */
export const INLINE_AVATAR_BYTES = 128 * 1024;

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * An avatar a remote gateway can show: emoji and http(s) as stored, a stored image
 * as a `data:` URL. Nothing when the file is unusable, so the viewer shows its default.
 */
export async function portableAvatar(agent: { avatar?: string; workspace: string }): Promise<string | undefined> {
  const avatar = agent.avatar;
  if (!avatar) return undefined;
  if (/^\p{Emoji}/u.test(avatar) && avatar.length <= 4) return avatar;
  if (/^https?:\/\//i.test(avatar)) return avatar;
  const mime = AVATAR_MIME_TYPES[path.extname(avatar).toLowerCase()];
  if (!mime) return undefined;
  try {
    const root = await fs.realpath(resolveWorkspaceDir(agent.workspace));
    const file = await fs.realpath(path.resolve(root, avatar));
    if (!inside(root, file)) return undefined;
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > INLINE_AVATAR_BYTES) return undefined;
    return `data:${mime};base64,${(await fs.readFile(file)).toString("base64")}`;
  } catch {
    return undefined;
  }
}
