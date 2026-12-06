import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { getExtensionRuntime } from "../extensions/registry.js";
import { writeJsonAtomic } from "../util/atomic-write.js";

/** CLI runtime extensions onboarding can install. The catalog id equals the runtime id. */
export const CLI_RUNTIMES = [
  { id: "codex", name: "Codex CLI", command: "codex" },
  { id: "claude-code", name: "Claude Code", command: "claude" },
  { id: "opencode", name: "OpenCode CLI", command: "opencode" },
  { id: "pi-cli", name: "Pi CLI", command: "pi" },
  { id: "grok", name: "Grok", command: "grok" },
  { id: "antigravity", name: "Antigravity", command: "agy" },
] as const;
export type CliRuntimeId = typeof CLI_RUNTIMES[number]["id"];
export const cliRuntimeById = (id: string) => CLI_RUNTIMES.find((runtime) => runtime.id === id);

const run = promisify(execFile);
const probes = new Map<string, Promise<{ detected: boolean; version?: string }>>();

/** The CLI is on the PATH when `<command> --version` exits 0; some CLIs print the version on stderr. */
function probe(command: string) {
  let pending = probes.get(command);
  if (!pending) {
    pending = run(command, ["--version"], { timeout: 700, killSignal: "SIGKILL", maxBuffer: 4096 }).then(
      ({ stdout, stderr }) => {
        const version = `${stdout}\n${stderr}`.match(/\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/)?.[1];
        return { detected: true, ...(version && { version }) };
      },
      () => ({ detected: false }),
    );
    probes.set(command, pending);
  }
  return pending;
}

/** Runtimes the user switched off in onboarding. They stay installed but leave the pickers. */
export function createHiddenRuntimes(home: string) {
  const file = path.join(home, "desktop-hidden-runtimes.json");
  let pending = Promise.resolve();
  let loaded: Promise<Set<string>> | undefined;
  // Read the file once per instance; a new instance (a restart) reads it again.
  const load = () => loaded ??= fs.readFile(file, "utf8").then(
    (text) => {
      const data: unknown = JSON.parse(text);
      return new Set(Array.isArray(data) ? data.filter((id): id is string => typeof id === "string") : []);
    },
    () => new Set<string>(),
  );
  return {
    ids: (): Promise<ReadonlySet<string>> => load(),
    set(id: string, hidden: boolean) {
      const write = pending.then(async () => {
        const current = await load();
        if (hidden === current.has(id)) return;
        // Persist a copy first: a failed write must not change what a retry sees.
        const next = new Set(current);
        if (hidden) next.add(id);
        else next.delete(id);
        await writeJsonAtomic(file, [...next]);
        current.clear();
        for (const value of next) current.add(value);
      });
      pending = write.catch(() => undefined);
      return write;
    },
  };
}

export async function readCliRuntimeStatuses(hidden: ReadonlySet<string>) {
  const registered = getExtensionRuntime().getAgentRuntimes();
  return Promise.all(CLI_RUNTIMES.map(async ({ id, name, command }) => {
    const { detected, version } = await probe(command);
    const installed = registered.has(id);
    return { id, name, detected, installed, enabled: installed && !hidden.has(id), ...(version && { version }) };
  }));
}
