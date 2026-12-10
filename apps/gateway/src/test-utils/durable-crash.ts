import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

const entry = fileURLToPath(new URL("./durable-crash-child.ts", import.meta.url));

export async function crashFixture(multiUser = false) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-durable-crash-"));
  const children = new Map<ChildProcess, Promise<unknown[]>>();

  async function kill(child: ChildProcess) {
    const exit = children.get(child);
    children.delete(child);
    if (!exit) throw new Error("Unknown gateway child.");
    child.kill("SIGKILL");
    return exit;
  }

  return {
    home,
    async start(phase: "stream" | "tool" | "stop" | "tool-pair" | "resume" | "settled" | "pi-no-output" | "runtime-hold" | "runtime-hold-switch" | "runtime-resume" | "pi-after-runtime" | "sandbox-tool" | "sandbox-resume", activeAgent?: string) {
      const args = ["--import", "tsx", "--conditions=development", entry, phase, multiUser ? "multi-user" : "single-user"];
      if (activeAgent) args.push(activeAgent);
      const child = spawn(process.execPath, args, {
        env: { ...process.env, YOPLAI_HOME: home },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      const exit = once(child, "exit");
      children.set(child, exit);
      let stderr = "";
      child.stderr?.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
      const [port] = await Promise.race([
        once(child, "message", { signal: AbortSignal.timeout(15_000) }),
        exit.then(([code, signal]) => { throw new Error("Gateway child exited (" + (signal ?? code) + "): " + stderr); }),
      ]);
      if (typeof port !== "number") throw new Error("Gateway child did not report its port.");
      const base = "http://127.0.0.1:" + port;
      return {
        request: (route: string, init?: RequestInit) => fetch(base + route, { signal: AbortSignal.timeout(5000), ...init }),
        base,
        kill: () => kill(child),
      };
    },
    read: (name: string) => fs.readFile(path.join(home, name), "utf8"),
    exists: (name: string) => fs.stat(path.join(home, name)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    }),
    async close() {
      await Promise.all([...children.keys()].map(kill));
      await fs.rm(home, { recursive: true, force: true });
    },
  };
}

export async function json<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  return response.json() as Promise<T>;
}

export type Gateway = Awaited<ReturnType<Awaited<ReturnType<typeof crashFixture>>["start"]>>;

export function post(method: "PUT" | "POST", data: unknown, cookie = ""): RequestInit {
  return { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(data) };
}

export function enableDurable(gateway: Gateway, cookie = "") {
  return gateway.request("/api/me/durable-mode", post("PUT", { enabled: true }, cookie)).then(json);
}

export function send(gateway: Gateway, message: string, clientSendId: string, cookie = "") {
  return gateway.request("/api/agents/pilot/messages", post("POST", { message, clientSendId }, cookie));
}

export async function signUp(gateway: Gateway, name: string) {
  const response = await gateway.request("/api/auth/sign-up/email", post("POST", {
    email: name + "@example.test", name, password: "fixture-password-123",
  }));
  expect(response.ok).toBe(true);
  const cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  expect(cookie).not.toBe("");
  return cookie;
}
