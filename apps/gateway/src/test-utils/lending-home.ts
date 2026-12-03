import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { clearConfigCacheForTests, loadConfig } from "../config/index.js";
import { writeTestV3Config } from "./v3-config.js";

/** A home whose agents lend to linked gateways. The caller restores `YOPLAI_HOME` and removes the home. */
export async function lendingHome(agents: { id: string; extraYaml?: string; files?: Record<string, Buffer | string> }[]) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-lend-"));
  await writeTestV3Config(home, { agents, extraConfig: { rooms: { lendAgents: true } } });
  for (const { id, files = {} } of agents) {
    for (const [name, data] of Object.entries(files)) await fs.writeFile(path.join(home, "agents", id, name), data);
  }
  process.env.YOPLAI_HOME = home;
  clearConfigCacheForTests();
  loadConfig();
  return home;
}
