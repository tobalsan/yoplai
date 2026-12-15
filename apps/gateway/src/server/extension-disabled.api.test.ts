import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import os from "node:os";
import { z } from "zod";
import { writeTestV3Config } from "../test-utils/v3-config.js";

describe("extension-disabled API responses", () => {
  let tmpDir: string;
  let prevHomeDir: string | undefined;
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-component-404-"));
    prevHomeDir = process.env.YOPLAI_HOME;
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.YOPLAI_HOME = path.join(tmpDir, ".yoplai");
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;

    await writeTestV3Config(path.join(tmpDir, ".yoplai"), {
      agents: [{ id: "main", name: "Main" }],
      extensions: { probe: { enabled: false }, subagents: { enabled: false } },
    });

    vi.resetModules();
    const { clearConfigCacheForTests } = await import("../config/index.js");
    clearConfigCacheForTests();
  });

  afterAll(async () => {
    if (prevHomeDir === undefined) delete process.env.YOPLAI_HOME;
    else process.env.YOPLAI_HOME = prevHomeDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("returns a structured 404 for disabled extension routes", async () => {
    const { app } = await import("./index.js");

    const response = await Promise.resolve(app.request("/api/subagents"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "extension_disabled",
      extension: "subagents",
    });
  });

  it("gates every chat subagent route when the extension is disabled", async () => {
    const { app } = await import("./index.js");
    for (const [method, suffix] of [
      ["GET", "?conversation=main"],
      ["GET", "/r1/logs"],
      ["POST", "/r1/interrupt"],
    ]) {
      const response = await app.request("/api/agents/main/subagents" + suffix, { method });
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ error: "extension_disabled", extension: "subagents" });
    }
  });

  it("serves core main-agent preferences when multi-user is disabled", async () => {
    const { app } = await import("./index.js");
    const initial = await app.request("/api/me/main-agent");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ mainAgentId: null, accessible: false, pickerDismissedAt: null });
    const saved = await app.request("/api/me/main-agent", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mainAgentId: "main" }) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ mainAgentId: "main", accessible: true, pickerDismissedAt: null });
    expect(await (await app.request("/api/me/main-agent")).json()).toEqual({ mainAgentId: "main", accessible: true, pickerDismissedAt: null });
    const cleared = await app.request("/api/me/main-agent", { method: "DELETE" });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ mainAgentId: null, accessible: false, pickerDismissedAt: null });
    for (const url of ["/api/me", "/api/me/admin", "/api/admin/users"]) {
      const blocked = await app.request(url);
      expect(blocked.status).toBe(404);
      expect(await blocked.json()).toEqual({ error: "extension_disabled", extension: "multiUser" });
    }
  });

  it("serves core extension flags through the full app when multi-user is disabled", async () => {
    const { app } = await import("./index.js");
    const expected = { extensions: ["webhooks"], mcp: ["https://a.test/mcp"], system: { extensions: ["webhooks"], mcp: ["https://a.test/mcp"] } };
    const saved = await app.request("/api/admin/top-extensions", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(expected),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual(expected);
    expect(await (await app.request("/api/top-extensions")).json()).toEqual(expected);
    expect(await (await app.request("/api/admin/top-extensions")).json()).toMatchObject(expected);
    expect((await app.request("/api/admin/users")).status).toBe(404);
  });

  it("exempts only the exact core model quota path when multi-user is disabled", async () => {
    const { app } = await import("./index.js");
    const response = await app.request("/api/admin/model-quota");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    // No modelQuota key in the test config: polling is on by default and rings show usage used.
    expect(await response.json()).toMatchObject({ pollingEnabled: true, display: "used", logins: [] });
    for (const url of ["/api/admin/model-quota/extra", "/api/admin/model-quota-other", "/api/admin/users"]) {
      const blocked = await app.request(url);
      expect(blocked.status).toBe(404);
      expect(await blocked.json()).toEqual({ error: "extension_disabled", extension: "multiUser" });
    }
  });

  it("serves the Skills settings page on a single-user gateway", async () => {
    const { app } = await import("./index.js");
    const response = await app.request("/api/admin/skills");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ skills: [], agent: [], system: expect.any(Array) });
    for (const url of ["/api/admin/skills/extra", "/api/admin/skills-other"]) {
      const blocked = await app.request(url);
      expect(blocked.status).toBe(404);
      expect(await blocked.json()).toEqual({ error: "extension_disabled", extension: "multiUser" });
    }
  });

  it("gates routes loaded from an external extension", async () => {
    const { getExtensionRuntime } = await import("../extensions/registry.js");
    getExtensionRuntime().load([
      {
        id: "probe",
        displayName: "Probe",
        description: "Probe extension",
        dependencies: [],
        configSchema: z.object({}),
        routePrefixes: ["/api/probe"],
        validateConfig: () => ({ valid: true, errors: [] }),
        registerRoutes: () => undefined,
        start: async () => undefined,
        stop: async () => undefined,
        capabilities: () => [],
      },
    ]);
    const { app } = await import("./index.js");

    for (const path of ["/api/probe", "/api/probe/sub"]) {
      const response = await Promise.resolve(app.request(path));
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({
        error: "extension_disabled",
        extension: "probe",
      });
    }
  });

  it("F4 relays remote schedules before the local extension gate", async () => {
    const { loadConfig } = await import("../config/index.js");
    const { loadExtensions } = await import("../extensions/registry.js");
    await loadExtensions(loadConfig());
    const state = await import("../relay/state.js");
    state.configureRelay("127.0.0.1", false);
    state.getRemoteGatewayStore().save({ name: "east", url: "https://east.test", token: "fake-bearer" });
    state.getRemoteGatewayStore().save({ name: "west", url: "https://west.test", token: "fake-west-bearer" });
    const remote = vi.fn(async () => Response.json({ remote: true }));
    vi.stubGlobal("fetch", remote);
    try {
      const { app } = await import("./index.js");
      for (const [url, method, body] of [
        ["/api/schedules?agent=agent@east", "GET"],
        ["/api/schedules", "POST", { agentId: "agent@east", name: "remote" }],
        ["/api/schedules/agent@east/job", "PATCH", { name: "remote" }],
        ["/api/schedules/agent@east/job", "DELETE"],
        ["/api/schedules/agent@east/job/run", "POST"],
        ["/api/relay/gateways/east/api/schedules?agent=agent", "GET"],
      ] as const) {
        const response = await app.request(url, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
        expect(response.status, `${method} ${url}`).toBe(200);
        expect(await response.json()).toEqual({ remote: true });
      }
      expect(remote).toHaveBeenCalledTimes(6);
      for (const url of [
        "/api/mcp/servers?agent=agent@east", "/api/mcp/oauth/status?agent=agent@east",
        "/api/oauth/google/status?agent=agent@east", "/api/agents/agent@east/extensions",
        "/api/agents/agent@east/connections", "/api/agents/agent@east/webhooks",
        "/api/relay/gateways/east/api/schedule-alerts", "/api/relay/gateways/east/api/capabilities",
      ]) {
        expect((await app.request(url)).status, url).toBe(200);
      }
      remote.mockClear();
      for (const [url, method, body] of [
        ["/api/schedules?agent=main", "GET"],
        ["/api/schedules", "POST", { agentId: "main", name: "local" }],
        ["/api/schedules/main/job", "DELETE"],
      ] as const) {
        const response = await app.request(url, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "extension_disabled", extension: "scheduler" });
      }
      for (const [url, headers, status] of [
        ["/api/schedules/agent@east/job", { origin: "https://foreign.test" }, 403],
        ["/api/schedules/agent@east/job", { "x-forwarded-for": "192.0.2.1" }, 403],
        ["/api/schedules/agent@missing/job", {}, 404],
        ["/api/relay/gateways/east/api/schedules/agent@west/job", {}, 400],
        ["/api/relay/gateways/east/api/projects/job", {}, 405],
      ] as const) {
        expect((await app.request(url, { method: "DELETE", headers })).status, url).toBe(status);
      }
      const unrelated = await app.request("/api/subagents?agent=agent@east");
      expect(unrelated.status).toBe(404);
      expect(await unrelated.json()).toEqual({ error: "extension_disabled", extension: "subagents" });
      expect(remote).not.toHaveBeenCalled();
      await expect(fs.access(path.join(tmpDir, ".yoplai/agents/main/cron/jobs.json"))).rejects.toMatchObject({ code: "ENOENT" });
      state.configureRelay("127.0.0.1", true);
      expect((await app.request("/api/relay/gateways/east/api/schedules?agent=agent")).status).toBe(403);
      expect((await app.request("/api/schedules?agent=agent@east")).status).toBe(404);
      expect(remote).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      state.getRemoteGatewayStore().remove("east");
      state.getRemoteGatewayStore().remove("west");
      state.configureRelay("127.0.0.1", true);
    }
  });

});
