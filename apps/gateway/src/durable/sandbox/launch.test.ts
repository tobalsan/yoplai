import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentConfigSchema } from "@yoplai/shared";
import { afterEach, expect, it } from "vitest";
import { buildDurableSandboxMounts, buildDurableSandboxArgs } from "./launch.js";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

it.each([
  { writable: false, custom: false, owner: "alice", room: false },
  { writable: true, custom: false, owner: undefined, room: true },
  { writable: false, custom: true, owner: undefined, room: false },
  { writable: true, custom: true, owner: undefined, room: true },
])("scopes Durable bind mounts and masks gateway state ($writable/$custom/$owner/$room)", ({ writable, custom, owner, room }) => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "durable-mount-"));
  homes.push(home);
  const agentDir = path.join(home, "agents", "pilot");
  const workspace = custom ? path.join(home, "custom") : agentDir;
  fs.mkdirSync(workspace, { recursive: true });
  for (const file of ["agent.yaml", "mcp.json", ".env"]) fs.writeFileSync(path.join(workspace, file), "fixture");
  const agent = AgentConfigSchema.parse({
    id: "pilot", name: "Pilot", workspace, model: { provider: "openai", model: "fixture" },
    sandbox: { enabled: true, durable: true, workspaceWritable: writable },
  });
  const conversationFiles = path.join(home, "conversation-files", "this-audience");
  const roomFiles = room ? path.join(home, "project") : undefined;
  const plan = buildDurableSandboxMounts(agent, { sandbox: { gatewayTransport: "socket" } }, home, {
    conversationFiles, userId: owner, roomFiles,
  });
  const targets = new Map(plan.mounts.map((mount) => [mount.target, { source: mount.source, readonly: mount.readonly }]));
  expect(targets.get("/workspace")).toEqual({ source: workspace, readonly: !writable });
  expect(targets.get("/workspace/data")).toEqual({ source: path.join(agentDir, "data"), readonly: false });
  expect(targets.get("/workspace/files")).toEqual({ source: conversationFiles, readonly: false });
  expect(targets.get("/workspace/.env")).toEqual({ source: "/dev/null", readonly: true });
  expect(targets.has("/workspace/agent.yaml")).toBe(writable);
  expect(targets.has("/workspace/mcp.json")).toBe(writable);
  expect(targets.get("/users/alice")).toEqual(owner ? { source: path.join(home, "sessions", "users", "alice"), readonly: false } : undefined);
  expect(targets.get("/project-files")).toEqual(roomFiles ? { source: roomFiles, readonly: true } : undefined);
  for (const dir of ["durable", "uploads", "cron", "dreams"]) {
    if (custom && (dir === "durable" || dir === "uploads")) expect(targets.has("/workspace/" + dir)).toBe(false);
    else expect(targets.get("/workspace/" + dir)).toEqual({ source: path.join(home, "run", "durable-sandbox-mask"), readonly: true });
  }
  expect([...targets.keys()]).not.toEqual(expect.arrayContaining(["/sessions"]));
  expect(targets.has("/run/yoplai")).toBe(false);
  expect(targets.has("/workspace/ipc")).toBe(false);
  expect(fs.existsSync(path.join(workspace, "cron"))).toBe(false);
});

it("launches stdio with the OneCLI proxy and filtered operator env", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "durable-args-"));
  homes.push(home);
  const agent = AgentConfigSchema.parse({
    id: "pilot", name: "Pilot", workspace: home, model: { provider: "openai", model: "fixture" },
    sandbox: { enabled: true, durable: true, env: { CANARY_LABEL: "pilot", MODEL_API_KEY: "fixture" } },
  });
  const args = buildDurableSandboxArgs(agent, {
    onecli: { enabled: true, mode: "proxy", gatewayUrl: "http://localhost:9000" },
    env: { GATEWAY_URL: "http://gateway:4000", ONECLI_URL: "http://internal-proxy:9000", GLOBAL_LABEL: "global" },
  }, home, []);
  const env = args.flatMap((arg, index) => arg === "--env" ? [args[index + 1]] : []);
  expect(args.slice(0, 3)).toEqual(["run", "-i", "--rm"]);
  expect(args).toContain("--entrypoint");
  expect(env).toEqual(expect.arrayContaining([
    "HTTP_PROXY=http://host.docker.internal:9000", "HTTPS_PROXY=http://host.docker.internal:9000", "CANARY_LABEL=pilot", "GLOBAL_LABEL=global",
  ]));
  expect(env.some((entry) => /^(?:GATEWAY_URL|ONECLI_URL|MODEL_API_KEY)=/.test(entry))).toBe(false);
});

it("refuses a workspace symlink that would bind the gateway home into a conversation", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "durable-alias-"));
  homes.push(parent);
  const home = path.join(parent, "home");
  const workspace = path.join(parent, "workspace");
  fs.mkdirSync(home);
  fs.symlinkSync(home, workspace);
  const pilot = AgentConfigSchema.parse({
    id: "pilot", name: "Pilot", workspace, model: { provider: "openai", model: "fixture" },
    sandbox: { enabled: true, durable: true },
  });
  expect(() => buildDurableSandboxMounts(pilot, {}, home, {
    conversationFiles: path.join(home, "conversation-files", "main"),
  })).toThrow("Sandbox workspace overlaps gateway state");
});

it("masks state stored under a custom workspace reached through an agent-directory symlink", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "durable-linked-workspace-"));
  homes.push(home);
  const workspace = path.join(home, "custom");
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.join(home, "agents"));
  fs.symlinkSync(workspace, path.join(home, "agents", "pilot"));
  const pilot = AgentConfigSchema.parse({
    id: "pilot", name: "Pilot", workspace, model: { provider: "openai", model: "fixture" },
    sandbox: { enabled: true, durable: true },
  });
  const plan = buildDurableSandboxMounts(pilot, {}, home, {
    conversationFiles: path.join(home, "conversation-files", "main"),
  });
  expect(plan.mounts).toEqual(expect.arrayContaining([
    expect.objectContaining({ target: "/workspace/durable", readonly: true }),
    expect.objectContaining({ target: "/workspace/uploads", readonly: true }),
  ]));
});

it("refuses to remount a symlink as a writable workspace's read-only config file", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "durable-config-symlink-"));
  homes.push(home);
  const workspace = path.join(home, "agents", "pilot");
  fs.mkdirSync(workspace, { recursive: true });
  const auth = path.join(home, "auth.json");
  fs.writeFileSync(auth, "{}");
  fs.symlinkSync(auth, path.join(workspace, "mcp.json"));
  const pilot = AgentConfigSchema.parse({
    id: "pilot", name: "Pilot", workspace, model: { provider: "openai", model: "fixture" },
    sandbox: { enabled: true, durable: true, workspaceWritable: true },
  });
  expect(() => buildDurableSandboxMounts(pilot, {}, home, {
    conversationFiles: path.join(home, "conversation-files", "main"),
  })).toThrow("Sandbox config mount requires a regular file");
});
