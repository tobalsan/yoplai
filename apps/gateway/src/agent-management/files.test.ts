import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readAvatarState } from "./files.js";

it("distinguishes an old built-in file from a user image with the same name", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mage-ribbon-fixture-"));
  const filename = "default-1.webp";
  try {
    await fs.copyFile(new URL(`../../../web/public/avatars/${filename}`, import.meta.url), path.join(directory, filename));
    expect(readAvatarState(directory, filename)).toEqual({ custom: false, builtIn: true, face: 1 });
    await fs.copyFile(new URL("../../../web/public/avatars/default-2.webp", import.meta.url), path.join(directory, filename));
    expect(readAvatarState(directory, filename)).toEqual({ custom: true });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
