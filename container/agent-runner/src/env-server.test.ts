import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { expect, it, vi } from "vitest";
import { serveExecutionEnv } from "./env-server.js";

async function withEnvServer(use: (client: {
  send(frame: object): void;
  frames: Array<{ id: number; type: string; value?: unknown; error?: { code: string } }>;
}) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "env-server-"));
  const input = new PassThrough();
  const output = new PassThrough();
  const frames: Array<{ id: number; type: string; value?: unknown; error?: { code: string } }> = [];
  const lines = createInterface({ input: output });
  lines.on("line", (line) => frames.push(JSON.parse(line)));
  const done = serveExecutionEnv(new NodeExecutionEnv({ cwd }), input, output);
  try {
    await use({ send: (frame) => input.write(JSON.stringify(frame) + "\n"), frames });
  } finally {
    input.end();
    await done;
    lines.close();
    output.destroy();
    await rm(cwd, { force: true, recursive: true });
  }
}

it("streams a running command and cancels that command without interrupting another", async () => {
  await withEnvServer(async ({ send, frames }) => {
    send({ type: "call", id: 1, method: "exec", args: ["printf started; sleep 60", { onOutput: true }] });
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({
      type: "event", id: 1, value: ["started", { stream: "stdout" }],
    })));
    send({ type: "call", id: 2, method: "exec", args: ["sleep 0.1; printf completed", { onOutput: true }] });
    send({ type: "cancel", id: 1 });
    await vi.waitFor(() => {
      expect(frames).toContainEqual(expect.objectContaining({ type: "failure", id: 1, error: expect.objectContaining({ code: "aborted" }) }));
      expect(frames).toContainEqual({ type: "event", id: 2, value: ["completed", { stream: "stdout" }] });
      expect(frames).toContainEqual({ type: "result", id: 2, value: { exitCode: 0 } });
    });
  });
});

it("reads from an open file across a rename and rejects reads after close", async () => {
  await withEnvServer(async ({ send, frames }) => {
    const call = async (id: number, method: string, ...args: unknown[]) => {
      send({ type: "call", id, method, args });
      return vi.waitFor(() => {
        const response = frames.find((frame) => frame.id === id);
        expect(response).toBeDefined();
        return response!;
      });
    };
    expect(await call(1, "writeFile", "original.txt", "a\nb")).toMatchObject({ type: "result" });
    expect(await call(2, "openTextLineReader", "original.txt")).toMatchObject({ type: "result", value: 2 });
    expect(await call(3, "renameFile", "original.txt", "moved.txt")).toMatchObject({ type: "result" });
    expect(await call(4, "readLine", 2)).toMatchObject({ type: "result", value: { text: "a", terminated: true } });
    expect(await call(5, "readLine", 2)).toMatchObject({ type: "result", value: { text: "b", terminated: false } });
    expect(await call(6, "close", 2)).toMatchObject({ type: "result" });
    expect(await call(7, "readLine", 2)).toMatchObject({ type: "failure", error: { code: "invalid" } });
  });
});

it("round-trips binary chunks through a positional reader", async () => {
  await withEnvServer(async ({ send, frames }) => {
    const first = Buffer.alloc(48 * 1024, 0x80);
    const last = Buffer.from([0, 0xff, 0x0a]);
    send({ type: "chunk", id: 1, data: first.toString("base64") });
    send({ type: "chunk", id: 1, data: last.toString("base64") });
    send({ type: "call", id: 1, method: "writeFile", args: ["file.bin", null], binary: true });
    await vi.waitFor(() => expect(frames).toContainEqual({ type: "result", id: 1 }));
    send({ type: "call", id: 2, method: "openBinaryReader", args: ["file.bin", null] });
    await vi.waitFor(() => expect(frames).toContainEqual({ type: "result", id: 2, value: 2 }));
    send({ type: "call", id: 3, method: "read", args: [2, first.length - 1, 4] });
    await vi.waitFor(() => {
      expect(frames).toContainEqual({ type: "chunk", id: 3, data: Buffer.from([0x80, 0, 0xff, 0x0a]).toString("base64") });
      expect(frames).toContainEqual({ type: "result", id: 3, binary: true });
    });
  });
});
