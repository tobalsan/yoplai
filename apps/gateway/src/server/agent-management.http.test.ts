import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { z } from "zod";
import type { AgentRuntime } from "@mage/shared";
import { writeTestAgent, writeTestV3Config } from "../test-utils/v3-config.js";

const model = { provider: "fictional-provider", model: "fictional-model" };
const fallbackModel = { provider: "fictional-provider", model: "fictional-backup" };
const localChoice = { provider: "opencode", model: "marigold", source: "opencode", runtime: "opencode" } as const;
const legacyChoice = { provider: "opencode", model: "marigold", source: "opencode" } as const;
const draftAuth = vi.fn(async () => { throw new Error("provider unavailable"); });

vi.mock("../desktop/model-access.js", async (importOriginal) => {
  const { createModelAccess, modelListResponse } = await importOriginal<typeof import("../desktop/model-access.js")>();
  return {
    modelListResponse,
    createModelAccess(home: string) {
      const access = createModelAccess(home);
      return {
        ...access,
        listModels: async (options?: Parameters<typeof access.listModels>[0]) => [
          ...["owned", "environment"].map((source) => ({ ...model, source, name: "Example Model", ready: true })),
          { ...fallbackModel, name: "Backup Model", source: "owned", ready: true },
          { ...legacyChoice, name: "Marigold Login", ready: true },
          ...(await access.listModels(options)).filter((row) => row.runtime),
        ],
        getAuth: draftAuth,
      };
    },
  };
});

type Account = { id: string; cookie: string };
const modePath = "/api/admin/agent-management";

