import { BACKGROUND_CONTEXT, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import {
  err, ExecutionError, FileError, getOrThrow, ok, type BinaryReader, type DirReader, type ExecutionEnv, type FileChange,
  type FileInfo, type FileWatcher, type LineScan, type Result, type ShellExecOptions, type ShellExecResult, type ShellOutputInfo,
  type TextLine, type TextLineReader, type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { EnvTransport, EnvTransportError, type EnvPipes } from "./transport.js";

function failure(error: unknown) {
  return error instanceof EnvTransportError ? error.details : { code: "unavailable", message: "Sandbox container is unavailable." };
}

export class ContainerExecutionEnv implements ExecutionEnv {
  readonly cwd = "/workspace";
  private transport?: EnvTransport;
  private opening?: Promise<EnvTransport>;
  private stopped = false;

  constructor(
    readonly id: string,
    private readonly launch: () => EnvPipes | Promise<EnvPipes>,
    private readonly activity: () => void = () => {},
  ) {}

  get busy() { return this.transport?.busy === true; }

  private connect() {
    if (this.stopped) throw new Error("Sandbox container is closed.");
    return this.opening ??= Promise.resolve().then(this.launch).then((pipes) => {
      this.transport = new EnvTransport(pipes, this.activity);
      if (this.stopped) void this.transport.close();
      return this.transport;
    }).catch((error: unknown) => {
      this.activity();
      throw error;
    });
  }

  private async file<T>(method: string, context: Context, ...args: unknown[]): Promise<Result<T, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted"));
    try {
      return ok(await (await this.connect()).call(method, args, context.abortSignal) as T);
    } catch (error) {
      const { code, message, path } = failure(error);
      return err(new FileError(code === "unavailable" ? "unknown" : code as FileError["code"], message, path));
    }
  }

  absolutePath(path: string, context: Context) { return this.file<string>("absolutePath", context, path); }
  joinPath(parts: string[], context: Context) { return this.file<string>("joinPath", context, parts); }
  readTextFile(path: string, context: Context) { return this.file<string>("readTextFile", context, path); }
  readTextLines(path: string, options: { maxLines?: number } | undefined, context: Context) {
    return this.file<string[]>("readTextLines", context, path, options);
  }
  readBinaryFile(path: string, context: Context) { return this.file<Uint8Array>("readBinaryFile", context, path); }
  writeFile(path: string, content: string | Uint8Array, context: Context) {
    return this.file<void>("writeFile", context, path, content);
  }
  appendFile(path: string, content: string | Uint8Array, context: Context) {
    return this.file<void>("appendFile", context, path, content);
  }
  truncateFile(path: string, size: number, context: Context) { return this.file<void>("truncateFile", context, path, size); }
  flushFile(path: string, context: Context) { return this.file<void>("flushFile", context, path); }
  flushDir(path: string, context: Context) { return this.file<void>("flushDir", context, path); }
  renameFile(source: string, destination: string, context: Context) {
    return this.file<void>("renameFile", context, source, destination);
  }
  fileInfo(path: string, context: Context) { return this.file<FileInfo>("fileInfo", context, path); }
  listDir(path: string, context: Context) { return this.file<FileInfo[]>("listDir", context, path); }
  canonicalPath(path: string, context: Context) { return this.file<string>("canonicalPath", context, path); }
  exists(path: string, context: Context) { return this.file<boolean>("exists", context, path); }
  createDir(path: string, options: { recursive?: boolean } | undefined, context: Context) {
    return this.file<void>("createDir", context, path, options);
  }
  remove(path: string, options: { recursive?: boolean; force?: boolean } | undefined, context: Context) {
    return this.file<void>("remove", context, path, options);
  }
  createTempDir(prefix: string | undefined, context: Context) { return this.file<string>("createTempDir", context, prefix); }
  createTempFile(options: { prefix?: string; suffix?: string } | undefined, context: Context) {
    return this.file<string>("createTempFile", context, options);
  }

  private async closeHandle(id: number, context: Context) {
    await this.file<void>("close", withoutAbortSignal(context), id);
  }

  async openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
    const result = await this.file<number>("openTextLineReader", context, path);
    if (!result.ok) return result;
    const id = result.value;
    return ok<TextLineReader, FileError>({
      readLine: (context) => this.file<TextLine | undefined>("readLine", context, id),
      close: (context) => this.closeHandle(id, context),
    });
  }

  async openBinaryReader(path: string, options: { noFollow?: boolean } | undefined, context: Context): Promise<Result<BinaryReader, FileError>> {
    const result = await this.file<number>("openBinaryReader", context, path, options);
    if (!result.ok) return result;
    const id = result.value;
    return ok<BinaryReader, FileError>({
      info: (context) => this.file<FileInfo>("info", context, id),
      read: (offset, length, context) => this.file<Uint8Array>("read", context, id, offset, length),
      scanLines: (options, context) => this.file<LineScan>("scanLines", context, id, options),
      close: (context) => this.closeHandle(id, context),
    });
  }

  async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    const result = await this.file<number>("openDirReader", context, path);
    if (!result.ok) return result;
    const id = result.value;
    return ok<DirReader, FileError>({
      next: (maxEntries, context) => this.file<{ entries: FileInfo[]; done: boolean }>("next", context, id, maxEntries),
      close: (context) => this.closeHandle(id, context),
    });
  }

  async watch(targets: readonly WatchTarget[], onChange: (change: FileChange) => void, context: Context): Promise<Result<FileWatcher, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted"));
    try {
      const transport = await this.connect();
      const watch = await transport.call("watch", [targets], context.abortSignal, undefined, {
        event: (value, id) => {
          const change = value as FileChange;
          if (change.kind === "failed") {
            transport.stopWatching(id);
            const { code, message, path } = change.error;
            onChange({ kind: "failed", error: new FileError(code, message, path) });
          } else onChange(change);
        },
        failed: (error) => onChange({ kind: "failed", error: new FileError("unknown", error.message) }),
      }) as { id: number; mode: FileWatcher["mode"] };
      return ok<FileWatcher, FileError>({
        mode: watch.mode,
        stop: async (context) => {
          const closed = this.closeHandle(watch.id, context);
          transport.stopWatching(watch.id);
          await closed;
        },
      });
    } catch (error) {
      const { code, message } = failure(error);
      return err(new FileError(code === "unavailable" ? "unknown" : code as FileError["code"], message));
    }
  }

  async exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
    if (context.abortSignal?.aborted) return err(new ExecutionError("aborted", "aborted"));
    const { onOutput, ...settings } = options ?? {};
    try {
      const result = await (await this.connect()).call("exec", [command, { ...settings, onOutput: !!onOutput }],
        context.abortSignal, onOutput && ((value) => {
          const [text, info] = value as [string, ShellOutputInfo];
          onOutput(text, context, info);
        })) as ShellExecResult;
      return ok(result);
    } catch (error) {
      const { code, message, spillPath } = failure(error);
      const execution = new ExecutionError(code === "unavailable" ? "spawn_error" : code as ExecutionError["code"], message);
      execution.spillPath = spillPath;
      return err(execution);
    }
  }

  fileAccess(context: Context) {
    return {
      read: async (path: string, maxBytes: number) => {
        const reader = getOrThrow(await this.openBinaryReader(path, undefined, context));
        try {
          const info = getOrThrow(await reader.info(context));
          if (info.size > maxBytes) throw new Error("Sandbox file exceeds the tool's size limit.");
          const bytes = getOrThrow(await reader.read(0, maxBytes + 1, context));
          if (bytes.length > maxBytes) throw new Error("Sandbox file exceeds the tool's size limit.");
          return bytes;
        } finally {
          await reader.close(context);
        }
      },
      write: async (path: string, bytes: Uint8Array) => {
        getOrThrow(await this.writeFile(path, bytes, context));
      },
    };
  }

  async cleanup(_context: Context = BACKGROUND_CONTEXT) {
    this.stopped = true;
    const transport = await this.opening?.catch(() => undefined);
    await transport?.close();
  }
}
