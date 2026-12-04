import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

type WriteMode = number | { exact: number };

// Writes via a sibling temp file then rename; a failed write leaves the
// previous file intact and no temp file behind.
export async function writeFileAtomic(
  file: string,
  data: string | Uint8Array,
  mode?: WriteMode,
): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporary, data, { mode: typeof mode === "number" ? mode : mode?.exact });
    if (typeof mode === "object") await fs.chmod(temporary, mode.exact);
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function writeJsonAtomic(file: string, value: unknown, mode?: WriteMode): Promise<void> {
  return writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}
