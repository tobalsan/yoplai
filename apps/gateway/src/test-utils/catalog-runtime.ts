import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const fixture = fileURLToPath(new URL("../extensions/release-catalog-runtime.fixture.mts", import.meta.url));

/**
 * Runs the catalog fixture in a fresh gateway process with its own home. Each mode boots the whole gateway through
 * tsx, so one mode costs several seconds on a CI runner: keep new modes in the file whose modes share their theme.
 */
export async function runCatalogRuntimeFixture(mode: string | string[], timeout = 25_000, env: NodeJS.ProcessEnv = {}) {
  const home = await fs.mkdtemp(path.join(process.cwd(), "node_modules/catalog-runtime-"));
  try {
    for (const step of [mode].flat()) {
      await run(process.execPath, ["--conditions=development", "--import", "tsx", fixture, step], {
        env: { ...process.env, ...env, YOPLAI_HOME: home }, timeout,
      });
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}
