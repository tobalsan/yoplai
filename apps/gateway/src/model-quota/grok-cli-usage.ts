import { spawn } from "node:child_process";
import os from "node:os";

const MAX_OUTPUT_BYTES = 64 * 1024;
/** How long a CLI gets to exit after SIGTERM before it is killed outright. */
const KILL_GRACE_MS = 2_000;

/**
 * Runs `grok usage --json` and returns its parsed output. The CLI reads its own login, so
 * this works for every sign-in (xAI or Cursor) without Yoplai touching the key. Rejects on
 * a non-zero exit, oversized or non-JSON output, or abort; the CLI's stderr is never kept.
 * A CLI that is stopped early gets SIGTERM, then SIGKILL if it is still running.
 */
export function runGrokUsage(binary: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const child = spawn(binary, ["usage", "--json"], {
      cwd: os.homedir(),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let exited = false;
    const onAbort = () => fail("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    function fail(reason: string) {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (!exited) {
        child.kill("SIGTERM");
        const force = setTimeout(() => {
          if (!exited) child.kill("SIGKILL");
        }, KILL_GRACE_MS);
        force.unref?.();
        child.once("exit", () => clearTimeout(force));
      }
      reject(new Error(reason));
    }
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) return fail("too_large");
      chunks.push(chunk);
    });
    child.on("exit", () => {
      exited = true;
    });
    child.on("error", () => {
      // A spawn failure leaves no process to kill.
      exited = child.pid === undefined || exited;
      fail("cli_error");
    });
    child.on("close", (code) => {
      exited = true;
      if (settled) return;
      if (code !== 0) return fail("cli_error");
      settled = true;
      signal.removeEventListener("abort", onAbort);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("not_json"));
      }
    });
  });
}
