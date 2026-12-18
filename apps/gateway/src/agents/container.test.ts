import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

import { execFileSync } from "node:child_process";
import {
  AgentConfigSchema,
  GlobalSandboxConfigSchema,
  type MountAllowlist,
} from "@mage/shared";
import {
  buildContainerArgs,
  buildVolumeMounts,
  cleanupOrphanContainers,
  cleanupOrphanIpcNamespaces,
  ensureAgentImage,
  filterSecretEnvVars,
  getAgentImageHash,
  getAgentDataDir,
  getRunIpcDir,
  getSessionUploadsDir,
  getGatewaySocketDir,
  validateMount,
  type ContainerVolumeMount,
} from "./container.js";

const tempDirs: string[] = [];

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mage-container-"));
  tempDirs.push(dir);
  return dir;
}

function argValues(args: string[], flag: string): string[] {
  return args
    .map((arg, index) => (arg === flag ? args[index + 1] : undefined))
    .filter((arg): arg is string => Boolean(arg));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(execFileSync).mockReset();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function imageBuildContext(): string {
  const root = tmpDir();
  for (const file of [
    "container/agent-runner/Dockerfile",
    "container/agent-runner/playwright-cli.json",
    "container/agent-runner/dist/index.js",
    "packages/shared/dist/index.js",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "container/agent-runner/package.json",
    "packages/shared/package.json",
  ]) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file);
  }
  return root;
}

describe("ensureAgentImage", () => {
  it("hashes the Docker build inputs deterministically", () => {
    const root = imageBuildContext();
    const first = getAgentImageHash(root);

    expect(getAgentImageHash(root)).toBe(first);
    fs.writeFileSync(
      path.join(root, "container/agent-runner/dist/index.js"),
      "changed"
    );
    expect(getAgentImageHash(root)).not.toBe(first);
  });

  it("changes the image hash when browser launch defaults change", () => {
    const root = imageBuildContext();
    const first = getAgentImageHash(root);
    expect(first).not.toBeNull();
    fs.writeFileSync(
      path.join(root, "container/agent-runner/playwright-cli.json"),
      JSON.stringify({ timeouts: { navigation: 5000 } })
    );
    expect(getAgentImageHash(root)).not.toBe(first);
  });

  it("rebuilds a stale default image with its content hash label", () => {
    const root = imageBuildContext();
    vi.mocked(execFileSync).mockImplementation((_command, args) => {
      if (args?.[0] === "image" && args[2] !== "--format") return "" as never;
      if (args?.[0] === "image") return "old-hash" as never;
      return "" as never;
    });

    ensureAgentImage("mage-agent:latest", root);

    const build = vi
      .mocked(execFileSync)
      .mock.calls.find(
        ([command, args]) => command === "docker" && args?.[0] === "build"
      );
    expect(build?.[1]).toEqual(
      expect.arrayContaining([
        "--label",
        `mage.agent-runner.hash=${getAgentImageHash(root)}`,
      ])
    );
  });

  it("does not rebuild when the default image hash matches", () => {
    const root = imageBuildContext();
    const hash = getAgentImageHash(root)!;
    vi.mocked(execFileSync).mockImplementation((_command, args) => {
      if (args?.[0] === "image" && args[2] !== "--format") return "" as never;
      if (args?.[0] === "image") return hash as never;
      return "" as never;
    });

    ensureAgentImage("mage-agent:latest", root);

    expect(vi.mocked(execFileSync)).not.toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["build"]),
      expect.anything()
    );
  });

  it("does not hash-check an operator-supplied image", () => {
    vi.mocked(execFileSync).mockReturnValue("" as never);

    ensureAgentImage("operator-image:latest");

    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(1);
  });

  it("warns and skips freshness checks when build output is missing", () => {
    const root = tmpDir();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(execFileSync).mockReturnValue("" as never);

    ensureAgentImage("mage-agent:latest", root);

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("build output is missing")
    );
    expect(vi.mocked(execFileSync)).not.toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["build"]),
      expect.anything()
    );
  });
});

