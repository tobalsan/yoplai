import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { writeTestV3Config } from "../test-utils/v3-config.js";

const run = promisify(execFile);
const gatewayModule = new URL("./gateway.ts", import.meta.url).href;
const relayModule = new URL("../relay/state.ts", import.meta.url).href;
const boot = `
  import assert from "node:assert/strict";
  import { startGatewayCommand } from ${JSON.stringify(gatewayModule)};
  import { getGatewayListener } from ${JSON.stringify(relayModule)};
  const gateway = await startGatewayCommand({ port: "0", host: "127.0.0.1" });
  const listener = getGatewayListener();
  const response = await fetch("http://127.0.0.1:" + listener.port + "/health", { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  await gateway.closeDurableHosts();
  process.exit(0);
`;

const extension = `
  const observed = [process.env.YOPLAI_HOME, process.env.YOPLAI_DOTENV_PROBE, process.env.YOPLAI_CONFIG_PROBE];
  module.exports = {
    id: "envProbe", displayName: "Environment Probe", description: "", dependencies: [],
    routePrefixes: [], configSchema: { parse: value => value, safeParse: data => ({ success: true, data }) },
    validateConfig: () => ({ valid: true, errors: [] }), registerRoutes() {},
    async start() { console.log("extension env " + JSON.stringify(observed)); },
    async stop() {}, capabilities: () => [],
  };
`;

it.each(["Yoplai defaults", "Mage defaults", "Mage override", "both overrides"] as const)(
  "boots a gateway with %s and exposes legacy aliases to an extension",
  async (scenario) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mage-upgrade-"));
    const legacy = scenario === "Yoplai defaults";
    const override = scenario === "Mage override" || scenario === "both overrides";
    const home = path.join(root, legacy ? ".yoplai" : ".mage");
    try {
      const file = await writeTestV3Config(home, {
        extraConfig: {
          agents: legacy ? "$YOPLAI_HOME/agents/*" : "$MAGE_HOME/agents/*",
          ui: { enabled: false },
          apps: { port: 0 },
          ...(override && { env: { MAGE_CONFIG_PROBE: "config" } }),
        },
        extensions: { envProbe: { enabled: true } },
      });
      if (legacy) await fs.rename(file, path.join(home, "yoplai.json"));
      const extensionDir = path.join(home, "extensions", "env-probe");
      await fs.mkdir(extensionDir, { recursive: true });
      await fs.writeFile(path.join(extensionDir, "index.js"), extension);
      if (override) await fs.writeFile(path.join(home, ".env"), "MAGE_DOTENV_PROBE=dotenv\n");
      const { stdout, stderr } = await run(process.execPath, [
        "--conditions=development", "--import", "tsx", "--input-type=module", "-e", boot,
      ], {
        env: {
          HOME: root,
          PATH: process.env.PATH,
          ...(legacy ? { YOPLAI_UI_PORT: "34210" } : { MAGE_UI_PORT: "34210" }),
          ...(override && { MAGE_HOME: home }),
          ...(scenario === "both overrides" ? { YOPLAI_HOME: path.join(root, "wrong-home") } : {}),
        },
        timeout: 20_000,
      });
      const warnings = stderr.split("\n").filter((line) => line.startsWith("[config]"));
      if (legacy) {
        expect(warnings).toHaveLength(4);
        expect(warnings).toEqual(expect.arrayContaining([
          expect.stringContaining(`Using legacy ${home};`),
          expect.stringContaining(`Using legacy ${path.join(home, "yoplai.json")};`),
          expect.stringContaining("$YOPLAI_HOME in config values is deprecated"),
          expect.stringContaining("YOPLAI_UI_PORT is deprecated"),
        ]));
      } else {
        expect(warnings).toEqual([]);
      }
      expect(stdout).toContain("extension env " + JSON.stringify(override ? [home, "dotenv", "config"] : [null, null, null]));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  25_000,
);
