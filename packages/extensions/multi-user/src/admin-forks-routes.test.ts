import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Hono } from "hono";
import Database from "better-sqlite3";
import {
  ensureAgentForksTable,
  ensureTeamsTable,
  ensureTeamMembersTable,
} from "./db.js";
import { createTeamStore } from "./teams.js";
import { createMembershipStore } from "./membership.js";
import { createForkStore } from "./forks.js";
import { createAccessResolver } from "./access.js";
import type { MultiUserRuntime } from "./runtime-state.js";

const recordAudit = vi.fn();
const notifyAgentListChanged = vi.fn();

const getLoadedExtensions = vi.fn(() => [{ id: "multiUser" }]);

vi.mock(
  "../../../../apps/gateway/src/config/index.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../../apps/gateway/src/config/index.js")
      >();
    return {
      ...actual,
      isAgentActive: () => true,
      loadConfig: () => ({ agents: [] }),
    };
  }
);

vi.mock("../../../../apps/gateway/src/extensions/registry.js", () => ({
  getLoadedExtensions,
  getHomeExtension: () => undefined,
  getExtensionRuntime: () => ({
    getCapabilities: () => ({
      extensions: {},
      capabilities: {},
      multiUser: true,
      home: undefined,
    }),
  }),
  isMultiUserLoaded: () => true,
  isExtensionLoaded: (id: string) =>
    getLoadedExtensions().some(
      (extension: { id?: string }) => extension.id === id
    ),
}));

type Role = "superadmin" | "admin" | "user";

function createSession(role: Role) {
  return {
    user: {
      id: `${role}-1`,
      email: `${role}@example.com`,
      name: role,
      role,
      approved: true,
    },
    session: { id: `${role}-session`, userId: `${role}-1` },
  };
}

let db: Database.Database;
let homeDir: string;
let workspaceDir: string;
let teamId: string;
let getSession: ReturnType<typeof vi.fn>;

function buildRuntime() {
  const membership = createMembershipStore(db);
  const teams = createTeamStore(db, membership);
  const forks = createForkStore({
    db,
    agentExists: (id) => id === "scribe",
  });
  return {
    audit: { record: recordAudit },
    notifyAgentListChanged,
    auth: { api: { getSession } },
    db,
    teams,
    membership,
    forks,
    getAgent: (id: string) => id === "scribe" ? { id, workspaceDir } : undefined,
    access: createAccessResolver({ membership, forks }),
  };
}

async function makeApp(role: Role = "admin") {
  getSession = vi.fn(async () => createSession(role));
  const { setMultiUserRuntime } = await import("./runtime-state.js");
  setMultiUserRuntime(buildRuntime() as unknown as MultiUserRuntime);
  const { registerMultiUserRoutes } = await import("./routes.js");
  const { createAuthMiddleware } = await import("./middleware.js");
  const app = new Hono();
  app.use("*", createAuthMiddleware());
  registerMultiUserRoutes(app);
  return app;
}

function req(path: string, body?: unknown, method = "POST") {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { cookie: "session=1", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeAll(async () => {
  await import("./routes.js");
  await import("./middleware.js");
});

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "yoplai-fork-routes-"));
  workspaceDir = path.join(homeDir, "agents", "scribe");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, "agent.yaml"),
    "id: scribe\nname: scribe\n"
  );

  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT, email TEXT, image TEXT, role TEXT DEFAULT 'user', approved INTEGER DEFAULT 1)");
  for (const id of ["admin-1", "superadmin-1", "user-1"]) {
    db.prepare("INSERT INTO user (id) VALUES (?)").run(id);
  }
  ensureTeamsTable(db);
  ensureTeamMembersTable(db);
  ensureAgentForksTable(db);
  teamId = "team-a";
  db.prepare("INSERT INTO teams (id, name, createdBy) VALUES (?, ?, ?)").run(
    teamId,
    "Team A",
    "admin-1"
  );
  db.prepare("INSERT INTO teams (id, name, createdBy) VALUES (?, ?, ?)").run(
    "team-b",
    "Team B",
    "admin-1"
  );
});

