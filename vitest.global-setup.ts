import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

/**
 * Gives the whole run an empty home directory. Most tests read the default
 * `~/.yoplai`; on a machine where Yoplai is installed that is the developer's
 * real config, extensions and history, which changes results and gets written to.
 */
export default function setup(): () => void {
  return isolateHome();
}

/**
 * With `keepDockerConfig`, the Docker CLI keeps the configuration directory it had before the move
 * (`DOCKER_CONFIG`, else the caller's `~/.docker`), so a suite that runs `docker` after a build step
 * reaches the same daemon and context as that build.
 */
export function isolateHome(options: { keepDockerConfig?: boolean } = {}): () => void {
  const home = mkdtempSync(path.join(tmpdir(), "yoplai-test-home-"));
  if (options.keepDockerConfig && !process.env.DOCKER_CONFIG) {
    process.env.DOCKER_CONFIG = path.join(homedir(), ".docker");
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return () => rmSync(home, { recursive: true, force: true });
}
