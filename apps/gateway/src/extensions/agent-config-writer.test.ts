import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onAgentEnvChanged } from "../config/agent-env-changes.js";
import yaml from "js-yaml";
import {
  AgentYamlConfigSchema,
  GatewayConfigSchema,
  defineToolExtension,
} from "@yoplai/shared";
import { z } from "zod";
import {
  ExtensionConfigValidationError,
  secretEnvName,
  updateAgentEnv,
  updateAgentExtensionConfig,
} from "./agent-config-writer.js";

const BASE_AGENT = `id: sales
name: Sales
role: Sales Assistant
description: Handles sales handoffs.
model:
  provider: openai
  model: gpt-4o-mini
system: You are the Sales test agent.
`;

const AGENT_WITH_COMMENTS_AND_BLANK_LINES = `id: sales
name: Sales
role: Sales Assistant
description: Handles sales handoffs.
model:
  provider: openai
  model: gpt-4o-mini
system: You are the Sales test agent.
sandbox:
  enabled: true
  # keep the sandbox writable for local testing
  workspaceWritable: true

system_files:
  - path: notes.md
`;

let workspaceDir: string;

const cloudifiExtension = defineToolExtension({
  id: "cloudifi-admin",
  displayName: "Cloudifi Admin",
  description: "Cloudifi test fixture",
  configSchema: z.object({ username: z.string(), password: z.string() }),
  requiredSecrets: ["username", "password"],
  createTools: () => [],
});

function validateCloudifiConfig(
  nextConfig: Record<string, unknown>,
  pendingEnv: Record<string, string>
): void {
  const agent = {
    ...AgentYamlConfigSchema.parse(nextConfig),
    workspace: workspaceDir,
  };
  const config = GatewayConfigSchema.parse({ version: 2, agents: [agent] });
  const result = cloudifiExtension.validateAgentConfig!(
    agent,
    config,
    pendingEnv
  );
  if (!result.valid) throw new ExtensionConfigValidationError(result.errors);
}

async function readAgentExtensions(): Promise<Record<string, unknown>> {
  const raw = await readFile(path.join(workspaceDir, "agent.yaml"), "utf8");
  const parsed = yaml.load(raw) as { extensions?: Record<string, unknown> };
  return parsed.extensions ?? {};
}

beforeEach(async () => {
  workspaceDir = await mkdtemp(path.join(os.tmpdir(), "agent-writer-"));
  await writeFile(path.join(workspaceDir, "agent.yaml"), BASE_AGENT);
});

afterEach(async () => {
  await rm(workspaceDir, { recursive: true, force: true });
});

