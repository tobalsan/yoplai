import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { err, ExecutionError, FileError, ok, type ExecutionEnv, type Result, type ShellExecOptions, type WatchTarget } from "@earendil-works/pi-durable/env";
import { encodeEnvBytes, encodeEnvFrame, type EnvRequest, type EnvResponse } from "@yoplai/shared/execution-env-wire";

const fileMethods: ReadonlySet<string> = new Set([
  "absolutePath", "joinPath", "readTextFile", "readTextLines", "readBinaryFile",
  "writeFile", "appendFile", "truncateFile", "flushFile", "flushDir", "renameFile", "fileInfo",
  "listDir", "canonicalPath", "exists", "createDir", "remove", "createTempDir", "createTempFile",
] satisfies (keyof ExecutionEnv)[]);

type FileCall = (...args: unknown[]) => Promise<Result<unknown, FileError>>;

type Handle = {
  close: () => Promise<void>;
  methods: ReadonlySet<string>;
  reader: object;
};

export async function serveExecutionEnv(env: ExecutionEnv, input: Readable, output: Writable) {
  const calls = new Map<number, { controller: AbortController; done: Promise<void>; handle?: number }>();
  const handles = new Map<number, Handle>();
  const uploads = new Map<number, Buffer[]>();
  const lines = createInterface({ input, crlfDelay: Infinity });
  let closing = false;
  const send = (frame: EnvResponse) => {
    if (!closing) output.write(encodeEnvFrame(frame));
  };

  async function closeHandle(id: number) {
    const handle = handles.get(id);
    handles.delete(id);
    await handle?.close();
  }

  async function openReader<T extends { close(context: Context): Promise<void> }>(
    id: number, result: Result<T, FileError>,
    methods: readonly (keyof T & string)[], context: Context,
  ): Promise<Result<number, FileError>> {
    if (!result.ok) return result;
    const reader = result.value;
    const close = () => reader.close(BACKGROUND_CONTEXT);
    if (context.abortSignal?.aborted || closing) {
      await close();
      return err(new FileError("aborted", "aborted"));
    }
    handles.set(id, { reader, methods: new Set(methods), close });
    return ok(id);
  }

  async function dispatch({ id, method, args }: Extract<EnvRequest, { type: "call" }>, context: Context): Promise<Result<unknown, FileError | ExecutionError>> {
    if (method === "exec") {
      const [command, options] = args as [string | string[], (Omit<ShellExecOptions, "onOutput"> & { onOutput?: boolean }) | undefined];
      return env.exec(command, {
        ...options,
        onOutput: options?.onOutput ? (text, _context, info) => send({ type: "event", id, value: [text, info] }) : undefined,
      }, context);
    }
    if (fileMethods.has(method)) {
      const operation = env[method as keyof ExecutionEnv] as unknown as FileCall;
      return operation.apply(env, [...args, context]);
    }
    if (method === "openTextLineReader") {
      return openReader(id, await env.openTextLineReader(args[0] as string, context), ["readLine"], context);
    }
    if (method === "openBinaryReader") {
      const [path, options] = args as [string, { noFollow?: boolean } | null];
      return openReader(id, await env.openBinaryReader(path, options ?? undefined, context), ["read", "scanLines", "info"], context);
    }
    if (method === "openDirReader") {
      return openReader(id, await env.openDirReader(args[0] as string, context), ["next"], context);
    }
    if (method === "watch") {
      const result = await env.watch(args[0] as WatchTarget[], (change) => {
        if (change.kind === "failed") {
          const { code, message, path } = change.error;
          send({ type: "event", id, value: { ...change, error: { code, message, path } } });
          void closeHandle(id).catch(() => undefined);
        } else send({ type: "event", id, value: change });
      }, context);
      if (!result.ok) return result;
      const watcher = result.value;
      const close = () => watcher.stop(BACKGROUND_CONTEXT);
      if (context.abortSignal?.aborted || closing) {
        await close();
        return err(new FileError("aborted", "aborted"));
      }
      handles.set(id, { reader: watcher, methods: new Set(), close });
      return ok({ id, mode: watcher.mode });
    }
    const handleId = args[0] as number;
    if (method === "close") {
      await closeHandle(handleId);
      return ok(undefined);
    }
    const handle = handles.get(handleId);
    if (handle?.methods.has(method)) {
      const operation = (handle.reader as Record<string, FileCall>)[method];
      return operation.apply(handle.reader, [...args.slice(1), context]);
    }
    return err(new FileError("invalid", "Unknown operation or closed execution environment handle"));
  }

  try {
    for await (const line of lines) {
      const request = JSON.parse(line) as EnvRequest;
      const { id } = request;
      if (request.type === "chunk") {
        const chunks = uploads.get(id) ?? [];
        chunks.push(Buffer.from(request.data, "base64"));
        uploads.set(id, chunks);
        continue;
      }
      if (request.type === "cancel") {
        uploads.delete(id);
        const call = calls.get(id);
        call?.controller.abort();
        await closeHandle(call?.handle ?? id);
        continue;
      }
      if (request.binary) request.args[1] = Buffer.concat(uploads.get(id) ?? []);
      uploads.delete(id);
      const controller = new AbortController();
      const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
      const done = Promise.resolve().then(async () => {
        const result = await dispatch(request, context);
        if (result.ok) {
          if (result.value instanceof Uint8Array) {
            for (const chunk of encodeEnvBytes(id, result.value)) send(chunk);
            send({ type: "result", id, binary: true });
          } else send({ type: "result", id, value: result.value });
        } else {
          const { code, message } = result.error;
          const path = result.error instanceof FileError ? result.error.path : undefined;
          const spillPath = result.error instanceof ExecutionError ? result.error.spillPath : undefined;
          send({ type: "failure", id, error: { code, message, path, spillPath } });
        }
      }).catch((error: unknown) => {
        send({ type: "failure", id, error: { code: "unknown", message: String(error) } });
      }).finally(() => calls.delete(id));
      const handle = typeof request.args[0] === "number" ? request.args[0] : undefined;
      calls.set(id, { controller, done, handle });
    }
  } finally {
    closing = true;
    lines.close();
    for (const { controller } of calls.values()) controller.abort();
    await env.cleanup(BACKGROUND_CONTEXT);
    await Promise.allSettled([...calls.values()].map(({ done }) => done));
    await Promise.allSettled([...handles.keys()].map(closeHandle));
  }
}