afterEach(async () => {
  const { setMultiUserRuntime } = await import("./runtime-state.js");
  setMultiUserRuntime(null);
  db.close();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

describe("GET /me/teams", () => {
  it("returns only the caller's teams, their rosters, and their agent IDs", async () => {
    db.prepare("UPDATE user SET name = 'Alice', email = 'alice@example.com' WHERE id = 'user-1'").run();
    const membership = createMembershipStore(db);
    const allTeam = createTeamStore(db, membership).createTeam({ name: "Everyone", createdBy: "superadmin-1" });
    membership.setMembers(teamId, { mode: "list", userIds: ["user-1", "admin-1"] }, "superadmin-1");
    membership.setMembers("team-b", { mode: "list", userIds: ["superadmin-1"] }, "superadmin-1");
    membership.setMembers(allTeam.id, { mode: "all" }, "superadmin-1");
    const forks = createForkStore({ db, agentExists: (id) => ["scribe", "private-agent"].includes(id) });
    forks.setTeams("scribe", { mode: "list", teamIds: [teamId] }, "superadmin-1");
    forks.setTeams("private-agent", { mode: "list", teamIds: ["team-b"] }, "superadmin-1");

    const app = await makeApp("user");
    const read = () => app.request(req("/me/teams?teamId=team-b", undefined, "GET"));
    const response = await read();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ teams: [
      {
        id: allTeam.id, name: "Everyone", description: null, color: "#6b7280", icon: "fa-solid fa-users",
        allUsers: true, memberCount: 3, canManage: false, agentIds: [],
      },
      {
        id: "team-a", name: "Team A", description: null, color: "#6b7280", icon: "fa-solid fa-users",
        allUsers: false, memberCount: 2, canManage: false, agentIds: ["scribe"],
        members: [
          { id: "admin-1", name: null, email: null, image: null },
          { id: "user-1", name: "Alice", email: "alice@example.com", image: null },
        ],
      },
    ] });

    getSession.mockResolvedValue(createSession("admin"));
    expect((await (await read()).json()).teams.map(({ id, canManage }: { id: string; canManage: boolean }) => [id, canManage]))
      .toEqual([[allTeam.id, true], ["team-a", true]]);

    getSession.mockResolvedValue(createSession("superadmin"));
    expect((await (await read()).json()).teams.map(({ id, canManage }: { id: string; canManage: boolean }) => [id, canManage]))
      .toEqual([[allTeam.id, true], ["team-b", true]]);
    getSession.mockResolvedValue(null);
    expect((await app.request("/me/teams")).status).toBe(401);
  });
});

