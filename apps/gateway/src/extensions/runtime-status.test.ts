import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { GatewayConfigSchema } from "@yoplai/shared";
import { getExtensionRuntime, loadExtensions } from "./registry.js";
import { readRuntimeStatuses, runtimeCliBinary, runtimeCliDetected } from "./runtime-status.js";

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';

async function writeRuntimeExtension(
  root: string, folder: string, id: string, runtimeId: string, withIcon: boolean,
  status = { installed: true } as Record<string, unknown>,
) {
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
        status: async () => { await globalThis.__statusGate; return ${JSON.stringify(status)}; },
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

it("detects a CLI only when it is installed and not signed out", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "yoplai-runtime-detect-"));
  await writeRuntimeExtension(root, "a", "a", "installed-cli", false, { installed: true });
  await writeRuntimeExtension(root, "b", "b", "signed-in-cli", false, { installed: true, signedIn: true });
  await writeRuntimeExtension(root, "c", "c", "signed-out-cli", false, { installed: true, signedIn: false });
  await writeRuntimeExtension(root, "d", "d", "missing-cli", false, { installed: false });
  await loadExtensions(GatewayConfigSchema.parse({ version: 3, extensionsPath: root, agents: [] }));

  expect(await runtimeCliDetected("installed-cli")).toBe(true);
  expect(await runtimeCliDetected("signed-in-cli")).toBe(true);
  expect(await runtimeCliDetected("signed-out-cli")).toBe(false);
  expect(await runtimeCliDetected("missing-cli")).toBe(false);
  expect(await runtimeCliDetected("unregistered-cli")).toBe(false);
});

it("gives a CLI's path only when it is installed and not signed out", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "yoplai-runtime-binary-"));
  await writeRuntimeExtension(root, "a", "a", "path-cli", false, { installed: true, signedIn: true, binaryPath: "/opt/a/bin/cli" });
  await writeRuntimeExtension(root, "b", "b", "path-signed-out-cli", false, { installed: true, signedIn: false, binaryPath: "/opt/b/bin/cli" });
  await writeRuntimeExtension(root, "c", "c", "pathless-cli", false, { installed: true });
  await writeRuntimeExtension(root, "d", "d", "path-missing-cli", false, { installed: false, binaryPath: "/opt/d/bin/cli" });
  await loadExtensions(GatewayConfigSchema.parse({ version: 3, extensionsPath: root, agents: [] }));

  expect(await runtimeCliBinary("path-cli")).toBe("/opt/a/bin/cli");
  expect(await runtimeCliBinary("path-signed-out-cli")).toBeUndefined();
  expect(await runtimeCliBinary("pathless-cli")).toBeUndefined();
  expect(await runtimeCliBinary("path-missing-cli")).toBeUndefined();
  expect(await runtimeCliBinary("unregistered-cli")).toBeUndefined();
});

it("does not reuse a replaced runtime's probe for the same id", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "yoplai-runtime-replace-"));
  await writeRuntimeExtension(root, "a", "a", "swap-cli", false, { installed: true });
  await loadExtensions(GatewayConfigSchema.parse({ version: 3, extensionsPath: root, agents: [] }));
  expect(await runtimeCliDetected("swap-cli")).toBe(true);
  // Reinstalled without its CLI: a new runtime object under the same id.
  await rm(root, { recursive: true, force: true });
  await writeRuntimeExtension(root, "a2", "a", "swap-cli", false, { installed: false });
  await loadExtensions(GatewayConfigSchema.parse({ version: 3, extensionsPath: root, agents: [] }));
  expect(await runtimeCliDetected("swap-cli")).toBe(false);
});

it("does not trust a probe that resolves after its runtime was replaced", async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "yoplai-runtime-inflight-"));
  let open!: () => void;
  (globalThis as { __statusGate?: Promise<void> }).__statusGate = new Promise((resolve) => { open = resolve; });
  try {
    await writeRuntimeExtension(root, "a", "a", "inflight-cli", false, { installed: true });
    await loadExtensions(GatewayConfigSchema.parse({ version: 3, extensionsPath: root, agents: [] }));
    const detected = runtimeCliDetected("inflight-cli");
    // Reinstalled without its CLI while the old probe is still running.
    await rm(root, { recursive: true, force: true });
    await writeRuntimeExtension(root, "a2", "a", "inflight-cli", false, { installed: false });
    await loadExtensions(GatewayConfigSchema.parse({ version: 3, extensionsPath: root, agents: [] }));
    open();
    expect(await detected).toBe(false);
  } finally {
    delete (globalThis as { __statusGate?: Promise<void> }).__statusGate;
  }
});
