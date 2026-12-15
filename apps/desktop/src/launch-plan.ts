import path from "node:path";
import { withLegacyEnv } from "@mage/shared/config-path";
import { fileURLToPath } from "node:url";
import type { DevHome } from "./dev-home.js";
import { buildPackagedEnv } from "./packaged-env.js";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export interface ChildLaunch {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Everything the shell needs to start and load the app. */
export interface LaunchPlan {
  children: ChildLaunch[];
  /** URLs that must answer 2xx before the window loads. */
  readyUrls: string[];
  /** URL the main window loads. */
  uiUrl: string;
}

export interface LaunchPorts {
  gatewayPort: number;
  uiPort: number;
  appsPort: number;
}

/** The shell always uses loopback, whatever the home config says. */
const LOOPBACK_HOST = "127.0.0.1";

/**
 * Dev-mode plan: run the gateway and the Vite dev server from repo source.
 * Mirrors scripts/dev.ts. Vite runs as a separate child and the gateway gets
 * MAGE_SKIP_WEB=1, so the UI port is the port chosen by the shell.
 * This is the only module that knows about pnpm, tsx, and Vite.
 */
export function createDevLaunchPlan(
  { gatewayPort, uiPort, appsPort }: LaunchPorts,
  { home, userHome }: DevHome,
  parentEnv: NodeJS.ProcessEnv,
  oauthKeyName?: string,
): LaunchPlan {
  const env: NodeJS.ProcessEnv = { ...parentEnv, HOME: userHome, MAGE_HOME: home };
  delete env.YOPLAI_CONFIG;
  const webEnv = { ...env };
  delete webEnv.OAUTH_ENCRYPTION_KEY;
  if (oauthKeyName) delete webEnv[oauthKeyName];
  const uiUrl = `http://${LOOPBACK_HOST}:${uiPort}`;
  const gatewayNodeOptions = [parentEnv.NODE_OPTIONS, "--conditions=development"]
    .filter(Boolean)
    .join(" ");
  return {
    uiUrl,
    readyUrls: [`http://${LOOPBACK_HOST}:${gatewayPort}/health`, uiUrl],
    children: [
      {
        name: "web",
        command: "pnpm",
        args: ["--filter", "@mage/web", "dev"],
        cwd: REPO_ROOT,
        env: {
          ...webEnv,
          MAGE_DEV: "1",
          MAGE_GATEWAY_PORT: String(gatewayPort),
          MAGE_UI_PORT: String(uiPort),
          MAGE_UI_HOST: LOOPBACK_HOST,
          MAGE_GATEWAY_HOST: LOOPBACK_HOST,
          VITE_MAGE_DEV: "true",
          VITE_MAGE_UI_PORT: String(uiPort),
        },
      },
      {
        name: "gateway",
        command: "pnpm",
        args: [
          "--filter", "@mage/gateway", "exec", "tsx", "src/cli/index.ts",
          "gateway", "--dev", "--host", LOOPBACK_HOST, "--port", String(gatewayPort),
        ],
        cwd: REPO_ROOT,
        env: withLegacyEnv({
          ...env,
          MAGE_SKIP_WEB: "1",
          MAGE_DESKTOP: "1",
          MAGE_DEV: "1",
          MAGE_WORKSPACE_ROOT: REPO_ROOT,
          MAGE_GATEWAY_PORT: String(gatewayPort),
          MAGE_UI_PORT: String(uiPort),
          MAGE_UI_HOST: LOOPBACK_HOST,
          MAGE_GATEWAY_HOST: LOOPBACK_HOST,
          MAGE_APPS_PORT: String(appsPort),
          NODE_OPTIONS: gatewayNodeOptions,
        }),
      },
    ],
  };
}

/** What the packaged plan needs from the running app. */
export interface PackagedContext {
  /** The Electron binary. With ELECTRON_RUN_AS_NODE it runs the gateway as Node. */
  execPath: string;
  /** Contents/Resources of the app. */
  resourcesPath: string;
  home: string;
  /** The PATH from the login shell probe, or the fallback PATH. */
  shellPath: string;
  parentEnv: NodeJS.ProcessEnv;
}

/**
 * Packaged plan: one child. The gateway runs on the bundled runtime, serves the built UI on the UI port,
 * and needs no pnpm, no Vite, and no repo.
 */
export function createPackagedLaunchPlan(ports: LaunchPorts, context: PackagedContext): LaunchPlan {
  const uiUrl = `http://${LOOPBACK_HOST}:${ports.uiPort}`;
  return {
    uiUrl,
    readyUrls: [`http://${LOOPBACK_HOST}:${ports.gatewayPort}/health`, uiUrl],
    children: [
      {
        name: "gateway",
        command: context.execPath,
        args: [
          path.join(context.resourcesPath, "gateway", "dist", "cli", "index.js"),
          "gateway", "--host", LOOPBACK_HOST, "--port", String(ports.gatewayPort),
        ],
        cwd: context.home,
        env: buildPackagedEnv({
          parentEnv: context.parentEnv,
          shellPath: context.shellPath,
          home: context.home,
          ports,
          resourcesPath: context.resourcesPath,
          loopbackHost: LOOPBACK_HOST,
        }),
      },
    ],
  };
}
