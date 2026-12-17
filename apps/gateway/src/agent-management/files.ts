import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ModelSourceSchema, readEnv } from "@mage/shared";
import { decodeRibbonAvatar, encodeRibbonAvatar, ribbonAvatarSchema } from "@mage/shared/ribbon-avatar";
import { writeFileAtomic, writeJsonAtomic } from "../util/atomic-write.js";

export const creatorFile = ".created-by.json";
const avatarFile = ".agent-avatar.json";
const defaultFaceSchema = z.number().int().min(1).max(10);
export const avatarChoiceSchema = z.union([ribbonAvatarSchema, defaultFaceSchema, z.null()]);
export const modelChoiceSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  source: ModelSourceSchema.optional(),
  runtime: z.string().min(1).optional(),
}).strict();
type ModelChoice = z.infer<typeof modelChoiceSchema>;
export function matchesModelChoice(row: ModelChoice, choice: ModelChoice) {
  return row.provider === choice.provider && row.model === choice.model && row.runtime === choice.runtime
    && (!choice.source || row.source === choice.source);
}
export function modelSelection(choice: ModelChoice) {
  return {
    sdk: choice.runtime,
    model: {
      provider: choice.runtime ?? choice.provider,
      model: choice.model,
      source: choice.runtime ? undefined : choice.source,
    },
  };
}

const generatedAvatar = /^avatar-[a-f0-9-]{36}\.(?:png|jpg|gif|webp)$/;
const defaultAvatar = /^default-([1-9]|10)\.webp$/;
const avatarFilename = z.string().refine((name) => generatedAvatar.test(name) || defaultAvatar.test(name));
const avatarDigest = z.string().regex(/^[a-f0-9]{64}$/);
const managedAvatarFile = z.object({ filename: avatarFilename, digest: avatarDigest });
export type ManagedAvatarFile = z.infer<typeof managedAvatarFile>;
const avatarStateSchema = z.object({
  filename: z.string().nullable(), face: defaultFaceSchema.optional(), custom: z.boolean(),
  digest: avatarDigest.optional(),
  obsolete: z.array(z.union([managedAvatarFile, avatarFilename])).optional(),
});
type AvatarState = z.infer<typeof avatarStateSchema>;

export class AgentManagementError extends Error {
  constructor(readonly code: string, readonly status: 400 | 403 | 404 | 409 | 413 | 500, message: string) {
    super(message);
  }
}

export function isReservedText(value: string | undefined | null): boolean {
  return !!value && /^\$(?:env|secret):/.test(value.trimStart());
}

export function readAgentOwner(directory: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(path.join(directory, creatorFile), "utf8")) as { userId?: unknown } | null;
    return typeof value?.userId === "string" && value.userId ? value.userId : undefined;
  } catch {
    return undefined;
  }
}

export async function withAgentsLock<T>(parent: string, task: () => Promise<T>): Promise<T> {
  await fs.mkdir(parent, { recursive: true });
  // Load the lock after the gateway installs its shutdown handler.
  const { default: lockfile } = await import("proper-lockfile");
  const release = await lockfile.lock(parent, { realpath: false, retries: { retries: 50, minTimeout: 20, maxTimeout: 200 } });
  try {
    return await task();
  } finally {
    await release();
  }
}

export function readAvatarState(directory: string, avatar: string | undefined): {
  custom: boolean;
  builtIn?: boolean;
  face?: number;
  managedFile?: ManagedAvatarFile;
  obsolete?: ManagedAvatarFile[];
} {
  try {
    const state = avatarStateSchema.parse(JSON.parse(readFileSync(path.join(directory, avatarFile), "utf8")));
    if ((state.filename ?? undefined) === avatar) {
      const obsolete = state.obsolete?.filter((file) => typeof file !== "string");
      if (!state.filename || decodeRibbonAvatar(state.filename)) return { custom: false, obsolete };
      if (generatedAvatar.test(state.filename) || defaultAvatar.test(state.filename)) {
        const digest = state.custom ? state.digest : stockAvatarDigest(state.face);
        const file = digest && { filename: state.filename, digest };
        const managedFile = file && matchesAvatarFile(directory, file) ? file : undefined;
        if (state.custom || managedFile) {
          return { custom: state.custom, builtIn: !state.custom, face: state.face, managedFile, obsolete };
        }
        return { custom: true, obsolete };
      }
    }
  } catch {
    // Older workspaces have no avatar metadata.
  }
  const legacyFace = avatar && defaultAvatar.exec(avatar)?.[1];
  if (legacyFace) {
    const digest = stockAvatarDigest(Number(legacyFace));
    if (digest && matchesAvatarFile(directory, { filename: avatar, digest })) {
      return { custom: false, builtIn: true, face: Number(legacyFace) };
    }
  }
  return { custom: !!avatar && !decodeRibbonAvatar(avatar) && !(/^\p{Emoji}/u.test(avatar) && avatar.length <= 4) };
}