// ALG-751 Testing Decisions and the 16:11 Groom GO approve real HTTP here.
describe("agent management over HTTP", () => {
  let home: string;
  let origin: string;
  let server: ReturnType<typeof import("./index.js").startServer>;
  let stopAuth: (() => Promise<void>) | undefined;
  let superadmin: Account;
  let admin: Account;
  let member: Account;
  let other: Account;

  const get = (url: string, account: Account) => fetch(origin + url, { headers: { Cookie: account.cookie } });
  const write = (method: string, url: string, account: Account, body: unknown) => fetch(origin + url, {
    method, headers: { Cookie: account.cookie, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const putMode = (account: Account, mode: string) => write("PUT", modePath, account, { mode });
  const create = (body: Record<string, unknown>, account = member) => write("POST", "/api/agent-management/agents", account, {
    name: "Folder Guide", avatar: 2, model, requestId: randomUUID(), ...body,
  });

  async function withDiscovery(agents: string | string[] | undefined, run: (configFile: string) => Promise<void>) {
    const { getConfigPath, reloadConfig } = await import("../config/index.js");
    const file = getConfigPath();
    const before = await fs.readFile(file, "utf8");
    try {
      await fs.writeFile(file, JSON.stringify({ ...JSON.parse(before), agents }));
      reloadConfig();
      await run(file);
    } finally {
      await fs.writeFile(file, before);
      reloadConfig();
    }
  }

  async function signUp(name: string): Promise<Account> {
    const response = await fetch(origin + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, email: `${name}@example.test`, password: "agent-management-fixture-password" }),
    });
    expect(response.status).toBe(200);
    const { user } = await response.json() as { user: { id: string } };
    const cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    expect(cookie).not.toBe("");
    return { id: user.id, cookie };
  }

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "mage-management-"));
    vi.stubEnv("MAGE_HOME", home);
    vi.stubEnv("MAGE_DESKTOP", undefined);
    await writeTestV3Config(home, {
      agents: [{ id: "shared" }, { id: "status" }],
      extensions: { multiUser: { enabled: true, autoApprove: true, emailAndPassword: { enabled: true }, sessionSecret: "agent-management-fixture-session-secret" } },
      extraConfig: { agents: "agents/*" },
    });
    const settingsFile = path.join(home, "agents", "shared", "agent.yaml");
    await fs.appendFile(settingsFile, '  base_url: https://operator.example.test/v1 # operator URL\n  auth_token: $env:SAMPLE_AGENT_TOKEN\nrole: Harbor Dispatcher\n');
    vi.stubEnv("SAMPLE_AGENT_TOKEN", "synthetic-operator-token");
    vi.resetModules();
    const { loadConfig } = await import("../config/index.js");
    const { createExtensionContext } = await import("../extensions/context.js");
    const { getExtensionRuntime } = await import("../extensions/registry.js");
    const { multiUserExtension } = await import("@mage/extension-multi-user");
    const runtime = getExtensionRuntime();
    runtime.load([multiUserExtension]);
    await multiUserExtension.start(createExtensionContext(loadConfig()));
    stopAuth = () => multiUserExtension.stop();
    const { api } = await import("./api.core.js");
    multiUserExtension.registerRoutes(api);
    const { startServer } = await import("./index.js");
    server = startServer(0, "127.0.0.1", runtime);
    if (!server.listening) await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    superadmin = await signUp("iman");
    admin = await signUp("javon");
    member = await signUp("mira");
    other = await signUp("noel");
    expect((await write("PATCH", `/api/admin/users/${admin.id}`, superadmin, { role: "admin" })).status).toBe(200);
  }, 30_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopAuth?.();
    vi.unstubAllEnvs();
    if (home) await fs.rm(home, { recursive: true, force: true, maxRetries: 3 });
  });

  it("lets a superadmin change the mode live and audits the change", async () => {
    expect(await (await get(modePath, superadmin)).json()).toEqual({ mode: "off", source: "default", locked: false });
    for (const account of [admin, member]) {
      expect((await get(modePath, account)).status).toBe(403);
      expect((await putMode(account, "anyone")).status).toBe(403);
    }
    expect((await putMode(superadmin, "everyone")).status).toBe(400);
    expect(await (await putMode(superadmin, "anyone")).json()).toEqual({ mode: "anyone", value: "anyone", source: "ui", locked: false });
    const permissions = await get("/api/agent-management/permissions", other);
    expect(await permissions.json()).toEqual({ canCreate: true, ribbonAvatars: true });
    const audit = await get("/api/audit/settings?action=agent_management.update", superadmin);
    expect(await audit.json()).toMatchObject({ entries: [{ actorUserId: superadmin.id, changes: [{ field: "mode", before: "off", after: "anyone" }] }] });
  });

  it("publishes a private agent before reload and scopes retries to its creator", async () => {
    expect((await putMode(superadmin, "anyone")).status).toBe(200);
    const create = (account: Account) => write("POST", "/api/agent-management/agents", account, {
      name: "Trip Planner", purpose: "Plan routes.", avatar: 2, model,
      requestId: "6fca3412-6437-4931-805f-623ada959e73",
    });
    const { getMultiUserRuntime } = await import("@mage/extension-multi-user");
    const rename = fs.rename;
    let publications = 0;
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (typeof to === "string" && path.dirname(to) === path.join(home, "agents")) {
        const row = getMultiUserRuntime()?.forks.getForkByAgentId(path.basename(to));
        expect(row).toMatchObject({ public: false, assignment: { teamIds: [] } });
        const owner = JSON.parse(await fs.readFile(path.join(String(from), ".created-by.json"), "utf8"));
        expect(row?.createdBy).toBe(owner.userId);
        publications++;
      }
      return rename(from, to);
    });
    try {
      const result = await create(member);
      expect(result.status).toBe(201);
      expect(await result.json()).toEqual({ id: "trip-planner", instructions: "template" });
      expect((await get("/api/agents/trip-planner/history", member)).status).toBe(200);
      expect((await get("/api/agents/trip-planner/history", other)).status).toBe(403);
      const list = await get("/api/agents", other);
      expect(await list.json()).not.toContainEqual(expect.objectContaining({ id: "trip-planner" }));
      const retry = await create(member);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({ id: "trip-planner" });
      const second = await create(other);
      expect(second.status).toBe(201);
      expect(await second.json()).toMatchObject({ id: "trip-planner-2" });
      const staff = await create(admin);
      expect(staff.status).toBe(201);
      expect((await get("/api/agents/trip-planner-3/history", member)).status).toBe(403);
      expect(publications).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  it("lets an eligible owner edit and share an agent, then keeps chat access when management changes", async () => {
    await putMode(superadmin, "anyone");
    const created = await write("POST", "/api/agent-management/agents", member, {
      name: "Garden Guide", avatar: 4, model, requestId: "411ae8d5-b415-4996-a398-c54c8b4bbcc1",
    });
    expect(created.status).toBe(201);
    const url = "/api/agents/garden-guide/settings";
    const patch = (account: Account, body: unknown) => write("PATCH", url, account, body);
    const before = await get(url, member);
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({
      name: "Garden Guide", canEditAgent: true, canSetPublic: true, public: false, model, instructions: "You are Garden Guide.\nAsk for details when you need them.\n",
    });
    expect((await patch(member, { public: true, name: "Greenhouse Guide", instructions: "Help plan plantings.", reasoning: "medium" })).status).toBe(200);
    const view = await get(url, other);
    expect(view.status).toBe(200);
    const readOnly = await view.json();
    expect(readOnly).toMatchObject({ name: "Greenhouse Guide", canEditAgent: false, public: true, canSetPublic: false });
    expect(readOnly).not.toHaveProperty("model");
    expect(readOnly).not.toHaveProperty("instructions");
    expect((await patch(other, { public: false })).status).toBe(403);
    expect((await patch(member, { public: false })).status).toBe(200);
    expect((await get(url, other)).status).toBe(403);
    const audit = await get("/api/audit/settings?action=admin.fork_visibility&agentId=garden-guide", superadmin);
    expect(await audit.json()).toMatchObject({ entries: expect.arrayContaining([
      expect.objectContaining({ actorUserId: member.id, changes: [{ field: "public", before: false, after: true }] }),
      expect.objectContaining({ actorUserId: member.id, changes: [{ field: "public", before: true, after: false }] }),
    ]) });
    await putMode(superadmin, "admin");
    expect((await patch(member, { public: true })).status).toBe(403);
    expect((await get("/api/agents/garden-guide/history", member)).status).toBe(200);
    expect(await (await get(url, member)).json()).toMatchObject({ canEditAgent: false, public: false, canSetPublic: false });
    expect((await patch(superadmin, { public: true })).status).toBe(200);
    await putMode(superadmin, "off");
    expect((await patch(superadmin, { public: false })).status).toBe(403);
    expect(await (await get(url, superadmin)).json()).toMatchObject({ canEditAgent: false, public: true, canSetPublic: false });
  });

  it("removes other users' references and reserves the trashed ID for every creation path", async () => {
    const id = "harbor-watch";
    await writeTestAgent(home, { id });
    const { reloadConfig } = await import("../config/index.js");
    reloadConfig();
    const agent = "/api/agents/" + id;
    const order = "/api/me/sidebar-order";
    const main = "/api/me/main-agent";
    const layout = {
      agentIds: [id, "shared"], pinned: [id], groups: [{ id: "watch", name: "Watch", agentIds: [id, "shared"] }],
    };
    await putMode(superadmin, "anyone");
    expect((await write("DELETE", agent, admin, {})).status).toBe(403);
    await putMode(superadmin, "admin");
    for (const account of [member, other]) {
      expect((await write("PUT", order, account, layout)).status).toBe(200);
      expect((await write("PUT", main, account, { mainAgentId: id })).status).toBe(200);
    }
    expect((await write("DELETE", agent, admin, {})).status).toBe(200);
    for (const account of [member, other]) {
      expect(await (await get(order, account)).json()).toMatchObject({
        agentIds: ["shared"], pinned: [], groups: [{ id: "watch", name: "Watch", agentIds: ["shared"] }],
      });
      expect(await (await get(main, account)).json()).toMatchObject({ mainAgentId: null });
    }
    await putMode(superadmin, "anyone");
    const custom = await create({ folder: path.join(home, id) });
    expect(custom.status).toBe(409);
    expect(await custom.json()).toMatchObject({ error: "agent_id_used" });
    const normal = await create({ name: "Harbor Watch" });
    expect(normal.status).toBe(201);
    expect(await normal.json()).toMatchObject({ id: "harbor-watch-2" });
  }, 15_000);

  it("leaves a reservation behind only after publication and never reuses a stale or reserved ID", async () => {
    await putMode(superadmin, "anyone");
    const { getMultiUserRuntime } = await import("@mage/extension-multi-user");
    const forks = getMultiUserRuntime()!.forks;
    const release = forks.reservePrivate("stone-guide", other.id);
    const create = (name: string, requestId: string) => write("POST", "/api/agent-management/agents", member, { name, requestId, avatar: 1, model });
    const requestId = "c1554cfc-e6b7-4bdb-9050-66b3cd6fc6fc";
    const rename = fs.rename;
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to) === path.join(home, "agents", "stone-guide-2")) throw new Error("Fixture publication failure");
      return rename(from, to);
    });
    try {
      const failure = await create("Stone Guide", requestId);
      expect(failure.status).toBe(500);
      expect(await failure.json()).toMatchObject({ error: "write_failed" });
      expect(forks.getForkByAgentId("stone-guide-2")).toBeNull();
      expect(forks.getForkByAgentId("stone-guide")?.createdBy).toBe(other.id);
    } finally {
      spy.mockRestore();
    }
    const reload = await import("../extensions/reload.js");
    const reloadFailure = vi.spyOn(reload, "reloadAfterExtensionWrite").mockRejectedValueOnce(new Error("Fixture reload failure"));
    try {
      const failure = await create("Stone Guide", requestId);
      expect(failure.status).toBe(500);
      expect(await failure.json()).toMatchObject({ error: "reload_failed" });
      expect(forks.getForkByAgentId("stone-guide-2")).toMatchObject({ public: false, createdBy: member.id });
      expect((await get("/api/agents/stone-guide-2/history", other)).status).toBe(403);
      const retry = await create("Stone Guide", requestId);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({ id: "stone-guide-2" });
      expect((await get("/api/agents/stone-guide-2/history", member)).status).toBe(200);
    } finally {
      reloadFailure.mockRestore();
      release();
    }
    const reserved = await create("Sessions", "d4b7660d-c53c-4108-9f9e-142c00ffd6aa");
    expect(reserved.status).toBe(201);
    expect(await reserved.json()).toMatchObject({ id: "sessions-2" });
  });

  // ALG-815 Testing Decisions, approved in Thinh's Groom GO, cover managed-create HTTP.
  it("creates at a custom folder and lists the agent when default discovery refuses creation", async () => {
    await putMode(superadmin, "anyone");
    const folder = path.join(home, "orchard-guide");
    await withDiscovery("agents/shared", async (file) => {
      const before = JSON.parse(await fs.readFile(file, "utf8"));
      const defaultResult = await create({});
      expect(defaultResult.status).toBe(409);
      expect(await defaultResult.json()).toMatchObject({ error: "discovery_refused" });

      const draft = { folder: folder + "/", requestId: randomUUID() };
      const result = await create(draft);
      expect(result.status).toBe(201);
      expect(await result.json()).toEqual({ id: "orchard-guide", instructions: "template" });
      expect(await (await get("/api/agents", member)).json()).toContainEqual(expect.objectContaining({ id: "orchard-guide" }));
      expect(parse(await fs.readFile(path.join(folder, "agent.yaml"), "utf8"))).toMatchObject({ id: "orchard-guide", name: "Folder Guide" });
      const retry = await create(draft);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ id: "orchard-guide", instructions: "template" });
      expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ ...before, agents: ["agents/shared", folder] });
    });
  });

  it("rejects invalid or occupied custom folders without editing discovery", async () => {
    await putMode(superadmin, "anyone");
    const { getMultiUserRuntime } = await import("@mage/extension-multi-user");
    const release = getMultiUserRuntime()!.forks.reservePrivate("reserved-guide", other.id);
    const parent = await fs.mkdtemp(path.join(home, "custom-"));
    const occupied = path.join(parent, "occupied");
    const fileTarget = path.join(parent, "ordinary-file");
    const linkTarget = path.join(parent, "linked-folder");
    const linkedParent = path.join(parent, "linked-parent");
    await fs.mkdir(occupied);
    await fs.writeFile(path.join(occupied, "keep.txt"), "keep me");
    await fs.writeFile(fileTarget, "keep me too");
    await fs.symlink(occupied, linkTarget, "dir");
    await fs.symlink(path.join(home, "agents", "shared"), linkedParent, "dir");
    try {
      await withDiscovery(["agents/shared", path.join(parent, "Alias")], async (file) => {
        const before = await fs.readFile(file, "utf8");
        for (const [folder, status, error] of [
          ["relative/guide", 400, "invalid_folder"],
          [path.join(parent, "*", "guide"), 400, "invalid_folder"],
          [path.join(parent, "Bad_ID"), 400, "invalid_folder"],
          [path.join(parent, "sessions"), 400, "invalid_folder"],
          [path.join(parent, "missing", "guide"), 400, "folder_parent_missing"],
          [path.join(fileTarget, "guide"), 400, "folder_parent_missing"],
          [occupied, 409, "folder_not_empty"],
          [fileTarget, 409, "folder_not_empty"],
          [linkTarget, 409, "folder_not_empty"],
          [path.join(linkedParent, "nested-guide"), 409, "folder_inside_agent"],
          [path.join(parent, "shared"), 409, "agent_id_used"],
          [path.join(parent, "reserved-guide"), 409, "agent_id_used"],
          [path.join(parent, "alias"), 409, "agent_id_used"],
        ] as const) {
          const result = await create({ folder });
          expect.soft(result.status, folder).toBe(status);
          expect.soft(await result.json(), folder).toMatchObject({ error, message: expect.any(String) });
          expect.soft(await fs.readFile(file, "utf8"), folder).toBe(before);
        }
        expect(await fs.readdir(occupied)).toEqual(["keep.txt"]);
        await expect(fs.stat(path.join(parent, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
        expect((await create({ folder: path.join(parent, "guide"), unknown: true })).status).toBe(400);
      });
    } finally {
      release();
    }
  });

  it("restores the original discovery rules when a custom folder cannot be published", async () => {
    await putMode(superadmin, "anyone");
    const folder = path.join(home, "failed-guide");
    const rename = fs.rename;
    const publication = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === "failed-guide") throw new Error("Fixture publication failure");
      return rename(from, to);
    });
    try {
      for (const agents of [undefined, "agents/shared", ["agents/shared", "agents/status"]]) {
        await withDiscovery(agents, async (file) => {
          const before = JSON.parse(await fs.readFile(file, "utf8"));
          const result = await create({ folder });
          expect(result.status).toBe(500);
          expect(await result.json()).toMatchObject({ error: "write_failed" });
          expect.soft(JSON.parse(await fs.readFile(file, "utf8"))).toEqual(before);
          await expect(fs.stat(folder)).rejects.toMatchObject({ code: "ENOENT" });
        });
      }
    } finally {
      publication.mockRestore();
    }
    await withDiscovery(["agents/shared", "run/*"], async (file) => {
      const before = JSON.parse(await fs.readFile(file, "utf8"));
      const result = await create({ folder });
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ error: "discovery_refused" });
      expect.soft(JSON.parse(await fs.readFile(file, "utf8"))).toEqual(before);
      await expect(fs.stat(folder)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("expands ~/ and updates a private legacy config through its symlink", async () => {
    await putMode(superadmin, "anyone");
    const osHome = await fs.mkdtemp(path.join(home, "os-home-"));
    const previousHome = process.env.HOME;
    const standardConfig = path.join(home, "mage.json");
    const legacyConfig = path.join(home, "yoplai.json");
    const configSource = path.join(await fs.mkdtemp(path.join(home, "config-source-")), "settings.json");
    const initial = await fs.readFile(standardConfig, "utf8");
    await fs.rename(standardConfig, configSource);
    await fs.symlink(path.relative(home, configSource), legacyConfig);
    vi.stubEnv("HOME", osHome);
    try {
      await withDiscovery(undefined, async (file) => {
        expect(file).toBe(legacyConfig);
        await fs.chmod(file, 0o600);
        const before = JSON.parse(await fs.readFile(file, "utf8"));
        const writeFile = fs.writeFile;
        const staging = vi.spyOn(fs, "writeFile").mockImplementation(async (target, data, options) => {
          if (path.basename(String(target)) === "agent.yaml") throw new Error("Fixture staging failure");
          return writeFile(target, data, options);
        });
        try {
          const failed = await create({ folder: "~/grove-guide/" });
          expect(failed.status).toBe(500);
          expect(await failed.json()).toMatchObject({ error: "write_failed" });
          expect((await fs.lstat(legacyConfig)).isSymbolicLink()).toBe(true);
          expect(JSON.parse(await fs.readFile(configSource, "utf8"))).toEqual(before);
        } finally {
          staging.mockRestore();
        }
        const result = await create({ folder: "~/grove-guide/" });
        expect(result.status).toBe(201);
        expect(await result.json()).toMatchObject({ id: "grove-guide" });
        expect((await fs.lstat(legacyConfig)).isSymbolicLink()).toBe(true);
        expect(JSON.parse(await fs.readFile(configSource, "utf8"))).toEqual({
          ...before, agents: ["$MAGE_HOME/agents/*", "~/grove-guide"],
        });
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
        await expect(fs.stat(standardConfig)).rejects.toMatchObject({ code: "ENOENT" });
        expect(parse(await fs.readFile(path.join(osHome, "grove-guide", "agent.yaml"), "utf8"))).toMatchObject({ id: "grove-guide" });
      });
    } finally {
      vi.stubEnv("HOME", previousHome);
      await fs.unlink(legacyConfig);
      await fs.writeFile(standardConfig, initial);
    }
  });

  it("publishes into a covered empty directory without changing discovery", async () => {
    await putMode(superadmin, "anyone");
    const parent = await fs.mkdtemp(path.join(home, "covered-"));
    for (const [agents, folder] of [
      [undefined, path.join(home, "agents", "default-guide")],
      [["agents/shared", path.join(parent, "*")], path.join(parent, "covered-guide")],
    ] as const) {
      await withDiscovery(agents && [...agents], async (file) => {
        const before = await fs.readFile(file, "utf8");
        await fs.mkdir(folder);
        const result = await create({ folder });
        expect(result.status).toBe(201);
        expect(await result.json()).toMatchObject({ id: path.basename(folder) });
        expect(await fs.readFile(file, "utf8")).toBe(before);
      });
    }
  });

  it("keeps the discovery rule after a reload failure and recovers the same custom agent", async () => {
    await putMode(superadmin, "anyone");
    const folder = path.join(home, "recovery-guide");
    const draft = { folder, requestId: randomUUID() };
    const reload = await import("../extensions/reload.js");
    const failure = vi.spyOn(reload, "reloadAfterExtensionWrite").mockRejectedValueOnce(new Error("Fixture reload failure"));
    try {
      await withDiscovery(["agents/shared"], async (file) => {
        const failed = await create(draft);
        expect(failed.status).toBe(500);
        expect(await failed.json()).toMatchObject({ error: "reload_failed" });
        expect(JSON.parse(await fs.readFile(file, "utf8")).agents).toEqual(["agents/shared", folder]);
        expect((await create(draft, other)).status).toBe(409);
        const retry = await create(draft);
        expect(retry.status).toBe(200);
        expect(await retry.json()).toEqual({ id: "recovery-guide", instructions: "template" });
        expect(await (await get("/api/agents", member)).json()).toContainEqual(expect.objectContaining({ id: "recovery-guide" }));
        expect(JSON.parse(await fs.readFile(file, "utf8")).agents).toEqual(["agents/shared", folder]);
      });
    } finally {
      failure.mockRestore();
    }
  });

  it("enforces access at the new handlers even for an aggregate agent ID", async () => {
    await putMode(superadmin, "anyone");
    expect((await write("PATCH", "/api/admin/forks/status/visibility", superadmin, { public: false })).status).toBe(200);
    for (const [method, suffix, body] of [
      ["PATCH", "", { name: "No access" }], ["PUT", "/user-skills", { ids: [] }],
      ["PUT", "/agent-skills", { disabled: [] }], ["PUT", "/avatar", { avatar: 2 }], ["DELETE", "/avatar", { avatar: 2 }],
    ] as const) {
      expect((await write(method, `/api/agents/status/settings${suffix}`, member, body)).status).toBe(403);
    }
    expect((await get("/api/agents/status/settings", member)).status).toBe(403);
  });

  it("preserves operator model settings while publishing settings and versioning validated images", async () => {
    await putMode(superadmin, "admin");
    const endpoint = "/api/agents/shared/settings";
    const url = "/api/agents/shared";
    const patch = (body: unknown) => write("PATCH", endpoint, superadmin, body);
    expect((await write("PATCH", endpoint, member, { name: "Denied" })).status).toBe(403);
    expect((await write("POST", "/api/agent-management/agents", member, {})).status).toBe(403);
    expect((await patch({ description: "$env:SAMPLE_AGENT_TOKEN" })).status).toBe(400);
    expect((await patch({ model: { provider: "unknown", model: "unknown" } })).status).toBe(400);
    expect((await patch({ model, avatar: 3 })).status).toBe(200);
    expect(await (await get(endpoint, superadmin)).json()).toMatchObject({ canEditAgent: true, model, hasCustomAvatar: false, defaultFace: 3 });
    const settings = await (await get(endpoint, superadmin)).text();
    expect(settings).not.toContain("operator.example.test");
    expect(settings).not.toContain("synthetic-operator-token");
    const yaml = await fs.readFile(path.join(home, "agents", "shared", "agent.yaml"), "utf8");
    expect(yaml).toContain("base_url: https://operator.example.test/v1 # operator URL");
    expect(yaml).toContain("auth_token: $env:SAMPLE_AGENT_TOKEN");
    const getAvatar = async () => (await (await get(url, superadmin)).json()).avatar as string | undefined;
    expect(await getAvatar()).toBeUndefined();
    const before = `${url}/avatar`;
    const upload = (image: Blob, filename: string) => {
      const data = new FormData();
      data.set("fields", JSON.stringify({ avatar: 3 }));
      data.set("image", image, filename);
      return fetch(origin + endpoint, { method: "PATCH", headers: { Cookie: superadmin.cookie }, body: data });
    };
    for (const invalid of [new Blob(["<svg/>"], { type: "image/svg+xml" }), new Blob(["not a PNG"], { type: "image/png" })]) {
      expect((await upload(invalid, "fake.png")).status).toBe(400);
    }
    expect((await upload(new Blob([new Uint8Array(2 * 1024 * 1024 + 1)]), "big.png")).status).toBe(413);
    expect(await getAvatar()).toBeUndefined();
    const bytes = await fs.readFile(new URL("../../../web/public/avatars/default-7.webp", import.meta.url));
    const avatarDirectory = path.join(home, "agents", "shared");
    const original = (await fs.readdir(avatarDirectory)).find((name) => name.startsWith("avatar-"));
    expect(original).toBeDefined();
    const reload = await import("../extensions/reload.js");
    const reloadFailure = vi.spyOn(reload, "reloadAfterExtensionWrite").mockRejectedValueOnce(new Error("Fixture reload failure"));
    try {
      expect((await upload(new Blob([new Uint8Array(bytes)]), "garden.webp")).status).toBe(500);
      expect((await get(before, superadmin)).status).toBe(200);
    } finally {
      reloadFailure.mockRestore();
    }
    expect((await upload(new Blob([new Uint8Array(bytes)], { type: "image/png" }), "wrong.png")).status).toBe(200);
    expect((await fs.readdir(avatarDirectory)).filter((name) => name.startsWith("avatar-"))).toHaveLength(1);
    const after = await getAvatar();
    expect(after).not.toBe(before);
    expect(after).toMatch(/\/avatar\?v=/);
    const image = await get(after!, superadmin);
    expect(image.headers.get("content-type")).toBe("image/webp");
    expect(image.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes);
    expect(await (await get(endpoint, superadmin)).json()).toMatchObject({ hasCustomAvatar: true, defaultFace: 3 });
    expect((await write("DELETE", endpoint + "/avatar", superadmin, { avatar: 3 })).status).toBe(200);
    expect(await getAvatar()).toBeUndefined();
    expect(await (await get(endpoint, superadmin)).json()).toMatchObject({ hasCustomAvatar: false, defaultFace: 3 });
  });

  it("serves and keeps images that replace managed stock files", async () => {
    const result = await create({ name: "Avatar Replacement", avatar: 3 }, superadmin);
    expect(result.status).toBe(201);
    const { id } = await result.json() as { id: string };
    const agent = `/api/agents/${id}`;
    const settings = `${agent}/settings`;
    const directory = path.join(home, "agents", id);
    const currentFile = async () => path.join(directory, parse(await fs.readFile(path.join(directory, "agent.yaml"), "utf8")).avatar);
    const patch = (avatar: number | null) => write("PATCH", settings, superadmin, { avatar });
    const replacement = await fs.readFile(new URL("../../../web/public/avatars/default-7.webp", import.meta.url));

    const original = await currentFile();
    await fs.writeFile(original, replacement);
    expect(await (await get(settings, superadmin)).json()).toMatchObject({ hasCustomAvatar: true });
    const url = (await (await get(agent, superadmin)).json()).avatar as string;
    expect(url).toMatch(/\/avatar\?v=/);
    expect(Buffer.from(await (await get(url, superadmin)).arrayBuffer())).toEqual(replacement);
    expect((await patch(4)).status).toBe(200);
    expect(await fs.readFile(original)).toEqual(replacement);

    const queued = await currentFile();
    const reload = await import("../extensions/reload.js");
    const fail = vi.spyOn(reload, "reloadAfterExtensionWrite").mockRejectedValueOnce(new Error("Fixture reload failure"));
    try {
      expect((await patch(5)).status).toBe(500);
    } finally {
      fail.mockRestore();
    }
    const failed = await currentFile();
    await fs.writeFile(queued, replacement);
    expect((await patch(null)).status).toBe(200);
    expect(await fs.readFile(queued)).toEqual(replacement);
    await expect(fs.stat(failed)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("saves ribbon choices in the workspace and resets to the agent default", async () => {
    expect((await putMode(superadmin, "anyone")).status).toBe(200);
    const avatar = { shape: "round", mood: "curious", color: "mint" };
    expect((await create({ name: "Invalid Ribbon", avatar: { ...avatar, color: "unknown" } })).status).toBe(400);
    const result = await create({ name: "Ribbon Guide", avatar });
    expect(result.status).toBe(201);
    const { id } = await result.json() as { id: string };
    const agent = `/api/agents/${id}`;
    const settings = `${agent}/settings`;
    const yaml = path.join(home, "agents", id, "agent.yaml");
    expect(parse(await fs.readFile(yaml, "utf8"))).toHaveProperty("avatar", "ribbon:v1:round:curious:mint");
    expect(await (await get(agent, member)).json()).toHaveProperty("avatar", "ribbon:v1:round:curious:mint");
    expect(await (await get(settings, member)).json()).toMatchObject({ ribbonAvatars: true, ribbonAvatar: avatar, hasCustomAvatar: false });
    expect((await write("PATCH", settings, member, { avatar: { shape: "wave", mood: "focused", color: "ink" } })).status).toBe(200);
    expect(await (await get(agent, member)).json()).toHaveProperty("avatar", "ribbon:v1:wave:focused:ink");
    expect((await write("PATCH", settings, member, { avatar: null })).status).toBe(200);
    expect(parse(await fs.readFile(yaml, "utf8"))).not.toHaveProperty("avatar");
    expect(await (await get(agent, member)).json()).not.toHaveProperty("avatar");
  });

  // ALG-776 Testing Decisions, approved in Thinh's Groom GO, cover this HTTP seam.
  it("sets and clears an editor's fallback model while preserving YAML comments", async () => {
    expect((await putMode(superadmin, "admin")).status).toBe(200);
    const endpoint = "/api/agents/shared/settings";
    const file = path.join(home, "agents", "shared", "agent.yaml");
    expect(await (await get(endpoint, superadmin)).json()).toMatchObject({ fallbackModel: null });
    expect((await write("PATCH", endpoint, superadmin, { fallbackModel })).status).toBe(200);
    expect(await (await get(endpoint, superadmin)).json()).toMatchObject({ fallbackModel });
    const viewer = await get(endpoint, member);
    expect(viewer.status).toBe(200);
    const readOnly = await viewer.json();
    expect(readOnly).toMatchObject({ canEditAgent: false });
    expect(readOnly).not.toHaveProperty("fallbackModel");
    expect((await write("PATCH", endpoint, member, { fallbackModel: null })).status).toBe(403);
    const yaml = await fs.readFile(file, "utf8");
    expect(parse(yaml)).toMatchObject({ fallback_model: fallbackModel });
    expect(yaml).toContain("# operator URL");
    expect((await write("PATCH", endpoint, superadmin, { fallbackModel: null })).status).toBe(200);
    expect(await (await get(endpoint, superadmin)).json()).toMatchObject({ fallbackModel: null });
    expect(parse(await fs.readFile(file, "utf8"))).not.toHaveProperty("fallback_model");
  });

  it("rejects a fallback model without credentials", async () => {
    expect((await putMode(superadmin, "admin")).status).toBe(200);
    const endpoint = "/api/agents/shared/settings";
    const response = await write("PATCH", endpoint, superadmin, {
      fallbackModel: { provider: "fictional-provider", model: "unavailable-backup" },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "unavailable_model" });
    expect(await (await get(endpoint, superadmin)).json()).toMatchObject({ fallbackModel: null });
  });

  it("rejects matching main and fallback models when either model changes", async () => {
    expect((await putMode(superadmin, "admin")).status).toBe(200);
    const endpoint = "/api/agents/shared/settings";
    const patch = (body: unknown) => write("PATCH", endpoint, superadmin, body);
    expect((await patch({ model, fallbackModel })).status).toBe(200);
    expect((await patch({ fallbackModel: model })).status).toBe(400);
    expect((await patch({ model: fallbackModel })).status).toBe(400);
    expect(await (await get(endpoint, superadmin)).json()).toMatchObject({ model, fallbackModel });
    expect((await patch({ model: fallbackModel, fallbackModel: null })).status).toBe(200);
    expect(await (await get(endpoint, superadmin)).json()).toMatchObject({ model: fallbackModel, fallbackModel: null });
  });

  it("creates, updates and clears an agent model source through HTTP", async () => {
    await putMode(superadmin, "admin");
    const create = (source: string) => write("POST", "/api/agent-management/agents", superadmin, {
      name: "Source Example", avatar: 2, model: { ...model, source }, requestId: "8d6acc10-4487-43ad-9d18-57686f4102a8",
    });
    expect((await create("pi")).status).toBe(400);
    expect((await create("owned")).status).toBe(201);
    const settings = "/api/agents/source-example/settings";
    const readModel = async () => (await (await get(settings, superadmin)).json()).model;
    const savedModel = async () => parse(await fs.readFile(path.join(home, "agents", "source-example", "agent.yaml"), "utf8")).model;
    expect(await readModel()).toEqual({ ...model, source: "owned" });
    expect(await savedModel()).toEqual({ ...model, source: "owned" });
    const update = (choice: object) => write("PATCH", settings, superadmin, { model: choice });
    expect((await update({ ...model, source: "pi" })).status).toBe(400);
    expect((await update({ ...model, source: "environment" })).status).toBe(200);
    expect(await readModel()).toEqual({ ...model, source: "environment" });
    expect(await savedModel()).toEqual({ ...model, source: "environment" });
    expect((await update(model)).status).toBe(200);
    expect(await readModel()).toEqual(model);
    expect(await savedModel()).toEqual(model);
  });

  async function withLocalRuntime(run: () => Promise<void>, overrides?: Partial<AgentRuntime>) {
    const { getExtensionRuntime } = await import("../extensions/registry.js");
    const registry = getExtensionRuntime();
    const previous = registry.getLoadedExtensions();
    registry.publish([...previous, {
      id: "local-fixture", displayName: "Local Fixture", description: "", dependencies: [],
      configSchema: z.object({}), routePrefixes: [],
      validateConfig: () => ({ valid: true, errors: [] }),
      registerRoutes() {}, async start() {}, async stop() {}, capabilities: () => [],
      getRuntimes: () => [{
        id: "opencode", displayName: "Fixture CLI",
        capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: false, fullHistory: false },
        resolveDisplayModel: (agent) => agent.model,
        run: async () => ({ text: "Fixture reply" }),
        listModels: async () => [{ id: "marigold", label: "Marigold CLI" }],
        ...overrides,
      }],
    }]);
    try { await run(); }
    finally { registry.publish(previous); }
  }

  it("checks a saved CLI model against the CLI, not the picker cache, after an account switch", async () => {
    await putMode(superadmin, "admin");
    expect((await create({ name: "Account Switch", model: legacyChoice }, superadmin)).status).toBe(201);
    const patch = (body: unknown) => write("PATCH", "/api/agents/account-switch/settings", superadmin, body);
    let account = ["marigold"];
    const listModels = vi.fn(async () => account.map((id) => ({ id })));
    await withLocalRuntime(async () => {
      const picker = async () => (await (await get("/api/agent-management/models", superadmin)).json()).models
        .filter((row: { runtime?: string }) => row.runtime).map((row: { model: string }) => row.model);
      expect(await picker()).toEqual(["marigold"]);
      account = ["zinnia"];
      // The picker keeps its cached list, but a save reads the CLI again.
      expect(await picker()).toEqual(["marigold"]);
      expect((await patch({ model: localChoice })).status).toBe(400);
      expect((await patch({ model: { ...localChoice, model: "zinnia" } })).status).toBe(200);
      // Switch back: the cache now holds zinnia, and creating an agent reads the CLI again too.
      account = ["marigold"];
      expect(await picker()).toEqual(["zinnia"]);
      expect((await create({ name: "Account Switch Two", model: localChoice }, superadmin)).status).toBe(201);
    }, { listModels });
  });

  it("switches between a login and a same-id runtime through settings", async () => {
    await putMode(superadmin, "admin");
    expect((await create({ name: "Local Switch", model: legacyChoice }, superadmin)).status).toBe(201);
    const file = path.join(home, "agents", "local-switch", "agent.yaml");
    const endpoint = "/api/agents/local-switch/settings";
    const persist = async () => parse(await fs.readFile(file, "utf8"));
    const patch = (body: unknown) => write("PATCH", endpoint, superadmin, body);
    await withLocalRuntime(async () => {
      expect((await patch({ model: localChoice, reasoning: "low" })).status).toBe(200);
      const saved = await persist();
      expect(saved.sdk).toBe("opencode");
      expect(saved.model).toEqual({ provider: "opencode", model: "marigold" });
      expect((await (await get(endpoint, superadmin)).json()).model).toEqual({
        provider: "opencode", model: "marigold", runtime: "opencode",
      });
      expect((await patch({ model: legacyChoice })).status).toBe(200);
      const restored = await persist();
      expect(restored).not.toHaveProperty("sdk");
      expect(restored.model).toEqual(legacyChoice);
    }, {
      validateAgentConfig: (agent) => agent.reasoning === "low"
        ? { valid: true, errors: [] }
        : { valid: false, errors: ["Select low reasoning for the fixture CLI."] },
    });
  });

  it("keeps Pi-only settings in agent.yaml but inactive on a CLI model, and refuses sandbox", async () => {
    await putMode(superadmin, "admin");
    const id = "pi-only";
    expect((await create({ name: id, model: legacyChoice }, superadmin)).status).toBe(201);
    const file = path.join(home, "agents", id, "agent.yaml");
    const piOnly = { codemode: true, toolDeferral: { enabled: true }, modelRouting: { enabled: true } };
    await fs.writeFile(file, (await fs.readFile(file, "utf8")) + stringify(piOnly));
    (await import("../config/index.js")).reloadConfig();
    const patch = (body: unknown) => write("PATCH", `/api/agents/${id}/settings`, superadmin, body);
    const settings = async () => (await (await get(`/api/agents/${id}/settings`, superadmin)).json()).piOnlySettings;
    expect(await settings()).toEqual(["modelRouting", "codemode", "toolDeferral"]);

    await withLocalRuntime(async () => {
      expect((await patch({ model: localChoice })).status).toBe(200);
      expect(parse(await fs.readFile(file, "utf8"))).toMatchObject({ sdk: "opencode", ...piOnly });
      expect(await settings()).toEqual(["modelRouting", "codemode", "toolDeferral"]);
      expect((await patch({ model: legacyChoice })).status).toBe(200);
      expect(parse(await fs.readFile(file, "utf8"))).toMatchObject(piOnly);
      await fs.writeFile(file, (await fs.readFile(file, "utf8")) + "sandbox:\n  enabled: true\n");
      (await import("../config/index.js")).reloadConfig();
      const refused = await patch({ model: localChoice });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ message: "sandbox is not supported with sdk: opencode" });
    });
  });

  it.each([false, true])("validates the final fallback config when runtime fallback support is %s", async (supported) => {
    await putMode(superadmin, "admin");
    const id = supported ? "fallback-supported" : "fallback-unsupported";
    expect((await create({ name: id, model: legacyChoice }, superadmin)).status).toBe(201);
    const file = path.join(home, "agents", id, "agent.yaml");
    const patch = (body: unknown) => write("PATCH", `/api/agents/${id}/settings`, superadmin, body);
    const read = () => fs.readFile(file, "utf8");
    expect((await patch({ fallbackModel })).status).toBe(200);
    const legacy = await read();

    await withLocalRuntime(async () => {
      const switchModel = await patch({ model: localChoice });
      if (supported) {
        expect(switchModel.status).toBe(200);
        expect(parse(await read())).toMatchObject({ sdk: "opencode", fallback_model: fallbackModel });
        expect((await patch({ fallbackModel: null })).status).toBe(200);
        expect((await patch({ fallbackModel })).status).toBe(200);
      } else {
        expect(switchModel.status).toBe(400);
        expect(await switchModel.json()).toMatchObject({ message: "fallback_model is not supported with sdk: opencode" });
        expect(await read()).toBe(legacy);
        expect((await patch({ model: localChoice, fallbackModel: null })).status).toBe(200);
        const runtimeConfig = await read();
        expect(parse(runtimeConfig)).not.toHaveProperty("fallback_model");
        const fallbackOnly = await patch({ fallbackModel });
        expect(fallbackOnly.status).toBe(400);
        expect(await fallbackOnly.json()).toMatchObject({ message: "fallback_model is not supported with sdk: opencode" });
        expect(await read()).toBe(runtimeConfig);
      }
      const before = await read();
      const runtimeFallback = await patch({ fallbackModel: { provider: "opencode", model: "marigold", runtime: "opencode" } });
      expect(runtimeFallback.status).toBe(400);
      expect(await runtimeFallback.json()).toMatchObject({ error: "unavailable_model" });
      expect(await read()).toBe(before);
    }, { features: { fallbackModel: supported } });
  });

  it("creates a runtime agent with template instructions even when a login model has the same id", async () => {
    await putMode(superadmin, "admin");
    await withLocalRuntime(async () => {
      draftAuth.mockClear();
      const response = await create({ name: "Meadow Guide", purpose: "Identify local flowers.", model: localChoice }, superadmin);
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ id: "meadow-guide", instructions: "template" });
      const folder = path.join(home, "agents", "meadow-guide");
      const saved = parse(await fs.readFile(path.join(folder, "agent.yaml"), "utf8"));
      expect(saved.sdk).toBe("opencode");
      expect(saved.model).toEqual({ provider: "opencode", model: "marigold" });
      expect(await fs.readFile(path.join(folder, "AGENTS.md"), "utf8")).toBe(
        "You are Meadow Guide.\nYour purpose is: Identify local flowers.\nAsk for details when you need them.\n",
      );
      expect(draftAuth).not.toHaveBeenCalled();
    });
  });

  // Pom approved the agent management HTTP seam on ALG-831.
  it("creates an agent with a role and uses its description to seed instructions", async () => {
    expect((await putMode(superadmin, "admin")).status).toBe(200);
    const description = "Prepare accessible graphics for product announcements and include alt text with each draft.";
    const response = await create({
      name: "Canvas", role: "Graphics designer", purpose: description,
    }, superadmin);
    expect(response.status).toBe(201);
    const settings = await get("/api/agents/canvas/settings", superadmin);
    expect(settings.status).toBe(200);
    expect(await settings.json()).toMatchObject({
      role: "Graphics designer",
      description,
      instructions: "You are Canvas.\nYour purpose is: Prepare accessible graphics for product announcements and include alt text with each draft.\nAsk for details when you need them.\n",
    });
  });

  it("loads and edits a legacy agent's role independently of its description", async () => {
    expect((await putMode(superadmin, "admin")).status).toBe(200);
    const agentPath = "/api/agents/shared";
    const settingsPath = `${agentPath}/settings`;
    expect(await (await get(settingsPath, superadmin)).json()).toMatchObject({ role: "Harbor Dispatcher" });
    expect((await write("PATCH", settingsPath, superadmin, {
      role: "Dock Coordinator", description: "Coordinates dock arrivals.", model, fallbackModel,
    })).status).toBe(200);

    const settings = await get(settingsPath, superadmin);
    const detail = await get(agentPath, superadmin);
    const list = await get("/api/agents", superadmin);
    expect(settings.status).toBe(200);
    expect(detail.status).toBe(200);
    expect(list.status).toBe(200);
    const listedAgent = (await list.json() as Array<{ id: string }>).find((agent) => agent.id === "shared");
    const saved = await settings.json();
    expect(saved).toMatchObject({ fallbackModel });
    for (const payload of [saved, await detail.json(), listedAgent]) {
      expect(payload).toMatchObject({ role: "Dock Coordinator", description: "Coordinates dock arrivals." });
    }
    expect((await write("PATCH", settingsPath, superadmin, { role: "" })).status).toBe(200);
    expect(await (await get(settingsPath, superadmin)).json()).toMatchObject({
      role: "", description: "Coordinates dock arrivals.", fallbackModel,
    });
    expect((await write("PATCH", settingsPath, superadmin, { fallbackModel: null })).status).toBe(200);
  });

  it("loads legacy blank roles and config references as absent subtitles", async () => {
    const agents = [
      { id: "blank-role", extraYaml: "role:" },
      { id: "env-role", extraYaml: "role: $env:SAMPLE_AGENT_TOKEN" },
      { id: "secret-role", extraYaml: "role: $secret:old-role" },
    ];
    try {
      await Promise.all(agents.map(({ id, extraYaml }) => writeTestAgent(home, {
        id, extraYaml: `description: Legacy agent description.\n${extraYaml}`,
      })));
      expect((await putMode(superadmin, "admin")).status).toBe(200);
      const saved = await write("PATCH", "/api/agents/shared/settings", superadmin, { name: "shared" });
      expect(saved.status).toBe(200);
      const response = await get("/api/agents", superadmin);
      expect(response.status).toBe(200);
      const list = await response.json() as Array<{ id: string; description?: string; role?: string }>;
      for (const { id } of agents) {
        const agent = list.find((entry) => entry.id === id);
        expect(agent?.description).toBe("Legacy agent description.");
        expect(agent && Object.hasOwn(agent, "role")).toBe(false);
      }
    } finally {
      await Promise.all(agents.map(({ id }) => fs.rm(path.join(home, "agents", id), { recursive: true, force: true })));
      const { reloadConfig } = await import("../config/index.js");
      reloadConfig();
    }
  });

  it("uses the same default filter for runs and settings, and saves only the linked gateway's personal state with management off", async () => {
    await putMode(superadmin, "off");
    const { SkillStore } = await import("../skills/store.js");
    const { getSkillContext } = await import("../skills/context.js");
    const { resolveRunSkills } = await import("../skills/resolver.js");
    const { store, policy } = await getSkillContext();
    const personal = await store.create(member.id, { files: [{ path: "SKILL.md", content: "---\nname: portrait-notes\ndescription: Help describe portraits\n---\nUse short phrases.\n" }] });
    const defaults = path.join(store.root, "default", "harbor-notes");
    await fs.mkdir(defaults, { recursive: true });
    await fs.writeFile(path.join(defaults, "SKILL.md"), "---\nname: harbor-notes\ndescription: Guide boats\n---\nCheck the harbor.\n");
    await fs.writeFile(path.join(defaults, ".mage.json"), '{"agents":["other-agent"]}');
    const endpoint = "/api/agents/shared/settings";
    const before = await (await get(endpoint, member)).json();
    expect(before).toMatchObject({ canEditAgent: false, skills: { user: [expect.objectContaining({ id: personal.skill.id, enabled: false })] } });
    expect(before.skills.global).not.toContainEqual(expect.objectContaining({ id: "default:harbor-notes" }));
    expect((await write("PUT", endpoint + "/user-skills", other, { ids: [personal.skill.id] })).status).toBe(404);
    expect((await write("PUT", endpoint + "/user-skills", member, { ids: ["builtin:dashboard"] })).status).toBe(400);

    const { getMultiUserRuntime } = await import("@mage/extension-multi-user");
    const { key } = await getMultiUserRuntime()!.auth.api.createApiKey({ body: { userId: member.id, name: "relay-test-key" } });
    if (typeof key !== "string") throw new Error("Fixture key creation failed");
    const { relayConfiguration, isResponse } = await import("../relay/configuration.js");
    const { fetchRemote } = await import("../relay/remote.js");
    const localStore = new SkillStore(path.join(home, "relay-local"));
    const request = new Request("http://localhost:3000/api/relay/gateways/east/api/agents/shared%40east/settings/user-skills", {
      method: "PUT", headers: { Origin: "http://localhost:3000", "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [personal.skill.id] }),
    });
    const answer = await relayConfiguration(request, [{ name: "east", url: origin, token: key }], async (req, gateway, path) =>
      fetchRemote(gateway, path, { method: req.method, headers: req.headers, body: await req.text() }));
    expect(isResponse(answer)).toBe(true);
    expect((answer as Response).status).toBe(200);
    expect((await localStore.getState(member.id)).agents).toBeUndefined();
    expect(await (await get(endpoint, member)).json()).toMatchObject({ skills: { user: [expect.objectContaining({ id: personal.skill.id, enabled: true })] } });
    const current = await resolveRunSkills(store, { agentId: "shared", userId: member.id, multiUser: true, policy });
    expect(current.skills.map((skill) => skill.id)).toContain(personal.skill.id);
    expect(current.skills.map((skill) => skill.id)).not.toContain("default:harbor-notes");
    const otherAgent = await resolveRunSkills(store, { agentId: "other-agent", userId: member.id, multiUser: true, policy });
    expect(otherAgent.skills.map((skill) => skill.id)).toEqual(["default:harbor-notes"]);
  });

  it("locks the admin mode when the root config supplies a value", async () => {
    const configFile = path.join(home, "mage.json");
    const before = await fs.readFile(configFile, "utf8");
    const { reloadConfig } = await import("../config/index.js");
    try {
      await fs.writeFile(configFile, JSON.stringify({ ...JSON.parse(before), agentManagement: false }));
      reloadConfig();
      expect(await (await get(modePath, superadmin)).json()).toEqual({ mode: "off", value: false, source: "config", locked: true });
      expect((await putMode(superadmin, "anyone")).status).toBe(403);
      expect((await write("POST", "/api/agent-management/agents", superadmin, {})).status).toBe(403);
    } finally {
      await fs.writeFile(configFile, before);
      reloadConfig();
    }
  });
});
