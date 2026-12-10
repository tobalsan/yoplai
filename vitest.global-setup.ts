import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Gives the whole run an empty home directory. Most tests read the default
 * `~/.yoplai`; on a machine where Yoplai is installed that is the developer's
 * real config, extensions and history, which changes results and gets written to.
 */
export default function setup(): () => void {
  const home = mkdtempSync(path.join(tmpdir(), "yoplai-test-home-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return () => rmSync(home, { recursive: true, force: true });
}
