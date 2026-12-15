import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGrokUsage } from "./grok-cli-usage.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-usage-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A fake `grok` that records its arguments and runs `body`. */
function fakeGrok(body: string): string {
  const file = path.join(dir, "grok");
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s ' "$@" > "${dir}/args"\n${body}\n`, { mode: 0o755 });
  return file;
}
const signal = () => new AbortController().signal;

describe.skipIf(process.platform === "win32")("runGrokUsage", () => {
  it("runs `grok usage --json` and returns the parsed report", async () => {
    const binary = fakeGrok(`echo '{"status":"ok","usedPercent":6.6}'`);
    await expect(runGrokUsage(binary, signal())).resolves.toEqual({ status: "ok", usedPercent: 6.6 });
    expect(fs.readFileSync(path.join(dir, "args"), "utf8")).toBe("usage --json ");
  });

  it("rejects a non-zero exit without keeping the CLI's error text", async () => {
    const binary = fakeGrok(`echo "Error: Not signed in. secret-ish" >&2; exit 1`);
    await expect(runGrokUsage(binary, signal())).rejects.toThrow(/^cli_error$/);
  });

  it("rejects output that is not JSON", async () => {
    await expect(runGrokUsage(fakeGrok("echo Plan: Premium"), signal())).rejects.toThrow(/^not_json$/);
  });

  it("rejects output over 64 KB", async () => {
    const binary = fakeGrok(`head -c 70000 /dev/zero | tr '\\0' 'a'`);
    await expect(runGrokUsage(binary, signal())).rejects.toThrow(/^too_large$/);
  });

  it("rejects a missing binary", async () => {
    await expect(runGrokUsage(path.join(dir, "missing"), signal())).rejects.toThrow(/^cli_error$/);
  });

  it("stops a hung CLI on abort", async () => {
    const controller = new AbortController();
    const run = runGrokUsage(fakeGrok("sleep 30"), controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(run).rejects.toThrow();
  });

  it("kills a CLI that ignores SIGTERM after the grace period", async () => {
    const pidFile = path.join(dir, "pid");
    const binary = fakeGrok(`trap '' TERM\necho $$ > "${pidFile}"\nwhile :; do sleep 0.1; done`);
    const controller = new AbortController();
    const run = runGrokUsage(binary, controller.signal);
    while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, "utf8").trim()) await new Promise((r) => setTimeout(r, 20));
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    controller.abort();
    await expect(run).rejects.toThrow(/^aborted$/);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true); // SIGTERM was ignored
    const deadline = Date.now() + 5_000;
    while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(alive()).toBe(false);
  }, 10_000);

  it("rejects at once when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runGrokUsage(fakeGrok("echo {}"), controller.signal)).rejects.toThrow(/^aborted$/);
  });
});
