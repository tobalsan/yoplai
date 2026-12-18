import { once } from "node:events";
import { createServer } from "node:net";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import os from "node:os";
import { writeTestV3Config } from "../test-utils/v3-config.js";

vi.mock("../agents/container.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/container.js")>()),
  cleanupOrphanContainers: vi.fn(),
}));

describe("gateway graceful shutdown", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("closes the server without preempting the CLI shutdown handler", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mage-shutdown-"));
    const prevHomeDir = process.env.MAGE_HOME;
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;

    process.env.MAGE_HOME = path.join(tmpDir, ".mage");
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;

    await writeTestV3Config(path.join(tmpDir, ".mage"), {
      agents: [{ id: "test-agent", name: "Test Agent" }],
    });

    const onSpy = vi.spyOn(process, "on");
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);

    const { startServer } = await import("./index.js");
    const server = startServer(0, "127.0.0.1");
    const closeSpy = vi.spyOn(server, "close");

    const sigtermCall = onSpy.mock.calls.filter(([event]) => event === "SIGTERM").at(-1);
    const sigintCall = onSpy.mock.calls.filter(([event]) => event === "SIGINT").at(-1);

    expect(sigtermCall).toBeTruthy();
    expect(sigintCall).toBeTruthy();

    const shutdown = sigtermCall?.[1] as () => void;
    shutdown();

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();

    if (sigtermCall) process.off("SIGTERM", sigtermCall[1]);
    if (sigintCall) process.off("SIGINT", sigintCall[1]);

    if (prevHomeDir === undefined) delete process.env.MAGE_HOME;
    else process.env.MAGE_HOME = prevHomeDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
  it("releases the Apps port while a main-server WebSocket is still open", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "mage-shutdown-"));
    vi.stubEnv("MAGE_HOME", home);
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const appsAddress = probe.address();
    if (!appsAddress || typeof appsAddress === "string") throw new Error("Missing Apps address");
    probe.close();
    await once(probe, "close");
    await writeTestV3Config(home, { extraConfig: { apps: { port: appsAddress.port } } });

    const { startServer } = await import("./index.js");
    const on = vi.spyOn(process, "on");
    const server = startServer(0, "127.0.0.1", undefined, { handleSignals: false });
    let socket: WebSocket | undefined;
    try {
      if (!server.listening) await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing gateway address");
      socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
      await once(socket, "open");
      const apps = await fetch(`http://127.0.0.1:${appsAddress.port}/missing`);
      expect(apps.status).toBe(404);
      await apps.text();
      expect(on.mock.calls.map(([event]) => event)).not.toContain("SIGTERM");
      expect(on.mock.calls.map(([event]) => event)).not.toContain("SIGINT");
      const closed = vi.fn();
      server.once("close", closed);

      server.shutdown();

      probe.listen(appsAddress.port, "127.0.0.1");
      await once(probe, "listening");
      expect(closed).not.toHaveBeenCalled();
      expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      if (probe.listening) await new Promise<void>((resolve) => probe.close(() => resolve()));
      const closed = once(server, "close");
      socket?.terminate();
      if (server.listening) server.close();
      await closed;
      await server.closeStores();
      vi.unstubAllEnvs();
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
