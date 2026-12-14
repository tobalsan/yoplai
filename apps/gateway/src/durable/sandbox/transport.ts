import { execFile, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { encodeEnvBytes, encodeEnvFrame, ENV_BINARY_CHUNK_BYTES, type EnvError, type EnvRequest, type EnvResponse } from "@yoplai/shared/execution-env-wire";

export type EnvPipes = {
  input: Writable;
  output: Readable;
  close(): Promise<void>;
};

export class EnvTransportError extends Error {
  constructor(readonly details: EnvError) { super(details.message); }
}

const unavailable = () => new EnvTransportError({ code: "unavailable", message: "Sandbox container is unavailable." });
const aborted = () => new EnvTransportError({ code: "aborted", message: "Sandbox call was aborted." });

type WatchEvents = {
  event(value: unknown, id: number): void;
  failed(error: EnvTransportError): void;
};

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_IN_FLIGHT_BINARY_BYTES = 64 * 1024 * 1024;

type Pending = {
  complete(value: unknown): void;
  fail(error: EnvTransportError): void;
  event?(value: unknown): void;
  watch?: WatchEvents;
  chunks: Buffer[];
  bytes: number;
};

export class EnvTransport {
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly watchers = new Map<number, WatchEvents>();
  private partialFrame?: Buffer;
  private frameBytes = 0;
  private binaryBytes = 0;
  private readonly onData = (chunk: Buffer) => this.read(chunk);
  private closing?: Promise<void>;
  private failed = false;

  constructor(private readonly pipes: EnvPipes, private readonly activity: () => void) {
    pipes.output.on("data", this.onData);
    pipes.output.once("end", () => { void this.close(); });
    pipes.output.once("close", () => { void this.close(); });
    pipes.input.on("error", () => { void this.close(); });
    pipes.output.on("error", () => { void this.close(); });
  }

  get busy() { return this.pending.size > 0 || this.watchers.size > 0; }

  call(
    method: string, args: unknown[], signal?: AbortSignal,
    event?: (value: unknown) => void, watch?: WatchEvents,
  ): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(aborted());
    if (this.failed) return Promise.reject(unavailable());
    const id = ++this.sequence;
    const bytes = args[1] instanceof Uint8Array ? args[1] : undefined;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.send({ type: "cancel", id });
        finish();
        reject(aborted());
      };
      const finish = () => {
        this.binaryBytes -= this.pending.get(id)?.bytes ?? 0;
        this.pending.delete(id);
        signal?.removeEventListener("abort", cancel);
        this.activity();
      };
      this.pending.set(id, {
        complete: (value) => { finish(); resolve(value); },
        fail: (error) => { finish(); reject(error); },
        event, watch, chunks: [], bytes: 0,
      });
      signal?.addEventListener("abort", cancel, { once: true });
      this.activity();
      if (bytes) {
        for (const chunk of encodeEnvBytes(id, bytes)) this.send(chunk);
        this.send({ type: "call", id, method, args: [args[0], null], binary: true });
      } else this.send({ type: "call", id, method, args });
    });
  }

  stopWatching(id: number) {
    this.watchers.delete(id);
    this.activity();
  }

  close(): Promise<void> {
    if (this.failed) return this.closing ?? Promise.resolve();
    this.failed = true;
    const error = unavailable();
    for (const call of this.pending.values()) call.fail(error);
    const watchers = [...this.watchers.values()];
    this.watchers.clear();
    for (const watch of watchers) {
      try { watch.failed(error); } catch { /* The environment is already closing. */ }
    }
    this.partialFrame = undefined;
    this.frameBytes = 0;
    this.pipes.output.off("data", this.onData);
    this.activity();
    return this.closing = this.pipes.close();
  }

  private send(frame: EnvRequest) {
    try {
      if (!this.failed) this.pipes.input.write(encodeEnvFrame(frame));
    } catch {
      void this.close();
    }
  }

  private read(chunk: Buffer) {
    for (let offset = 0; offset < chunk.length && !this.failed;) {
      const newline = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, newline === -1 ? undefined : newline);
      const length = this.frameBytes + part.length;
      if (length > MAX_FRAME_BYTES) {
        void this.close();
        return;
      }
      if (this.partialFrame || newline === -1) {
        if (!this.partialFrame || length > this.partialFrame.length) {
          const capacity = Math.min(MAX_FRAME_BYTES, Math.max(4096, length, (this.partialFrame?.length ?? 0) * 2));
          const expanded = Buffer.allocUnsafe(capacity);
          this.partialFrame?.copy(expanded, 0, 0, this.frameBytes);
          this.partialFrame = expanded;
        }
        part.copy(this.partialFrame, this.frameBytes);
        this.frameBytes = length;
        if (newline === -1) return;
        const frame = this.partialFrame.toString("utf8", 0, length);
        this.partialFrame = undefined;
        this.frameBytes = 0;
        this.receive(frame);
      } else {
        this.receive(part.toString("utf8"));
      }
      offset = newline + 1;
    }
  }

  private receive(line: string) {
    let frame: EnvResponse;
    try {
      frame = JSON.parse(line) as EnvResponse;
      if (!frame || !Number.isSafeInteger(frame.id) ||
          !["result", "failure", "chunk", "event"].includes(frame.type) ||
          (frame.type === "chunk" && (typeof frame.data !== "string" || frame.data.length > ENV_BINARY_CHUNK_BYTES * 4 / 3)) ||
          (frame.type === "failure" && (!frame.error || typeof frame.error.code !== "string" || typeof frame.error.message !== "string"))) {
        throw new Error("Invalid environment response");
      }
    } catch {
      void this.close();
      return;
    }
    const call = this.pending.get(frame.id);
    if (frame.type === "event") {
      const watch = this.watchers.get(frame.id) ?? call?.watch;
      try {
        if (watch) watch.event(frame.value, frame.id);
        else call?.event?.(frame.value);
      } catch {
        this.send({ type: "cancel", id: frame.id });
        this.stopWatching(frame.id);
        call?.fail(new EnvTransportError({ code: "callback_error", message: "Sandbox output callback failed." }));
      }
    } else if (call) {
      if (frame.type === "chunk") {
        const bytes = Buffer.from(frame.data, "base64");
        const previous = call.chunks.at(-1);
        if (!bytes.length || (previous && previous.length !== ENV_BINARY_CHUNK_BYTES) ||
            this.binaryBytes + bytes.length > MAX_IN_FLIGHT_BINARY_BYTES) {
          void this.close();
          return;
        }
        this.binaryBytes += bytes.length;
        call.bytes += bytes.length;
        call.chunks.push(bytes);
      } else if (frame.type === "failure" && typeof frame.error?.message === "string") {
        call.fail(new EnvTransportError(frame.error));
      } else if (frame.type === "result") {
        if (call.watch) this.watchers.set(frame.id, call.watch);
        call.complete(frame.binary ? Buffer.concat(call.chunks) : frame.value);
      } else void this.close();
    }
  }
}

export function dockerEnvPipes(args: string[], name: string): EnvPipes {
  // Docker's stderr may contain launch arguments. Return a fixed error to tools.
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.once("error", () => child.stdout.destroy());
  return {
    input: child.stdin,
    output: child.stdout,
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => {
        execFile("docker", ["rm", "-f", name], { timeout: 5000 }, () => child.kill());
      }, 3000).unref();
      try { await exited; } finally { clearTimeout(timer); }
    },
  };
}

/** Close just the exec connection. The legacy adapter owns the parent container. */
export function dockerExecEnvPipes(args: string[]): EnvPipes {
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.once("error", () => child.stdout.destroy());
  return {
    input: child.stdin,
    output: child.stdout,
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      try { await exited; } finally { clearTimeout(timer); }
    },
  };
}
