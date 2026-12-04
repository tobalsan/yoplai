import fs from "node:fs";
import path from "node:path";
import type { AgentConfig, GatewayConfig } from "@yoplai/shared";
import {
  buildContainerArgs, buildVolumeMounts, CONTAINER_DATA_DIR, CONTAINER_PROJECT_FILES_DIR, getAgentDataDir, getDurableSandboxSnapshotsDir, getSessionUploadsDir,
  type ContainerVolumeMount,
} from "../../agents/container.js";
import { resolveWorkspaceDir } from "../../config/index.js";
import { CONTAINER_FILES_DIR } from "../../media/conversation-files.js";
import { durableStorePath } from "../store-path.js";

type SandboxConfig = Pick<GatewayConfig, "env" | "onecli" | "sandbox">;

export type SandboxScope = {
  conversationFiles: string;
  userId?: string;
  roomFiles?: string;
};

function relativeWithin(root: string, dir: string) {
  const relative = path.relative(root, dir);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative) ? relative : undefined;
}

export function buildDurableSandboxMounts(agent: AgentConfig, config: SandboxConfig, home: string, scope: SandboxScope) {
  if (scope.userId && (scope.userId === "." || scope.userId === ".." || path.basename(scope.userId) !== scope.userId)) {
    throw new Error("Invalid sandbox user ID.");
  }
  const workspace = fs.realpathSync(resolveWorkspaceDir(agent.workspace));
  const homePath = path.resolve(home);
  home = fs.realpathSync(homePath);
  const scopedPath = (source: string) => {
    const relative = relativeWithin(homePath, source) ?? relativeWithin(home, source);
    if (!relative) throw new Error("Sandbox conversation files must be inside the gateway home.");
    return path.join(home, relative);
  };
  const conversationFiles = scopedPath(scope.conversationFiles);
  const roomFiles = scope.roomFiles && scopedPath(scope.roomFiles);
  const agentsDir = path.join(home, "agents");
  const agentDir = path.dirname(getAgentDataDir(home, agent.id));
  const stateDir = fs.existsSync(agentDir) ? fs.realpathSync(agentDir) : agentDir;
  const data = path.join(stateDir, "data");
  const reviewLogs = path.join(data, "human-chat");
  const gatewayDirs = ["sessions", "users", "conversation-files", "media", "ipc", "run", "trash", "backups"];
  if (relativeWithin(workspace, home) !== undefined || relativeWithin(workspace, agentsDir) !== undefined ||
      (relativeWithin(agentsDir, workspace) !== undefined && relativeWithin(stateDir, workspace) === undefined) ||
      gatewayDirs.some((name) => relativeWithin(path.join(home, name), workspace) !== undefined)) {
    throw new Error("Sandbox workspace overlaps gateway state.");
  }
  const mask = path.join(home, "run", "durable-sandbox-mask");
  const masks = [
    path.join(stateDir, path.basename(path.dirname(durableStorePath(home, agent.id)))),
    path.join(stateDir, path.basename(path.dirname(getSessionUploadsDir(home, agent.id, "session")))),
    path.join(workspace, "cron"),
    path.join(workspace, "dreams"),
    reviewLogs,
  ];
  const directories = new Set([data, reviewLogs, mask, conversationFiles, path.join(workspace, "data"), path.join(workspace, "files")]);
  if (masks.some((dir) => relativeWithin(dir, workspace) !== undefined)) {
    throw new Error("Sandbox workspace is inside a masked directory.");
  }
  const mounts = buildVolumeMounts({ ...agent, workspace }, config.sandbox ?? {}, home, undefined, scope.userId, config.onecli, undefined, "durable");
  for (const mount of mounts) {
    if (mount.target === CONTAINER_DATA_DIR && mount.source === getAgentDataDir(home, agent.id)) mount.source = data;
  }
  mounts.push(
    { source: conversationFiles, target: CONTAINER_FILES_DIR, readonly: false },
    { source: mask, target: "/workspace/data/human-chat", readonly: true },
  );
  if (scope.userId) directories.add(path.join(home, "sessions", "users", scope.userId));
  if (roomFiles) {
    directories.add(roomFiles);
    mounts.push({ source: roomFiles, target: CONTAINER_PROJECT_FILES_DIR, readonly: true });
  }
  for (const dir of masks) {
    const relative = relativeWithin(workspace, dir);
    if (!relative) continue;
    const target = path.posix.join("/workspace", relative);
    if (target === "/workspace/data/human-chat") continue;
    directories.add(dir);
    mounts.push({ source: mask, target, readonly: true });
  }
  return { mounts, directories: [...directories] };
}

export function buildDurableSandboxArgs(
  agent: AgentConfig, config: SandboxConfig, home: string, mounts: ContainerVolumeMount[], name?: string,
) {
  return buildContainerArgs(agent, config.sandbox ?? {}, mounts, home, undefined, config.onecli, config.env, undefined, { name });
}

export function prepareDurableSandboxMounts(directories: readonly string[]) {
  for (const dir of directories) {
    let existing = dir;
    while (!fs.existsSync(existing)) existing = path.dirname(existing);
    if (fs.realpathSync(existing) !== existing) throw new Error("Sandbox mount path follows a symlink.");
    fs.mkdirSync(dir, { recursive: true });
    if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error("Sandbox mount requires a directory.");
  }
}

export function snapshotDurableSandboxConfig(home: string, mounts: ContainerVolumeMount[]) {
  if (!mounts.some((mount) => mount.snapshot)) return { mounts, cleanup() {} };
  const root = getDurableSandboxSnapshotsDir(home);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(root, "config-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const captured = mounts.map((mount) => {
      if (!mount.snapshot) return mount;
      const fd = fs.openSync(mount.source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const info = fs.fstatSync(fd);
        if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error("Invalid sandbox config file.");
        // Read from the pinned descriptor. The agent can replace the original
        // directory entry while Docker resolves the private bind source.
        const data = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < data.length) {
          const count = fs.readSync(fd, data, offset, data.length - offset, null);
          if (!count) break;
          offset += count;
        }
        const source = path.join(dir, path.basename(mount.target));
        fs.writeFileSync(source, data.subarray(0, offset), { flag: "wx", mode: info.mode & 0o777 });
        return { ...mount, source };
      } finally { fs.closeSync(fd); }
    });
    return { mounts: captured, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
