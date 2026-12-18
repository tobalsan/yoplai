import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "mage-upload-"));
  vi.stubEnv("MAGE_HOME", home);
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

it.each([
  ["photo.png", "image/png", "ffd8ffe00000000000000000", "image/jpeg", ".jpg"],
  ["drawing.png", "image/png", "89504e470d0a1a0a00000000", "image/png", ".png"],
  ["diagram.svg", "image/svg+xml", "3c7376672f3e", "image/svg+xml", ".svg"],
  ["report.pdf", "application/pdf", "255044462d312e370a", "application/pdf", ".pdf"],
] as const)("saves %s with the expected MIME type and extension", async (
  displayName, declaredType, hex, expectedType, expectedExt,
) => {
  const { saveUploadedFile } = await import("./upload.js");
  const { getMediaFileMetadata } = await import("./metadata.js");
  const bytes = Buffer.from(hex, "hex");

  const saved = await saveUploadedFile(bytes, declaredType, displayName);

  expect(saved.mimeType).toBe(expectedType);
  expect(path.extname(saved.filename)).toBe(expectedExt);
  expect(path.basename(saved.path)).toBe(saved.filename);
  await expect(fs.readFile(saved.path)).resolves.toEqual(bytes);
  await expect(getMediaFileMetadata(path.parse(saved.filename).name)).resolves.toMatchObject({
    filename: displayName,
    storedFilename: saved.filename,
    mimeType: expectedType,
  });
});