describe("admin fork/assignment routes", () => {
  it("keeps an agent Public when an admin submits an empty first assignment", async () => {
    const app = await makeApp("admin");
    const result = await app.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [] }, "PUT"));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ fork: null });
    const list = await app.request(req("/admin/forks", undefined, "GET"));
    expect(await list.json()).toEqual({ forks: [] });
    expect(notifyAgentListChanged).not.toHaveBeenCalled();
    const { canUserUseAgent } = await import("./runtime-state.js");
    expect(canUserUseAgent("user-1", "scribe")).toBe(true);
  });
  it("lets only a superadmin set initial visibility and applies it to chat access", async () => {
    const app = await makeApp("admin");
    const { requireAgentAccess } = await import("./middleware.js");
    app.get("/agents/:id/chat", requireAgentAccess(), (c) => c.json({ ok: true }));
    const visibility = (agentId: string, value: boolean) =>
      app.request(req(`/admin/forks/${agentId}/visibility`, { public: value }, "PATCH"));
    const chat = () => app.request(req("/agents/scribe/chat", undefined, "GET"));

    expect((await visibility("scribe", false)).status).toBe(403);
    getSession.mockResolvedValue(createSession("user"));
    expect((await chat()).status).toBe(200);
    getSession.mockResolvedValue(createSession("superadmin"));
    const result = await visibility("scribe", false);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      fork: { forkAgentId: "scribe", createdBy: "superadmin-1", public: false, assignment: { teamIds: [] } },
    });
    const missing = await visibility("missing", false);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Agent not found" });
    getSession.mockResolvedValue(createSession("user"));
    expect((await chat()).status).toBe(403);
    getSession.mockResolvedValue(createSession("superadmin"));
    expect((await visibility("scribe", true)).status).toBe(200);
    getSession.mockResolvedValue(createSession("user"));
    expect((await chat()).status).toBe(200);
  });
  it("blocks a pending regular user upstream even when the fork is Public", async () => {
    const app = await makeApp("user");
    const { getMultiUserRuntime } = await import("./runtime-state.js");
    const runtime = getMultiUserRuntime()!;
    runtime.forks.setTeams("scribe", { mode: "list", teamIds: [] }, "superadmin-1");
    runtime.forks.setPublic("scribe", true, "superadmin-1");
    const { requireAgentAccess } = await import("./middleware.js");
    app.get("/agents/:id/chat", requireAgentAccess(), (c) => c.json({ ok: true }));
    expect((await app.request(req("/agents/scribe/chat", undefined, "GET"))).status).toBe(200);
    db.prepare("UPDATE user SET approved = 0 WHERE id = 'user-1'").run();
    const pending = createSession("user");
    pending.user.approved = false;
    getSession.mockResolvedValue(pending);
    expect((await app.request(req("/agents/scribe/chat", undefined, "GET"))).status).toBe(403);
  });
  it("adds one user only to manageable explicit teams, idempotently, with audit and notification", async () => {
    createMembershipStore(db).setMembers(teamId, { mode: "list", userIds: ["admin-1"] }, "superadmin-1");
    const app = await makeApp("admin");
    const add = (app: Hono, team = teamId, user = "user-1") => app.request(req(`/admin/teams/${team}/members/${user}`));
    const response = await add(app);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ teamId, allUsers: false, members: [{ id: "admin-1", name: null, email: null, image: null }, { id: "user-1", name: null, email: null, image: null }] });
    expect(notifyAgentListChanged).toHaveBeenCalledTimes(1);
    expect(recordAudit).toHaveBeenLastCalledWith(expect.objectContaining({ action: "admin.team_member_add", changes: [{ field: "userIds", before: ["admin-1"], after: ["admin-1", "user-1"] }] }));
    expect((await add(app)).status).toBe(200);
    expect(recordAudit).toHaveBeenCalledTimes(1);
    const noTeam = await app.request(req("/admin/users/no-team", undefined, "GET"));
    expect(await noTeam.json()).toEqual({ users: [{ id: "superadmin-1", name: null, email: null, image: null, approved: true, role: "user" }] });
    expect((await add(app, "team-b")).status).toBe(403);
    expect((await add(app, "missing")).status).toBe(404);
    expect((await add(app, teamId, "missing")).status).toBe(404);
    expect((await add(await makeApp("user"))).status).toBe(403);
    const superApp = await makeApp("superadmin");
    expect((await add(superApp, "team-b")).status).toBe(200);
    createMembershipStore(db).setMembers("team-b", { mode: "all" }, "superadmin-1");
    expect((await add(superApp, "team-b")).status).toBe(409);
  });
  it("lists teamless users for staff, including pending users, and respects live All users teams", async () => {
    const app = await makeApp("admin");
    db.prepare("UPDATE user SET name = 'Pending', email = 'pending@example.com', approved = 0 WHERE id = 'user-1'").run();
    createMembershipStore(db).setMembers(teamId, { mode: "list", userIds: ["admin-1", "superadmin-1"] }, "superadmin-1");
    const list = (app: Hono) => app.request(req("/admin/users/no-team", undefined, "GET"));
    const response = await list(app);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ users: [{ id: "user-1", name: "Pending", email: "pending@example.com", image: null, approved: false, role: "user" }] });
    expect((await list(await makeApp("superadmin"))).status).toBe(200);
    expect((await list(await makeApp("user"))).status).toBe(403);
    createMembershipStore(db).setMembers("team-b", { mode: "all" }, "superadmin-1");
    expect(await (await list(await makeApp("admin"))).json()).toEqual({ users: [] });
  });
  it("separates Public chat from management and audits visibility changes", async () => {
    const superApp = await makeApp("superadmin");
    await superApp.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [teamId] }, "PUT"));
    const setVisibility = (app: Hono, publicValue: boolean, poolId = "scribe") => app.request(req(`/admin/forks/${poolId}/visibility`, { public: publicValue }, "PATCH"));
    expect((await setVisibility(superApp, true)).status).toBe(200);
    expect(notifyAgentListChanged).toHaveBeenCalledTimes(2);
    const foreignApp = await makeApp("admin");
    expect((await setVisibility(foreignApp, false)).status).toBe(403);
    // Public lets a foreign admin edit only their own team links: an empty list keeps the other teams.
    const untouched = await foreignApp.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [] }, "PUT"));
    expect(((await untouched.json()) as { fork: { assignment: { teamIds: string[] } } }).fork.assignment.teamIds).toEqual([teamId]);
    expect((await setVisibility(await makeApp("user"), false)).status).toBe(403);
    createMembershipStore(db).setMembers(teamId, { mode: "list", userIds: ["admin-1"] }, "superadmin-1");
    const ownedApp = await makeApp("admin");
    const changed = await setVisibility(ownedApp, false);
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ fork: { public: false, assignment: { mode: "list", teamIds: [teamId] } } });
    expect(recordAudit).toHaveBeenLastCalledWith(expect.objectContaining({ action: "admin.fork_visibility", changes: [{ field: "public", before: true, after: false }] }));
    expect((await setVisibility(superApp, true, "missing")).status).toBe(404);
    const teamlessApp = await makeApp("superadmin");
    await teamlessApp.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [] }, "PUT"));
    expect((await setVisibility(await makeApp("admin"), true)).status).toBe(403);
    expect((await setVisibility(await makeApp("superadmin"), true)).status).toBe(200);
    expect((await superApp.request(req("/admin/forks/scribe/teams", { mode: "all" }, "PUT"))).status).toBe(400);
  });
  it("lets an admin assign a plain agent to their team without modifying its workspace", async () => {
    createMembershipStore(db).setMembers(teamId, { mode: "list", userIds: ["admin-1"] }, "superadmin-1");
    const app = await makeApp("admin");
    const res = await app.request(
      req("/admin/forks/scribe/teams", { mode: "list", teamIds: [teamId] }, "PUT")
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      fork: { sourcePoolId: "scribe", forkAgentId: "scribe", public: false, assignment: { mode: "list", teamIds: [teamId] } },
    });
    expect(fs.readdirSync(path.join(homeDir, "agents"))).toEqual(["scribe"]);
    expect(fs.readFileSync(path.join(workspaceDir, "agent.yaml"), "utf8")).toBe("id: scribe\nname: scribe\n");
    expect((await app.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [teamId, teamId] }, "PUT"))).status).toBe(200);
    expect(recordAudit).toHaveBeenCalledTimes(1);
    expect(recordAudit).toHaveBeenLastCalledWith(expect.objectContaining({ action: "admin.fork_teams", agentId: "scribe", targetId: "scribe", actorUserId: "admin-1" }));
    expect((await app.request(req(`/admin/teams/${teamId}/agents/scribe`, undefined, "DELETE"))).status).toBe(200);
    expect((await app.request(req(`/admin/teams/${teamId}/agents/scribe`, undefined, "DELETE"))).status).toBe(200);
    expect(recordAudit).toHaveBeenCalledTimes(2);
    expect(recordAudit).toHaveBeenLastCalledWith(expect.objectContaining({ action: "admin.team_agent_remove", changes: [{ field: "assignment", before: { mode: "list", teamIds: [teamId] }, after: { mode: "list", teamIds: [] } }] }));
  });

  it("scopes admins to their own teams", async () => {
    createMembershipStore(db).setMembers(teamId, { mode: "list", userIds: ["admin-1"] }, "superadmin-1");
    const app = await makeApp("admin");
    const put = (body: unknown) => app.request(req("/admin/forks/scribe/teams", body, "PUT"));
    expect((await put({ mode: "all" })).status).toBe(400);
    expect((await put({ mode: "list", teamIds: ["team-b"] })).status).toBe(403);
    expect((await put({ mode: "list", teamIds: [teamId] })).status).toBe(200);
    // Another team's link survives the admin's own-team edits.
    const superApp = await makeApp("superadmin");
    await superApp.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [teamId, "team-b"] }, "PUT"));
    const adminApp = await makeApp("admin");
    const res = await adminApp.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [] }, "PUT"));
    expect(((await res.json()) as { fork: { assignment: unknown } }).fork.assignment).toEqual({ mode: "list", teamIds: ["team-b"] });
    expect((await adminApp.request(req("/admin/teams/team-b/agents/scribe", undefined, "DELETE"))).status).toBe(403);
    // No longer sharing a team, the admin cannot re-claim the fork.
    expect((await adminApp.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [teamId] }, "PUT"))).status).toBe(403);
    // A Public fork can join the admin's team, and other teams' links stay.
    expect((await (await makeApp("superadmin")).request(req("/admin/forks/scribe/visibility", { public: true }, "PATCH"))).status).toBe(200);
    const publicAdminApp = await makeApp("admin");
    const added = await publicAdminApp.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [teamId] }, "PUT"));
    expect(added.status).toBe(200);
    expect(((await added.json()) as { fork: { assignment: { teamIds: string[] } } }).fork.assignment.teamIds.sort()).toEqual([teamId, "team-b"].sort());
    expect((await publicAdminApp.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: ["team-b"] }, "PUT"))).status).toBe(403);
  });

  it("is guarded to admins/superadmins", async () => {
    const app = await makeApp("user");
    const res = await app.request(
      req("/admin/forks/scribe/teams", { mode: "list", teamIds: [teamId] }, "PUT")
    );
    expect(res.status).toBe(403);
  });

  it("replaces explicit teams without duplicating the fork", async () => {
    const app = await makeApp("superadmin");
    await app.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [teamId] }, "PUT"));
    const res = await app.request(
      req("/admin/forks/scribe/teams", { mode: "list", teamIds: ["team-b"] }, "PUT")
    );
    expect(res.status).toBe(200);
    const listRes = await app.request(
      new Request("http://localhost/admin/forks", {
        headers: { cookie: "session=1" },
      })
    );
    const list = (await listRes.json()) as { forks: unknown[] };
    expect(list.forks).toHaveLength(1);
  });

  it("accepts an empty explicit list", async () => {
    const app = await makeApp("superadmin");
    await app.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [teamId] }, "PUT"));
    const res = await app.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [] }, "PUT"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { fork: { assignment: unknown } };
    expect(body.fork.assignment).toEqual({ mode: "list", teamIds: [] });
  });

  it("returns 404 assigning an unknown agent", async () => {
    const app = await makeApp("superadmin");
    const res = await app.request(
      req("/admin/forks/ghost/teams", { mode: "list", teamIds: [teamId] }, "PUT")
    );
    expect(res.status).toBe(404);
  });

  it("lists a team's agents via GET /teams/:id/agents", async () => {
    const app = await makeApp("superadmin");
    await app.request(req("/admin/forks/scribe/teams", { mode: "list", teamIds: [teamId] }, "PUT"));
    const res = await app.request(
      new Request(`http://localhost/teams/${teamId}/agents`, {
        headers: { cookie: "session=1" },
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      forks: Array<{ forkAgentId: string }>;
    };
    expect(body.forks.map((f) => f.forkAgentId)).toEqual(["scribe"]);
  });
});