export type UploadedAvatar = { bytes: Buffer; extension: "png" | "jpg" | "webp" | "gif" };
const maxAvatarSize = 2 * 1024 * 1024;

export function avatarImageExtension(bytes: Buffer): UploadedAvatar["extension"] | undefined {
  return bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "png"
    : bytes.subarray(0, 3).toString("hex") === "ffd8ff" ? "jpg"
    : bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP" ? "webp"
    : /^(GIF87a|GIF89a)$/.test(bytes.toString("latin1", 0, 6)) ? "gif"
    : undefined;
}

export async function readAvatarUpload(file: File): Promise<UploadedAvatar> {
  if (file.size > maxAvatarSize) throw new AgentManagementError("avatar_too_large", 413, "Choose an image of 2 MB or less.");
  const bytes = Buffer.from(await file.arrayBuffer());
  const extension = avatarImageExtension(bytes);
  if (!extension) throw new AgentManagementError("invalid_avatar", 400, "Choose a PNG, JPEG, WebP, or GIF image.");
  return { bytes, extension };
}

function defaultFaceBytes(face: number) {
  const filename = `default-${face}.webp`;
  const webDist = readEnv("WEB_DIST");
  if (webDist) return readFileSync(path.join(webDist, "avatars", filename));
  const bundled = fileURLToPath(new URL(`./avatars/${filename}`, import.meta.url));
  try {
    return readFileSync(bundled);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return readFileSync(new URL(`../../../web/public/avatars/${filename}`, import.meta.url));
  }
}

function digestAvatar(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function stockAvatarDigest(face: number | undefined) {
  try {
    return face === undefined ? undefined : digestAvatar(defaultFaceBytes(face));
  } catch {
    return undefined;
  }
}

function matchesAvatarFile(directory: string, { filename, digest }: ManagedAvatarFile) {
  try {
    const file = path.join(directory, filename);
    const stat = lstatSync(file);
    return stat.isFile() && stat.size <= maxAvatarSize && digestAvatar(readFileSync(file)) === digest;
  } catch {
    return false;
  }
}

export function removeManagedAvatar(directory: string, file: ManagedAvatarFile) {
  if (matchesAvatarFile(directory, file)) rmSync(path.join(directory, file.filename), { force: true });
}

export async function stageAvatar(directory: string, choice: z.infer<typeof avatarChoiceSchema>, upload?: UploadedAvatar, onboarding = false): Promise<AvatarState> {
  const face = typeof choice === "number" ? choice : undefined;
  if (upload) {
    const filename = `avatar-${randomUUID()}.${upload.extension}`;
    await writeFileAtomic(path.join(directory, filename), upload.bytes);
    return { filename, face, custom: true, digest: digestAvatar(upload.bytes) };
  }
  if (face !== undefined) {
    const filename = onboarding ? `default-${face}.webp` : `avatar-${randomUUID()}.webp`;
    const bytes = defaultFaceBytes(face);
    await writeFileAtomic(path.join(directory, filename), bytes);
    return { filename, face, custom: false, digest: digestAvatar(bytes) };
  }
  return { filename: choice && typeof choice === "object" ? encodeRibbonAvatar(choice) : null, custom: false };
}

export function writeAvatarState(directory: string, state: AvatarState) {
  return writeJsonAtomic(path.join(directory, avatarFile), state);
}
