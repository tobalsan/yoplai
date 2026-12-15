import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { profilePhotoTypes, type LocalProfile } from "@yoplai/shared/local-profile";
import { avatarImageExtension, withAgentsLock } from "../agent-management/files.js";
import { CONFIG_DIR, loadConfig } from "../config/index.js";
import { writeFileAtomic } from "../util/atomic-write.js";

export function localUserName() {
  return loadConfig().localUser?.name?.trim() || null;
}
export function localProfile(): LocalProfile {
  const local = loadConfig().localUser;
  const name = localUserName();
  const email = local?.email?.trim() || null;
  const hash = email && createHash("sha256").update(email.toLowerCase()).digest("hex");
  const photo = storedPhoto();
  const photoUrl = photo ? `/api/me/profile/photo?v=${photo.version}` : null;
  return { name, email, photoUrl, gravatarUrl: hash ? `https://gravatar.com/avatar/${hash}?s=256&d=404` : null };
}

const photoFiles = () => profilePhotoTypes.map((type) => ({
  type,
  file: path.join(CONFIG_DIR, "local-user", `photo.${type.slice("image/".length)}`),
}));

function storedPhoto() {
  let latest: ReturnType<typeof photoFiles>[number] & { modified: bigint; version: string } | undefined;
  for (const photo of photoFiles()) {
    const stat = statSync(photo.file, { bigint: true, throwIfNoEntry: false });
    if (stat?.isFile() && (!latest || stat.mtimeNs > latest.modified)) {
      latest = { ...photo, modified: stat.mtimeNs, version: `${stat.mtimeNs}-${stat.size}-${stat.ino}` };
    }
  }
  return latest;
}

export async function readLocalPhoto() {
  const photo = storedPhoto();
  if (!photo) return null;
  try {
    return { type: photo.type, bytes: await fs.readFile(photo.file) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function saveLocalPhoto(type?: string, bytes?: Uint8Array) {
  return withAgentsLock(path.join(CONFIG_DIR, "local-user"), async () => {
    const photos = photoFiles();
    const replacement = photos.find((photo) => photo.type === type);
    if (replacement && bytes) await writeFileAtomic(replacement.file, bytes, 0o600);
    for (const photo of photos) {
      if (photo !== replacement) await fs.rm(photo.file, { force: true });
    }
    return localProfile();
  });
}

export function acceptsProfilePhoto(type: string) {
  return profilePhotoTypes.some((allowed) => allowed === type);
}

export function localDisplay() {
  const { name, photoUrl, gravatarUrl } = localProfile();
  return { name: name ?? "Local user", image: photoUrl ?? gravatarUrl };
}

export function matchesProfilePhoto(type: string, bytes: Buffer) {
  const extension = avatarImageExtension(bytes);
  return !!extension && type === `image/${extension === "jpg" ? "jpeg" : extension}`;
}
