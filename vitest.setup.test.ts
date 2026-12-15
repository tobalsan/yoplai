import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL(".", import.meta.url));
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

// A test file's worker runs vitest.setup.ts before the test's own imports. This does the same in a child
// process that inherits the legacy variables, as a shell inside a Mage agent would.
it("strips an inherited YOPLAI_HOME and YOPLAI_CONFIG, so a test cannot write into the legacy install they name", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mage-setup-"));
  roots.push(root);
  const home = path.join(root, "home");
  await fs.mkdir(home);
  const legacyHome = path.join(root, "legacy-home");
  const sentinel = path.join(legacyHome, "settings.json");
  await fs.mkdir(legacyHome);
  await fs.writeFile(sentinel, "legacy settings");
  const script = `
    await import("./vitest.setup.ts");
    const { resolveHomeDir } = await import("./packages/shared/src/config-path.ts");
    console.log(JSON.stringify({
      yoplaiHome: process.env.YOPLAI_HOME ?? null,
      yoplaiConfig: process.env.YOPLAI_CONFIG ?? null,
      home: resolveHomeDir(),
    }));
  `;
  const { stdout } = await exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: repo,
    env: { PATH: process.env.PATH, HOME: home, YOPLAI_HOME: legacyHome, YOPLAI_CONFIG: sentinel },
    // tsx compiles the setup and the shared package from source: seconds on a loaded CI runner.
    timeout: 30_000,
  });
  // Either variable left in place would resolve the config home to the sentinel.
  expect(JSON.parse(stdout)).toEqual({ yoplaiHome: null, yoplaiConfig: null, home: path.join(home, ".mage") });
  await expect(fs.readFile(sentinel, "utf8")).resolves.toBe("legacy settings");
  await expect(fs.readdir(legacyHome)).resolves.toEqual(["settings.json"]);
}, 35_000);