describe("updateAgentExtensionConfig", () => {
  it("round-trips enable then disable, and a re-read observes the change", async () => {
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      enabled: true,
    });
    expect(await readAgentExtensions()).toEqual({
      "acme-crm": { enabled: true },
    });

    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      enabled: false,
    });
    expect(await readAgentExtensions()).toEqual({
      "acme-crm": { enabled: false },
    });
  });

  it("unsets secrets and their managed .env values, keeping settings and unrelated env", async () => {
    await writeFile(path.join(workspaceDir, ".env"), "OTHER=keep\n");
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      enabled: true,
      config: { region: "eu", shared: "$env:SHARED_TOKEN" },
      secrets: { apiKey: "fixture-key" },
    });
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", { removeSecrets: ["apiKey", "shared"] });
    expect(await readAgentExtensions()).toEqual({ "acme-crm": { enabled: true, region: "eu" } });
    expect(await readFile(path.join(workspaceDir, ".env"), "utf8")).toBe("OTHER=keep\n");
  });

  it("re-validates the written yaml against the agent schema", async () => {
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      enabled: true,
      config: { region: "eu" },
    });
    const raw = await readFile(path.join(workspaceDir, "agent.yaml"), "utf8");
    const parsed = AgentYamlConfigSchema.safeParse(yaml.load(raw));
    expect(parsed.success).toBe(true);
  });

  it("preserves existing config when patching a single field", async () => {
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      enabled: true,
      config: { region: "eu" },
    });
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      config: { locale: "fr" },
    });
    expect(await readAgentExtensions()).toEqual({
      "acme-crm": { enabled: true, region: "eu", locale: "fr" },
    });
  });

  it("preserves comments and blank lines in agent.yaml when enabling a new extension", async () => {
    await writeFile(
      path.join(workspaceDir, "agent.yaml"),
      AGENT_WITH_COMMENTS_AND_BLANK_LINES
    );

    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      enabled: true,
    });

    const raw = await readFile(path.join(workspaceDir, "agent.yaml"), "utf8");
    expect(raw).toContain("# keep the sandbox writable for local testing");
    expect(raw).toContain("workspaceWritable: true\n\nsystem_files:");
    expect(AgentYamlConfigSchema.safeParse(yaml.load(raw)).success).toBe(true);
  });

  it("does not clobber other extensions", async () => {
    await updateAgentExtensionConfig(workspaceDir, "telegram", {
      enabled: true,
    });
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      enabled: false,
    });
    expect(await readAgentExtensions()).toEqual({
      telegram: { enabled: true },
      "acme-crm": { enabled: false },
    });
  });

  it("writes secrets as $env:NAME in yaml and the real value into .env", async () => {
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      enabled: true,
      secrets: { apiKey: "sk-super-secret" },
    });

    const envName = secretEnvName("acme-crm", "apiKey");
    const extensions = await readAgentExtensions();
    expect(extensions["acme-crm"]).toEqual({
      enabled: true,
      apiKey: `$env:${envName}`,
    });

    // The concrete value must never appear in agent.yaml.
    const yamlRaw = await readFile(
      path.join(workspaceDir, "agent.yaml"),
      "utf8"
    );
    expect(yamlRaw).not.toContain("sk-super-secret");
    expect(yamlRaw).toContain(`$env:${envName}`);

    // The real value lands in the agent's .env keyed by the sentinel name.
    const envRaw = await readFile(path.join(workspaceDir, ".env"), "utf8");
    expect(envRaw).toContain(`${envName}=sk-super-secret`);
  });

  it("updates an existing secret value in .env in place", async () => {
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      secrets: { apiKey: "first" },
    });
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      secrets: { apiKey: "second" },
    });

    const envName = secretEnvName("acme-crm", "apiKey");
    const envRaw = await readFile(path.join(workspaceDir, ".env"), "utf8");
    const matches = envRaw.match(new RegExp(`^${envName}=`, "gm")) ?? [];
    expect(matches).toHaveLength(1);
    expect(envRaw).toContain(`${envName}=second`);
  });

  it("quotes env values that contain whitespace or special chars", async () => {
    await updateAgentExtensionConfig(workspaceDir, "acme-crm", {
      secrets: { token: "has spaces #hash" },
    });
    const envName = secretEnvName("acme-crm", "token");
    const envRaw = await readFile(path.join(workspaceDir, ".env"), "utf8");
    expect(envRaw).toContain(`${envName}="has spaces #hash"`);
  });

  it("does not write either file when prospective validation rejects missing secrets", async () => {
    const originalYaml = await readFile(
      path.join(workspaceDir, "agent.yaml"),
      "utf8"
    );
    const existingEnv = "UNRELATED=keep-me\n";
    await writeFile(path.join(workspaceDir, ".env"), existingEnv);

    await expect(
      updateAgentExtensionConfig(
        workspaceDir,
        "cloudifi-admin",
        { enabled: true },
        validateCloudifiConfig
      )
    ).rejects.toMatchObject({ fields: ["username", "password"] });

    expect(await readFile(path.join(workspaceDir, "agent.yaml"), "utf8")).toBe(
      originalYaml
    );
    expect(await readFile(path.join(workspaceDir, ".env"), "utf8")).toBe(
      existingEnv
    );
  });

  it("rejects a partial prospective secret config without writing either file", async () => {
    const originalYaml = await readFile(
      path.join(workspaceDir, "agent.yaml"),
      "utf8"
    );
    const existingEnv = "UNRELATED=keep-me\n";
    await writeFile(path.join(workspaceDir, ".env"), existingEnv);

    await expect(
      updateAgentExtensionConfig(
        workspaceDir,
        "cloudifi-admin",
        { enabled: true, secrets: { username: "cloudifi-user" } },
        validateCloudifiConfig
      )
    ).rejects.toMatchObject({ fields: ["password"] });

    expect(await readFile(path.join(workspaceDir, "agent.yaml"), "utf8")).toBe(
      originalYaml
    );
    expect(await readFile(path.join(workspaceDir, ".env"), "utf8")).toBe(
      existingEnv
    );
  });

  it("validates pending secrets before atomically writing their env references", async () => {
    const username = "cloudifi-user";
    const password = "cloudifi-password";
    let validatedEnv: Record<string, string> | undefined;

    await updateAgentExtensionConfig(
      workspaceDir,
      "cloudifi-admin",
      { enabled: true, secrets: { username, password } },
      (nextConfig, pendingEnv) => {
        validateCloudifiConfig(nextConfig, pendingEnv);
        const extension = (
          nextConfig.extensions as Record<string, Record<string, unknown>>
        )["cloudifi-admin"];
        expect(extension).toMatchObject({ enabled: true });
        expect(extension.username).toBe(
          `$env:${secretEnvName("cloudifi-admin", "username")}`
        );
        expect(extension.password).toBe(
          `$env:${secretEnvName("cloudifi-admin", "password")}`
        );
        validatedEnv = pendingEnv;
      }
    );

    expect(validatedEnv).toEqual({
      [secretEnvName("cloudifi-admin", "username")]: username,
      [secretEnvName("cloudifi-admin", "password")]: password,
    });
    const envRaw = await readFile(path.join(workspaceDir, ".env"), "utf8");
    expect(envRaw).toContain(
      `${secretEnvName("cloudifi-admin", "username")}=cloudifi-user`
    );
    expect(envRaw).toContain(
      `${secretEnvName("cloudifi-admin", "password")}=cloudifi-password`
    );
  });
});