describe("buildVolumeMounts", () => {
  it("builds standard, user, onecli, env shadow, and custom mounts", () => {
    const root = tmpDir();
    const workspace = path.join(root, "agents", "cloud");
    const shared = path.join(root, "shared");
    const homeDir = path.join(root, "mage");
    const custom = path.join(root, "docs");
    const caPath = path.join(root, "onecli-ca.pem");

    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(shared, { recursive: true });
    fs.mkdirSync(custom, { recursive: true });
    fs.writeFileSync(path.join(workspace, ".env"), "SECRET=1");
    fs.writeFileSync(caPath, "cert");

    const agent = AgentConfigSchema.parse({
      id: "cloud",
      name: "Cloud",
      workspace,
      model: { provider: "anthropic", model: "claude" },
      sandbox: {
        mounts: [{ host: custom, container: "/docs", readonly: false }],
      },
    });
    const globalSandbox = GlobalSandboxConfigSchema.parse({
      sharedDir: shared,
      mountAllowlist: { allowedRoots: [root] },
    });
    const onecliConfig = {
      enabled: true,
      mode: "proxy" as const,
      gatewayUrl: "http://onecli:4141",
      ca: { source: "file" as const, path: caPath },
    };

    const ipcDir = getRunIpcDir(homeDir, "cloud", "session-1", "run-1");
    const mounts = buildVolumeMounts(
      agent,
      globalSandbox,
      homeDir,
      ipcDir,
      "user-1",
      onecliConfig
    );

    expect(mounts).toEqual(
      expect.arrayContaining<ContainerVolumeMount>([
        { source: workspace, target: "/workspace", readonly: true },
        {
          source: getAgentDataDir(homeDir, "cloud"),
          target: "/workspace/data",
          readonly: false,
        },
        { source: shared, target: "/shared", readonly: false },
        {
          source: path.join(homeDir, "sessions", "users", "user-1"),
          target: "/users/user-1",
          readonly: false,
        },
        {
          source: path.join(homeDir, "sessions", "cloud"),
          target: "/sessions",
          readonly: false,
        },
        {
          source: ipcDir,
          target: "/workspace/ipc",
          readonly: false,
        },
        {
          source: caPath,
          target: "/usr/local/share/ca-certificates/onecli-ca.pem",
          readonly: true,
        },
        { source: "/dev/null", target: "/workspace/.env", readonly: true },
        { source: custom, target: "/docs", readonly: false },
      ])
    );
  });

  it("uses a writable workspace mount when configured", () => {
    const root = tmpDir();
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace, { recursive: true });

    const agent = AgentConfigSchema.parse({
      id: "agent",
      name: "Agent",
      workspace,
      model: { provider: "anthropic", model: "claude" },
      sandbox: { workspaceWritable: true },
    });
    const mounts = buildVolumeMounts(
      agent,
      {},
      path.join(root, "mage"),
      path.join(root, "mage", "ipc", "agent", "session-1-run-1")
    );

    expect(mounts[0]).toEqual({
      source: workspace,
      target: "/workspace",
      readonly: false,
    });
  });

  it("keeps agent configuration and creator ownership read-only in a writable workspace", () => {
    const root = tmpDir();
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), "rules");
    fs.writeFileSync(path.join(workspace, "agent.yaml"), "id: agent");

    const build = (workspaceWritable: boolean) =>
      buildVolumeMounts(
        AgentConfigSchema.parse({
          id: "agent",
          name: "Agent",
          workspace,
          model: { provider: "anthropic", model: "claude" },
          sandbox: { workspaceWritable },
        }),
        {},
        path.join(root, "mage"),
        path.join(root, "mage", "ipc", "agent", "session-1-run-1")
      );

    expect(build(true).some((mount) => mount.target === "/workspace/mcp.json")).toBe(false);
    expect(build(true).some((mount) => mount.target === "/workspace/.created-by.json")).toBe(false);
    fs.writeFileSync(path.join(workspace, ".created-by.json"), '{"userId":"mira"}');
    fs.writeFileSync(path.join(workspace, "mcp.json"), '{"mcpServers":{}}');

    expect(build(true)).toEqual(
      expect.arrayContaining([
        {
          source: path.join(workspace, "AGENTS.md"),
          target: "/workspace/AGENTS.md",
          readonly: true,
        },
        {
          source: path.join(workspace, "agent.yaml"),
          target: "/workspace/agent.yaml",
          readonly: true,
        },
        {
          source: path.join(workspace, ".created-by.json"),
          target: "/workspace/.created-by.json",
          readonly: true,
        },
        {
          source: path.join(workspace, "mcp.json"),
          target: "/workspace/mcp.json",
          readonly: true,
        },
      ])
    );
    expect(
      build(false).some((mount) => mount.target === "/workspace/AGENTS.md")
    ).toBe(false);
  });

  it("mounts models.json and models-store.json read-only when present", () => {
    const root = tmpDir();
    const workspace = path.join(root, "workspace");
    const homeDir = path.join(root, "mage");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(homeDir, "models.json"), "{}");
    fs.writeFileSync(path.join(homeDir, "models-store.json"), "{}");

    const agent = AgentConfigSchema.parse({
      id: "agent",
      name: "Agent",
      workspace,
      model: { provider: "anthropic", model: "claude" },
    });

    const mounts = buildVolumeMounts(
      agent,
      {},
      homeDir,
      getRunIpcDir(homeDir, "agent", "session-1", "run-1")
    );

    expect(mounts).toEqual(
      expect.arrayContaining<ContainerVolumeMount>([
        {
          source: path.join(homeDir, "models.json"),
          target: "/sessions/models.json",
          readonly: true,
        },
        {
          source: path.join(homeDir, "models-store.json"),
          target: "/sessions/models-store.json",
          readonly: true,
        },
      ])
    );
  });

  it("adds a read-only uploads mount for a session", () => {
    const root = tmpDir();
    const workspace = path.join(root, "workspace");
    const homeDir = path.join(root, "mage");
    fs.mkdirSync(workspace, { recursive: true });

    const agent = AgentConfigSchema.parse({
      id: "agent",
      name: "Agent",
      workspace,
      model: { provider: "anthropic", model: "claude" },
    });

    const mounts = buildVolumeMounts(
      agent,
      {},
      homeDir,
      getRunIpcDir(homeDir, "agent", "session-1", "run-1"),
      undefined,
      undefined,
      "session-1"
    );

    expect(mounts).toEqual(
      expect.arrayContaining<ContainerVolumeMount>([
        {
          source: getSessionUploadsDir(homeDir, "agent", "session-1"),
          target: "/workspace/uploads",
          readonly: true,
        },
      ])
    );
    expect(
      fs.existsSync(getSessionUploadsDir(homeDir, "agent", "session-1"))
    ).toBe(true);
  });
});

