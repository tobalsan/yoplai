import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { GatewayConfigSchema } from "@yoplai/shared";
import { getExtensionRuntime, loadExtensions } from "./registry.js";
import { readRuntimeStatuses } from "./runtime-status.js";

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';

async function writeRuntimeExtension(root: string, folder: string, id: string, runtimeId: string, withIcon: boolean) {
  const dir = path.join(root, folder);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
  if (withIcon) await writeFile(path.join(dir, "icon.svg"), icon);
  await writeFile(path.join(dir, "index.js"), `
    export default {
      id: ${JSON.stringify(id)}, displayName: "Fixture", description: "A local CLI fixture.", dependencies: [],
      configSchema: { parse: (value) => value, safeParse: (value) => ({ success: true, data: value }) },
      routePrefixes: [],
      validateConfig: () => ({ valid: true, errors: [] }),
      registerRoutes: () => undefined, start: async () => undefined, stop: async () => undefined,
      capabilities: () => [],
      getRuntimes: () => [{
        id: ${JSON.stringify(runtimeId)}, displayName: ${JSON.stringify(runtimeId)},
        capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: false, fullHistory: false },
        resolveDisplayModel: ({ model }) => model,
        run: async () => ({ text: "" }),
        status: async () => ({ installed: true }),
      }],
    };
  `);
}

let root: string | undefined;
afterEach(async () => {
  getExtensionRuntime().publish([]);
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

it("shows the icon of the extension that provides each CLI runtime", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "yoplai-runtime-icons-"));
  // The folder name need not match the extension id: the icon comes from where it loaded.
  await writeRuntimeExtension(root, "marked-folder", "marked", "marked-cli", true);
  await writeRuntimeExtension(root, "plain", "plain", "plain-cli", false);
  await loadExtensions(GatewayConfigSchema.parse({ version: 3, extensionsPath: root, agents: [] }));

  expect(await readRuntimeStatuses({ refresh: true })).toEqual([
    {
      id: "marked-cli", displayName: "marked-cli", installed: true, state: "installed",
      iconDataUri: `data:image/svg+xml;base64,${Buffer.from(icon).toString("base64")}`,
    },
    { id: "plain-cli", displayName: "plain-cli", installed: true, state: "installed" },
  ]);
});