describe("updateAgentEnv", () => {
  it("upserts and removes lines, keeps the others, writes 0600 and signals", async () => {
    const envPath = path.join(workspaceDir, ".env");
    await writeFile(envPath, "KEEP=1\nMCP_OLD_CLIENT_SECRET=old\nMCP_GONE_CLIENT_SECRET=x\n");
    const changed = vi.fn();
    const off = onAgentEnvChanged(changed);
    await updateAgentEnv(workspaceDir, {
      set: { MCP_OLD_CLIENT_SECRET: "new value", MCP_NEW_CLIENT_SECRET: "n" },
      remove: ["MCP_GONE_CLIENT_SECRET"],
    });
    off();
    expect(await readFile(envPath, "utf8")).toBe(
      'KEEP=1\nMCP_OLD_CLIENT_SECRET="new value"\nMCP_NEW_CLIENT_SECRET=n\n'
    );
    expect((await stat(envPath)).mode & 0o777).toBe(0o600);
    expect(changed).toHaveBeenCalledWith(workspaceDir);
  });

  it("creates the file when it does not exist", async () => {
    await updateAgentEnv(workspaceDir, { set: { MCP_A_CLIENT_SECRET: "s" } });
    expect(await readFile(path.join(workspaceDir, ".env"), "utf8")).toBe("MCP_A_CLIENT_SECRET=s\n");
  });

  it("refuses newline values and invalid names without touching the file", async () => {
    const envPath = path.join(workspaceDir, ".env");
    await writeFile(envPath, "KEEP=1\n");
    await expect(updateAgentEnv(workspaceDir, { set: { MCP_A: "a\nb" } })).rejects.toThrow(/one line/);
    await expect(updateAgentEnv(workspaceDir, { set: { "1BAD": "a" } })).rejects.toThrow(/Invalid env name/);
    await expect(updateAgentEnv(workspaceDir, { remove: ["A-B"] })).rejects.toThrow(/Invalid env name/);
    expect(await readFile(envPath, "utf8")).toBe("KEEP=1\n");
  });

  it("fails on an unreadable .env instead of overwriting it", async () => {
    const envPath = path.join(workspaceDir, ".env");
    await writeFile(envPath, "KEEP=1\n");
    await chmod(envPath, 0o000);
    try {
      await expect(updateAgentEnv(workspaceDir, { set: { MCP_A_CLIENT_SECRET: "s" } })).rejects.toThrow();
    } finally {
      await chmod(envPath, 0o600);
    }
    expect(await readFile(envPath, "utf8")).toBe("KEEP=1\n");
  });
});
