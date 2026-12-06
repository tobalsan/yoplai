import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";
import { claudeModel, ownedClaudeKey, seedOwnedClaudeKey, seedPiClaudeLogin, stubMaintenanceProvider } from "../test-utils/maintenance-provider.js";
import { writeTestAgent, writeTestV3Config } from "../test-utils/v3-config.js";

let root: string;
let home: string;
const request = {
  agentId: "pilot",
  system: "Return a label.",
  prompt: "Count the orchard crates.",
  maxTokens: 32,
  timeoutMs: 2_000,
};

beforeEach(async () => {
  vi.resetModules();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "maintenance-auth-"));
  home = path.join(root, ".yoplai");
  stubDesktopTestEnv(root, home);
  await writeTestV3Config(home, {
    agents: [{ id: "pilot", model: { ...claudeModel, source: "pi" }, extraYaml: "auth:\n  mode: oauth" }],
  });
  await fs.writeFile(path.join(home, "agents", "pilot", ".env"), "MAINTENANCE_FIXTURE=orchard\n");
  await seedPiClaudeLogin(root, home);
  await seedOwnedClaudeKey(home);
  const { configureRelay } = await import("../relay/state.js");
  configureRelay("127.0.0.1", false);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

it("returns no completion for an agent pinned to the removed Pi login", async () => {
  const { completeMaintenance } = await import("./completion.js");
  const { streamSimple } = await stubMaintenanceProvider("Orchard inventory");
  const outcomes: Array<{ error?: string }> = [];

  await expect(completeMaintenance({ ...request, onOutcome: (outcome) => outcomes.push(outcome) })).resolves.toBeNull();

  expect(outcomes[0]?.error).toBe("Pi CLI login is no longer supported. Pick a CLI runtime model or another source.");
  expect(streamSimple).not.toHaveBeenCalled();
});

it("completes with the owned key when the agent is pinned to it", async () => {
  await writeTestAgent(home, { id: "pilot", model: { ...claudeModel, source: "owned" } });
  const { completeMaintenance } = await import("./completion.js");
  const { streamSimple } = await stubMaintenanceProvider("Orchard inventory");

  await expect(completeMaintenance(request)).resolves.toBe("Orchard inventory");
  expect(streamSimple).toHaveBeenCalledTimes(1);
  expect(streamSimple).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "anthropic", id: "claude-haiku-5-5" }),
    expect.anything(),
    expect.objectContaining({ apiKey: ownedClaudeKey }),
  );
});

it("uses the configured maintenance model and gateway key for an agent pinned to a removed login", async () => {
  const { loadConfig } = await import("../config/index.js");
  const { completeMaintenance } = await import("./completion.js");
  const { streamSimple } = await stubMaintenanceProvider("Gateway inventory");
  await fs.writeFile(path.join(home, "auth.json"), '{"anthropic":{"type":"api_key","key":"fake-gateway-key"}}');

  await expect(completeMaintenance(request, {
    getConfig: () => ({
      ...loadConfig(),
      maintenance: { provider: "anthropic", model: "claude-sonnet-4-6" },
    }),
  })).resolves.toBe("Gateway inventory");

  expect(streamSimple).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "anthropic", id: "claude-sonnet-4-6" }),
    expect.anything(),
    expect.objectContaining({ apiKey: "fake-gateway-key" }),
  );
  expect(streamSimple.mock.calls[0]?.[2]?.env?.MAINTENANCE_FIXTURE).toBeUndefined();
});

it.each([undefined, "environment"] as const)(
  "uses the stored gateway key when the agent source is %s",
  async (source) => {
    await writeTestAgent(home, {
      id: "pilot", model: { ...claudeModel, source }, extraYaml: "auth:\n  mode: oauth",
    });
    await fs.writeFile(path.join(home, "auth.json"), '{"anthropic":{"type":"api_key","key":"fake-server-key"}}');
    const { completeMaintenance } = await import("./completion.js");
    const { streamSimple } = await stubMaintenanceProvider("Stored inventory");

    await expect(completeMaintenance(request)).resolves.toBe("Stored inventory");

    expect(streamSimple).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "anthropic", id: "claude-haiku-5-5" }),
      expect.anything(),
      expect.objectContaining({ apiKey: "fake-server-key" }),
    );
    expect(streamSimple.mock.calls[0]?.[2]?.env?.MAINTENANCE_FIXTURE).toBeUndefined();
    },
);

it("drafts project instructions with the agent's owned key", async () => {
  await writeTestAgent(home, { id: "pilot", model: { ...claudeModel, source: "owned" } });
  const { draftProjectInstructions } = await import("./project-instructions.js");
  const { streamSimple } = await stubMaintenanceProvider("Record each crate count by orchard row.");

  await expect(draftProjectInstructions("Track the orchard inventory.", "pilot", "orchard"))
    .resolves.toBe("Record each crate count by orchard row.");

  expect(streamSimple).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "anthropic", id: "claude-haiku-5-5" }),
    expect.anything(),
    expect.objectContaining({ apiKey: ownedClaudeKey }),
  );
});
