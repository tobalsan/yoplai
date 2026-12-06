import fs from "node:fs/promises";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";
import { writeTestV3Config } from "../test-utils/v3-config.js";

it("closes setup and links on a live multi-user reload", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-mode-"));
  const home = path.join(root, "yoplai");
  stubDesktopTestEnv(root, home);
  const closers: (() => void | Promise<void>)[] = [];
  try {
    const extraConfig = { apps: { port: 0 } };
    await writeTestV3Config(home, { extraConfig });
    const config = await import("../config/index.js");
    const registry = await import("../extensions/registry.js");
    const { createExtensionContext, bindExtensionContext } = await import("../extensions/context.js");
    const { reloadAfterExtensionWrite } = await import("../extensions/reload.js");
    const { buildInnerApi } = await import("./api.core.js");
    const initialConfig = config.loadConfig();
    const extensions = await registry.loadExtensions(initialConfig);
    const context = createExtensionContext(initialConfig);
    for (const extension of extensions) await extension.start(bindExtensionContext(context, extension));
    closers.push(registry.stopCurrentExtensions);
    registry.setExtensionActivator(async (extension) => { await extension.start(bindExtensionContext(context, extension)); }, buildInnerApi, buildInnerApi(extensions));
    const signals = ["SIGTERM", "SIGINT"] as const;
    const previous = signals.map((signal) => process.listeners(signal));
    const { startServer } = await import("./index.js");
    const server = startServer(0, "127.0.0.1");
    closers.push(async () => {
      signals.forEach((signal, index) => {
        for (const listener of process.listeners(signal)) {
          if (!previous[index].includes(listener)) process.off(signal, listener);
        }
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    if (!server.listening) await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = (route: string) => fetch(`${url}${route}`, { headers: { connection: "close" } });
    const setup = () => get("/api/desktop-setup");
    const link = () => get("/api/relay/link/callback");
    expect((await setup()).status).toBe(200);
    expect((await link()).status).toBe(200);

    await writeTestV3Config(home, {
      extraConfig,
      extensions: { multiUser: { enabled: true, emailAndPassword: { enabled: true }, sessionSecret: "x".repeat(32) } },
    });
    await reloadAfterExtensionWrite();

    const [setupStatus, linkStatus] = await Promise.all([
      setup().then((response) => response.status),
      link().then((response) => response.status),
    ]);
    expect({ setupStatus, linkStatus }).toEqual({ setupStatus: 403, linkStatus: 403 });
  } finally {
    for (const close of closers.reverse()) await close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 10_000);
