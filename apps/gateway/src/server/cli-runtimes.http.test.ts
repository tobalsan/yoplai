import { once } from "node:events";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { writeTestV3Config } from "../test-utils/v3-config.js";

// ALG-928 Testing Decisions (approved at groom by Thinh and Pom): real HTTP on a multi-user gateway,
// a fake flagged runtime that records its runs, and real accounts for each role.
type Account = { id: string; cookie: string };
const adminPath = "/api/admin/cli-runtimes";
const cliAgent = "cli-agent";

describe("CLI runtimes on a multi-user gateway", () => {
  let home: string;
  let origin: string;
  let server: ReturnType<typeof import("./index.js").startServer>;
  let stopAuth: (() => Promise<void>) | undefined;
  let superadmin: Account;
  let admin: Account;
  let member: Account;
  const runs: string[] = [];
  const nativeSeen: (string | undefined)[] = [];
  const queued: string[] = [];
  let holdFirst: Promise<void> | undefined;

  const get = (url: string, account: Account) => fetch(origin + url, { headers: { Cookie: account.cookie } });
  const write = (method: string, url: string, account: Account, body: unknown) => fetch(origin + url, {
    method, headers: { Cookie: account.cookie, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const put = (account: Account, body: unknown) => write("PUT", adminPath, account, body);
  const saved = async () => JSON.parse(await fs.readFile(path.join(home, "cli-runtimes.json"), "utf8"));

  async function signUp(name: string): Promise<Account> {
    const response = await fetch(origin + "/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, email: `${name}@example.test`, password: "cli-runtimes-fixture-password" }),
    });
    expect(response.status).toBe(200);
    const { user } = await response.json() as { user: { id: string } };
    return { id: user.id, cookie: response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ") };
  }

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-cli-runtimes-"));
    vi.stubEnv("YOPLAI_HOME", home);
    vi.stubEnv("YOPLAI_DESKTOP", undefined);
    await writeTestV3Config(home, {
      agents: [{ id: "plain" }, { id: cliAgent, extraYaml: "sdk: cli-fake" }],
      extensions: { multiUser: { enabled: true, autoApprove: true, emailAndPassword: { enabled: true }, sessionSecret: "cli-runtimes-fixture-session-secret" } },
      extraConfig: { agents: "agents/*" },
    });
    vi.resetModules();
    const { loadConfig } = await import("../config/index.js");
    const { createExtensionContext } = await import("../extensions/context.js");
    const { getExtensionRuntime } = await import("../extensions/registry.js");
    const { runtimeFixture } = await import("../test-utils/durable-runtime.js");
    const { multiUserExtension } = await import("@yoplai/extension-multi-user");
    const fake = runtimeFixture(async ({ message, host }) => {
      runs.push(message);
      if (message.startsWith("hold")) await holdFirst;
      // The native CLI session the runtime resumes: what an earlier turn of this same account saved.
      nativeSeen.push(await host.sessionMeta.read("native") as string | undefined);
      await host.sessionMeta.write("native", `native-of:${message}`);
      return { text: "cli reply" };
    }, {
      id: "cli-fake", displayName: "Fake CLI", singleUserOnly: true, listModels: async () => [{ id: "default" }],
      capabilities: { queueWhileStreaming: true, interrupt: true, toolEvents: true, fullHistory: false },
      queueMessage: async (_handle, message) => { queued.push(message); },
    });
    const runtime = getExtensionRuntime();
    const open = runtimeFixture(async () => ({ text: "open reply" }), { id: "open-fake", displayName: "Open runtime", listModels: async () => [{ id: "default" }] });
    runtime.load([multiUserExtension, { ...fake, getRuntimes: () => [...(fake.getRuntimes?.() ?? []), ...(open.getRuntimes?.() ?? [])] }]);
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
    expect((await write("PATCH", `/api/admin/users/${admin.id}`, superadmin, { role: "admin" })).status).toBe(200);
    // The session carries the role it was created with, so sign in again as an admin.
    const signIn = await fetch(origin + "/api/auth/sign-in/email", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "javon@example.test", password: "cli-runtimes-fixture-password" }),
    });
    admin = { id: admin.id, cookie: signIn.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ") };
    expect(((await (await get("/api/capabilities", admin)).json()) as { user: { role: string } }).user.role).toBe("admin");
  }, 30_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopAuth?.();
    vi.unstubAllEnvs();
    if (home) await fs.rm(home, { recursive: true, force: true, maxRetries: 3 });
  });

  describe("the admin setting", () => {
    it("is off by default and only a superadmin can read or change it", async () => {
      expect(await (await get(adminPath, superadmin)).json()).toEqual({ mode: "off", source: "default", locked: false });
      for (const account of [admin, member]) {
        expect((await get(adminPath, account)).status).toBe(403);
        expect((await put(account, { level: "anyone", warningAccepted: true })).status).toBe(403);
      }
      expect((await put(superadmin, { level: "everyone" })).status).toBe(400);
      expect((await put(superadmin, { level: true })).status).toBe(400);
    });

    it("needs the warning accepted to let more people in, and records who accepted", async () => {
      const refused = await put(superadmin, { level: "admin" });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "warning_required" });
      expect(await (await get(adminPath, superadmin)).json()).toMatchObject({ mode: "off", source: "default" });

      const accepted = await put(superadmin, { level: "admin", warningAccepted: true });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ mode: "admin", source: "ui", locked: false });
      expect(await saved()).toEqual({ level: "admin", acceptances: [{ level: "admin", userId: superadmin.id, at: expect.any(String) }] });
      expect(Number.isNaN(Date.parse((await saved()).acceptances[0].at))).toBe(false);

      // Widening again needs a new acceptance; narrowing and Off save at once.
      expect((await put(superadmin, { level: "anyone" })).status).toBe(409);
      expect((await put(superadmin, { level: "superadmin" })).status).toBe(200);
      expect((await put(superadmin, { level: "off" })).status).toBe(200);
      expect(await (await get(adminPath, superadmin)).json()).toEqual({ mode: "off", source: "ui", locked: false });
      expect((await saved()).acceptances).toHaveLength(1);
    });

    it("locks when yoplai.json sets a value, and that value wins", async () => {
      const configFile = path.join(home, "yoplai.json");
      const before = await fs.readFile(configFile, "utf8");
      const { reloadConfig } = await import("../config/index.js");
      try {
        await fs.writeFile(configFile, JSON.stringify({ ...JSON.parse(before), cliRuntimes: { multiUser: "admin" } }));
        reloadConfig();
        expect(await (await get(adminPath, superadmin)).json()).toEqual({ mode: "admin", source: "config", locked: true });
        const locked = await put(superadmin, { level: "off" });
        expect(locked.status).toBe(403);
        expect(await locked.json()).toEqual({ error: "mode_locked" });
      } finally {
        await fs.writeFile(configFile, before);
        reloadConfig();
      }
    });

    it("audits the change", async () => {
      await put(superadmin, { level: "superadmin", warningAccepted: true });
      const audit = await (await get("/api/audit/settings?action=cli_runtimes.update", superadmin)).json();
      expect(audit).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ actorUserId: superadmin.id, changes: [{ field: "mode", before: "off", after: "superadmin" }] })]) });
      await put(superadmin, { level: "off" });
    });
  });

  it("limits Subagents settings to superadmins and cannot enable the extension through a write", async () => {
    const settings = "/api/admin/subagents";
    const config = path.join(home, "yoplai.json");
    const before = await fs.readFile(config, "utf8");
    expect(await (await get(settings, superadmin)).json()).toMatchObject({ available: false, profiles: [] });
    const mutation = { profile: { name: "scout", cli: "codex" } };
    for (const [method, suffix, body] of [
      ["GET", "", undefined], ["GET", "/models", undefined],
      ["PUT", "/builtin-models", { enabled: false }], ["POST", "/profiles", mutation],
      ["PUT", "/profiles?name=scout", mutation], ["DELETE", "/profiles?name=scout", undefined],
    ] as const) {
      for (const account of [admin, member]) {
        expect((await write(method, settings + suffix, account, body)).status).toBe(403);
      }
      if (method === "GET") continue;
      const response = await write(method, settings + suffix, superadmin, body);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "subagents_off" });
    }
    expect(await fs.readFile(config, "utf8")).toBe(before);
  });

  describe("access per level", () => {
    const setLevel = async (level: string) => expect((await put(superadmin, { level, warningAccepted: true })).status).toBe(200);
    const send = (account: Account, text: string) => write("POST", `/api/agents/${cliAgent}/messages`, account, { message: text, sessionId: `s-${account.id}` });
    const listed = async (account: Account) => ((await (await get("/api/agents", account)).json()) as { id: string }[]).map(({ id }) => id);
    const denied = "Your account can't use local CLI runtimes on this gateway. Ask a superadmin.";
    const offMessage = `Agent "${cliAgent}" cannot use single-user-only runtime "cli-fake" on a multi-user gateway`;

    it("with the setting off keeps the agent listed and refuses the turn with the existing message", async () => {
      await setLevel("off");
      runs.length = 0;
      expect(await listed(member)).toContain(cliAgent);
      const response = await send(superadmin, "hello");
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: offMessage });
      expect(runs).toEqual([]);
    });

    it.each([
      ["superadmin", { allowed: [] as string[], refused: ["admin", "member"] }],
      ["admin", { allowed: ["admin"], refused: ["member"] }],
      ["anyone", { allowed: ["admin", "member"], refused: [] as string[] }],
    ])("at level %s lets the roles at it chat and refuses the rest", async (level, { allowed, refused }) => {
      await setLevel(level);
      const accounts: Record<string, Account> = { admin, member };
      runs.length = 0;
      const turn = async (account: Account) => (await send(account, "hello " + account.id));
      expect((await turn(superadmin)).status).toBe(200);
      for (const name of allowed) {
        expect(await listed(accounts[name]), name).toContain(cliAgent);
        expect((await turn(accounts[name])).status, name).toBe(200);
      }
      const accepted = runs.length;
      expect(accepted).toBe(1 + allowed.length);
      for (const name of refused) {
        expect(await listed(accounts[name]), name).not.toContain(cliAgent);
        expect(await listed(accounts[name]), name).toContain("plain");
        const response = await turn(accounts[name]);
        expect(response.status, name).toBe(500);
        expect(await response.json(), name).toEqual({ error: denied });
      }
      expect(runs).toHaveLength(accepted);
    });

    it("refuses the next turn once the level is narrowed", async () => {
      await setLevel("anyone");
      expect((await send(member, "first")).status).toBe(200);
      await setLevel("admin");
      const before = runs.length;
      const response = await send(member, "second");
      expect(await response.json()).toEqual({ error: denied });
      expect(runs).toHaveLength(before);
    });
  });

  describe("live runs", () => {
    it("refuses a follow-up into a live run once the level is narrowed, never delivers it, and lets the admitted turn finish", async () => {
      expect((await put(superadmin, { level: "anyone", warningAccepted: true })).status).toBe(200);
      let release!: () => void;
      holdFirst = new Promise<void>((resolve) => { release = resolve; });
      runs.length = 0;
      queued.length = 0;
      const sessionId = "live-session";
      const turn = (message: string) => write("POST", `/api/agents/${cliAgent}/messages`, member, { message, sessionId });
      try {
        const first = turn("hold first");
        await vi.waitFor(() => expect(runs).toEqual(["hold first"]));
        expect((await put(superadmin, { level: "superadmin" })).status).toBe(200);
        const followUp = await turn("follow up");
        expect(await followUp.json()).toEqual({ error: "Your account can't use local CLI runtimes on this gateway. Ask a superadmin." });
        release();
        expect((await first).status).toBe(200);
        expect(queued).toEqual([]);
        expect(runs).toEqual(["hold first"]);
      } finally {
        release();
      }
    });
  });

  describe("the model picker and the Local CLIs page", () => {
    const setLevel = async (level: string) => expect((await put(superadmin, { level, warningAccepted: true })).status).toBe(200);
    const deviceRuntimes = async (account: Account) => {
      const response = await get("/api/agent-management/models", account);
      expect(response.status).toBe(200);
      return ((await response.json()) as { models: { runtime?: string }[] }).models.flatMap(({ runtime }) => runtime ? [runtime] : []);
    };

    it("shows the CLI Device tabs only to roles at the level, and keeps other runtimes for everyone", async () => {
      expect((await write("PUT", "/api/admin/agent-management", superadmin, { mode: "anyone" })).status).toBe(200);
      await setLevel("off");
      expect(await deviceRuntimes(member)).toEqual(["open-fake"]);
      await setLevel("admin");
      expect(await deviceRuntimes(superadmin)).toEqual(["cli-fake", "open-fake"]);
      expect(await deviceRuntimes(admin)).toEqual(["cli-fake", "open-fake"]);
      expect(await deviceRuntimes(member)).toEqual(["open-fake"]);
    });

    it("refuses to save a CLI Device model for a user below the level", async () => {
      await setLevel("admin");
      const body = { name: "Shell Pal", avatar: 1, model: { provider: "cli-fake", model: "default", source: "cli" }, requestId: "0b0b6c0e-0f0e-4e55-8a6a-9d6a1c0a5f01" };
      const refused = await write("POST", "/api/agent-management/agents", member, body);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "unavailable_model" });
    });

    it("opens GET /api/runtimes/status to a superadmin only, and only while the setting is on", async () => {
      await setLevel("off");
      for (const account of [superadmin, admin, member]) expect((await get("/api/runtimes/status", account)).status).toBe(404);
      await setLevel("anyone");
      expect((await get("/api/runtimes/status", superadmin)).status).toBe(200);
      for (const account of [admin, member]) expect((await get("/api/runtimes/status", account)).status).toBe(404);
    });

    it("tells the web who sees the Local CLIs page", async () => {
      const flag = async (account: Account) => ((await (await get("/api/capabilities", account)).json()) as { localClis?: boolean }).localClis;
      await setLevel("off");
      expect(await flag(superadmin)).toBeFalsy();
      await setLevel("admin");
      expect(await flag(superadmin)).toBe(true);
      expect(await flag(admin)).toBeFalsy();
      expect(await flag(member)).toBeFalsy();
    });
  });

  describe("native CLI sessions", () => {
    it("never resume another account's session when two accounts use the same session id", async () => {
      expect((await put(superadmin, { level: "anyone", warningAccepted: true })).status).toBe(200);
      const same = (account: Account, message: string) => write("POST", `/api/agents/${cliAgent}/messages`, account, { message, sessionId: "shared-session-id" });
      nativeSeen.length = 0;
      expect((await same(admin, "from-admin")).status).toBe(200);
      expect((await same(member, "from-member")).status).toBe(200);
      expect((await same(admin, "admin-again")).status).toBe(200);
      expect(nativeSeen).toEqual([undefined, undefined, "native-of:from-admin"]);
    });
  });
});