describe("filterSecretEnvVars", () => {
  it("filters secret keys and logs a warning for each", () => {
    const warn = vi.fn();

    const env = filterSecretEnvVars(
      {
        API_KEY: "safe-looking",
        SECRET_TOKEN: "value",
        ACCESS_KEY_ID: "abc",
        NODE_ENV: "production",
      },
      warn
    );

    expect(env).toEqual({ NODE_ENV: "production" });
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0][0]).toContain("API_KEY");
    expect(warn.mock.calls[1][0]).toContain("SECRET_TOKEN");
    expect(warn.mock.calls[2][0]).toContain("ACCESS_KEY_ID");
  });

  it("passes through safe keys", () => {
    const warn = vi.fn();

    const env = filterSecretEnvVars(
      {
        NODE_ENV: "production",
        DEBUG: "1",
        CUSTOM_VAR: "value",
      },
      warn
    );

    expect(env).toEqual({
      NODE_ENV: "production",
      DEBUG: "1",
      CUSTOM_VAR: "value",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("filters values that look like secrets even when key looks innocent", () => {
    const warn = vi.fn();

    const env = filterSecretEnvVars(
      {
        CUSTOM_VAR: "sk-live-1234567890",
        PLAINTEXT: "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=",
        SAFE_FLAG: "true",
      },
      warn
    );

    expect(env).toEqual({ SAFE_FLAG: "true" });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain("CUSTOM_VAR");
    expect(warn.mock.calls[1][0]).toContain("PLAINTEXT");
  });

  it("returns empty record for undefined or empty env", () => {
    const warn = vi.fn();

    expect(filterSecretEnvVars(undefined, warn)).toEqual({});
    expect(filterSecretEnvVars({}, warn)).toEqual({});
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("buildContainerArgs", () => {
  it("builds docker run args with mounts, resources, network, and env", () => {
    const agent = AgentConfigSchema.parse({
      id: "cloud",
      name: "Cloud",
      workspace: "/workspace",
      model: { provider: "anthropic", model: "claude" },
      sandbox: {
        image: "custom-agent:latest",
        network: "custom-net",
        memory: "4g",
        cpus: 2,
        env: { CUSTOM_VAR: "value" },
      },
    });
    const globalSandbox = GlobalSandboxConfigSchema.parse({
      network: { name: "mage-agents" },
    });
    const onecliConfig = {
      enabled: true,
      mode: "proxy" as const,
      gatewayUrl: "http://onecli:4141",
    };
    const mounts: ContainerVolumeMount[] = [
      { source: "/host/workspace", target: "/workspace", readonly: true },
      { source: "/host/shared", target: "/shared", readonly: false },
    ];

    const args = buildContainerArgs(
      agent,
      globalSandbox,
      mounts,
      "/mage",
      "user-1",
      onecliConfig
    );

    expect(args.slice(0, 3)).toEqual(["run", "-i", "--rm"]);
    expect(argValues(args, "--name")).toEqual([
      expect.stringMatching(
        /^mage-agent-cloud-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      ),
    ]);
    expect(argValues(args, "--memory")).toEqual(["4g"]);
    expect(argValues(args, "--cpus")).toEqual(["2"]);
    expect(argValues(args, "--network")).toEqual(["custom-net"]);
    expect(argValues(args, "--mount")).toEqual([
      "type=bind,source=/host/workspace,target=/workspace,readonly",
      "type=bind,source=/host/shared,target=/shared",
    ]);
    expect(argValues(args, "--env")).toEqual(
      expect.arrayContaining([
        "NODE_TLS_REJECT_UNAUTHORIZED=0",
        "GATEWAY_URL=http://gateway:4000",
        "ONECLI_URL=http://onecli:4141",
        "HTTP_PROXY=http://onecli:4141",
        "HTTPS_PROXY=http://onecli:4141",
        "NO_PROXY=gateway,host.docker.internal,localhost,127.0.0.1",
        "CUSTOM_VAR=value",
      ])
    );
    expect(args.at(-1)).toBe("custom-agent:latest");
  });

  it("includes safe top-level config env in the container", () => {
    vi.spyOn(Date, "now").mockReturnValue(123456);

    const agent = AgentConfigSchema.parse({
      id: "cloud",
      name: "Cloud",
      workspace: "/workspace",
      model: { provider: "anthropic", model: "claude" },
      sandbox: {
        env: {
          SHARED_FLAG: "agent-override",
          AGENT_ONLY: "set",
        },
      },
    });

    const args = buildContainerArgs(
      agent,
      {},
      [],
      "/mage",
      undefined,
      undefined,
      {
        SHARED_FLAG: "global",
        GLOBAL_ONLY: "set",
        SECRET_TOKEN: "should-not-pass",
      }
    );

    expect(argValues(args, "--env")).toEqual(
      expect.arrayContaining([
        "GATEWAY_URL=http://gateway:4000",
        "GLOBAL_ONLY=set",
        "SHARED_FLAG=agent-override",
        "AGENT_ONLY=set",
      ])
    );
    expect(argValues(args, "--env")).not.toContain(
      "SECRET_TOKEN=should-not-pass"
    );
  });

  it("does not pass MAGE_HOME or per-agent .env secrets into sandbox env", () => {
    const root = tmpDir();
    const homeDir = path.join(root, "mage");
    const workspace = path.join(root, "agents", "cloud");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".env"), "GLOBAL_SECRET=home-secret\n");
    fs.writeFileSync(
      path.join(workspace, ".env"),
      "SLACK_TOKEN=agent-secret\n"
    );

    const agent = AgentConfigSchema.parse({
      id: "cloud",
      name: "Cloud",
      workspace,
      model: { provider: "anthropic", model: "claude" },
      sandbox: {},
    });
    const mounts = buildVolumeMounts(
      agent,
      {},
      homeDir,
      getRunIpcDir(homeDir, "cloud", "session-1", "run-1")
    );
    const args = buildContainerArgs(
      agent,
      {},
      mounts,
      homeDir,
      undefined,
      undefined,
      {
        SAFE_FLAG: "visible",
        GLOBAL_SECRET: "config-secret",
      }
    );

    expect(mounts).toEqual(
      expect.arrayContaining<ContainerVolumeMount>([
        { source: "/dev/null", target: "/workspace/.env", readonly: true },
      ])
    );
    expect(argValues(args, "--env")).toEqual(
      expect.arrayContaining([
        "GATEWAY_URL=http://gateway:4000",
        "SAFE_FLAG=visible",
      ])
    );
    expect(argValues(args, "--env")).not.toContain("SLACK_TOKEN=agent-secret");
    expect(argValues(args, "--env")).not.toContain("GLOBAL_SECRET=home-secret");
    expect(argValues(args, "--env")).not.toContain(
      "GLOBAL_SECRET=config-secret"
    );
  });

  it("omits onecli env when onecli config is absent", () => {
    vi.spyOn(Date, "now").mockReturnValue(123456);

    const agent = AgentConfigSchema.parse({
      id: "cloud",
      name: "Cloud",
      workspace: "/workspace",
      model: { provider: "anthropic", model: "claude" },
      sandbox: {},
    });

    const args = buildContainerArgs(agent, {}, [], "/mage");

    expect(argValues(args, "--env")).toEqual([
      "GATEWAY_URL=http://gateway:4000",
    ]);
  });

  describe("container user", () => {
    const agent = AgentConfigSchema.parse({
      id: "cloud",
      name: "Cloud",
      workspace: "/workspace",
      model: { provider: "anthropic", model: "claude" },
      sandbox: {},
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("defaults to the gateway process uid:gid", () => {
      vi.stubEnv("MAGE_CONTAINER_USER", "");
      vi.stubEnv("YOPLAI_CONTAINER_USER", "");
      vi.spyOn(process as Required<NodeJS.Process>, "getuid").mockReturnValue(
        1234
      );
      vi.spyOn(process as Required<NodeJS.Process>, "getgid").mockReturnValue(
        5678
      );

      const args = buildContainerArgs(agent, {}, [], "/mage");

      expect(argValues(args, "--user")).toEqual(["1234:5678"]);
    });

    it("uses MAGE_CONTAINER_USER when set, for rootless Docker", () => {
      vi.stubEnv("MAGE_CONTAINER_USER", "0:0");
      vi.spyOn(process as Required<NodeJS.Process>, "getuid").mockReturnValue(
        1234
      );
      vi.spyOn(process as Required<NodeJS.Process>, "getgid").mockReturnValue(
        5678
      );

      const args = buildContainerArgs(agent, {}, [], "/mage");

      expect(argValues(args, "--user")).toEqual(["0:0"]);
    });
  });
});

describe("validateMount", () => {
  const allowlist: MountAllowlist = {
    allowedRoots: [path.join(os.tmpdir(), "allowed-root")],
    blockedPatterns: [".ssh", ".aws", ".env"],
  };

  it("accepts allowed absolute mount paths", () => {
    expect(() =>
      validateMount(
        {
          host: path.join(allowlist.allowedRoots[0], "docs"),
          container: "/docs",
          readonly: true,
        },
        allowlist
      )
    ).not.toThrow();
  });

  it("rejects host paths outside the allowlist", () => {
    expect(() =>
      validateMount(
        { host: "/etc/passwd", container: "/passwd", readonly: true },
        allowlist
      )
    ).toThrow(/not allowed/);
  });

  it("rejects symlinks that escape the allowlist", () => {
    const root = tmpDir();
    const allowedRoot = path.join(root, "allowed");
    const outsideRoot = path.join(root, "outside");
    const outsidePath = path.join(outsideRoot, "secret");
    const symlinkPath = path.join(allowedRoot, "link");

    fs.mkdirSync(allowedRoot, { recursive: true });
    fs.mkdirSync(outsidePath, { recursive: true });
    fs.symlinkSync(outsidePath, symlinkPath);

    expect(() =>
      validateMount(
        { host: symlinkPath, container: "/docs", readonly: true },
        { ...allowlist, allowedRoots: [allowedRoot] }
      )
    ).toThrow(/not allowed/);
  });

  it.each([".ssh", ".aws", ".env"])(
    "rejects blocked host path pattern %s",
    (pattern) => {
      expect(() =>
        validateMount(
          {
            host: path.join(allowlist.allowedRoots[0], pattern, "data"),
            container: "/data",
            readonly: true,
          },
          allowlist
        )
      ).toThrow(/blocked pattern/);
    }
  );

  it("rejects path traversal in container paths", () => {
    expect(() =>
      validateMount(
        {
          host: path.join(allowlist.allowedRoots[0], "docs"),
          container: "/docs/../secrets",
          readonly: true,
        },
        allowlist
      )
    ).toThrow(/path traversal/);
  });

  it("rejects non-absolute container paths", () => {
    expect(() =>
      validateMount(
        {
          host: path.join(allowlist.allowedRoots[0], "docs"),
          container: "docs",
          readonly: true,
        },
        allowlist
      )
    ).toThrow(/absolute/);
  });
});

describe("cleanupOrphanIpcNamespaces", () => {
  it("drops per-run namespaces left behind by a crashed gateway", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mage-ipc-sweep-"));
    const stale = getRunIpcDir(home, "cloud", "session-1", "run-1");
    const legacy = path.join(home, "ipc", "cloud", "input");
    fs.mkdirSync(path.join(stale, "input"), { recursive: true });
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "1-old.json"), "{}");

    cleanupOrphanIpcNamespaces(home);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.readdirSync(path.join(home, "ipc"))).toEqual([]);

    fs.rmSync(home, { recursive: true, force: true });
  });

  it("is a no-op when no namespace has ever been claimed", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mage-ipc-sweep-"));
    expect(() => cleanupOrphanIpcNamespaces(home)).not.toThrow();
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe("gateway socket transport", () => {
  function socketAgent(workspace: string) {
    return AgentConfigSchema.parse({
      id: "agent",
      name: "Agent",
      workspace,
      model: { provider: "anthropic", model: "claude" },
      sandbox: { enabled: true },
    });
  }

  it("mounts the socket directory read-only when the transport is socket", () => {
    const root = tmpDir();
    const workspace = path.join(root, "workspace");
    const homeDir = path.join(root, "mage");
    fs.mkdirSync(workspace, { recursive: true });

    const mounts = buildVolumeMounts(
      socketAgent(workspace),
      GlobalSandboxConfigSchema.parse({ gatewayTransport: "socket" }),
      homeDir,
      getRunIpcDir(homeDir, "agent", "session-1", "run-1")
    );

    const socketDir = getGatewaySocketDir(homeDir);
    expect(mounts).toContainEqual({
      source: socketDir,
      target: "/run/mage",
      readonly: true,
    });
    expect(fs.statSync(socketDir).isDirectory()).toBe(true);
  });

  it("adds no socket mount with the default http transport", () => {
    const root = tmpDir();
    const workspace = path.join(root, "workspace");
    const homeDir = path.join(root, "mage");
    fs.mkdirSync(workspace, { recursive: true });

    const mounts = buildVolumeMounts(
      socketAgent(workspace),
      {},
      homeDir,
      getRunIpcDir(homeDir, "agent", "session-1", "run-1")
    );

    expect(mounts.map((mount) => mount.target)).not.toContain("/run/mage");
  });
});

describe("cleanupOrphanContainers", () => {
  it("limits both Docker calls to five seconds", () => {
    vi.mocked(execFileSync).mockReturnValueOnce("fixture-container\n" as never);

    cleanupOrphanContainers(tmpDir());

    expect(execFileSync).toHaveBeenNthCalledWith(1, "docker", expect.arrayContaining(["ps"]),
      expect.objectContaining({ timeout: 5000 }));
    expect(execFileSync).toHaveBeenNthCalledWith(2, "docker", ["rm", "-f", "fixture-container"],
      expect.objectContaining({ timeout: 5000 }));
  });

  function fakeDocker(containers: { id: string; labels: string[]; name: string }[]) {
    const removed: string[] = [];
    const queries: string[][] = [];
    vi.mocked(execFileSync).mockImplementation(((_command: string, args: string[]) => {
      if (args[0] === "ps") {
        queries.push(args);
        const filters = args.flatMap((a, i) => (args[i - 1] === "--filter" ? [a] : []));
        return containers
          .filter((c) => {
            const names = filters.filter((f) => f.startsWith("name="));
            const labels = filters.filter((f) => f.startsWith("label="));
            return (!names.length || names.some((f) => c.name.includes(f.slice("name=".length)))) &&
              labels.every((f) => c.labels.includes(f.slice("label=".length)));
          })
          .map((c) => c.id)
          .join("\n");
      }
      if (args[0] === "rm") removed.push(...args.slice(2));
      return "";
    }) as never);
    return { removed, queries };
  }

  function agentArgs(home: string): string[] {
    const agent = AgentConfigSchema.parse({
      id: "cloud",
      name: "Cloud",
      workspace: "/tmp/w",
      model: { provider: "anthropic", model: "x" },
    });
    return buildContainerArgs(agent, {} as never, [], home, "u");
  }

  it("labels agent containers and removes only those of the cleaned home", () => {
    const homeA = tmpDir();
    const homeB = tmpDir();
    const alias = path.join(tmpDir(), "alias");
    fs.symlinkSync(homeA, alias);
    const labelOf = (home: string) => argValues(agentArgs(home), "--label")[0];
    expect(labelOf(homeA)).toMatch(/^mage\.agent\.home=[0-9a-f]{64}$/);
    expect(labelOf(homeA)).not.toBe(labelOf(homeB));

    const docker = fakeDocker([
      { id: "a1", name: "mage-agent-x", labels: [labelOf(homeA)] },
      { id: "a2", name: "mage-agent-y", labels: [labelOf(homeA)] },
      { id: "b1", name: "mage-agent-z", labels: [labelOf(homeB)] },
      { id: "legacy", name: "mage-agent-old", labels: [] },
    ]);

    cleanupOrphanContainers(alias);
    expect(docker.removed).toEqual(["a1", "a2"]);

    cleanupOrphanContainers(homeB);
    expect(docker.removed).toEqual(["a1", "a2", "b1"]);
    expect(docker.queries.flat()).not.toContain("name=mage-agent-");
  });
});
