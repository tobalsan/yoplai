import path from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { characterEnd, OutputBuffer } from "@earendil-works/chord/output";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, defineTool, truncateHead } from "@earendil-works/pi-coding-agent";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { Type } from "typebox";
import { ContainerExecutionEnv } from "../../durable/sandbox/container-env.js";

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

const pendingMutations = new Map<string, Promise<void>>();
const MAX_MUTATION_BYTES = 8 * 1024 * 1024;

async function writeText(env: ContainerExecutionEnv, absolute: string, text: string, context: Context) {
  const bytes = Buffer.from(text);
  if (bytes.length > MAX_MUTATION_BYTES) throw new Error("Sandbox file exceeds the tool's size limit.");
  getOrThrow(await env.writeFile(absolute, bytes, context));
}

async function canonicalDestination(env: ContainerExecutionEnv, absolute: string, context: Context): Promise<string> {
  const resolved = await env.canonicalPath(absolute, context);
  if (resolved.ok) return resolved.value;
  const parent = path.posix.dirname(absolute);
  if (resolved.error.code !== "not_found" || parent === absolute) throw resolved.error;
  return path.posix.join(await canonicalDestination(env, parent, context), path.posix.basename(absolute));
}

async function mutateFile<T>(env: ContainerExecutionEnv, file: string, context: Context, mutation: (absolute: string) => Promise<T>) {
  const absolute = getOrThrow(await env.absolutePath(file, context));
  const key = env.id + "\0" + await canonicalDestination(env, absolute, context);
  const current = (pendingMutations.get(key) ?? Promise.resolve()).then(() => {
    context.abortSignal?.throwIfAborted();
    return mutation(absolute);
  });
  const tail = current.then(() => {}, () => {});
  pendingMutations.set(key, tail);
  try {
    return await current;
  } finally {
    if (pendingMutations.get(key) === tail) pendingMutations.delete(key);
  }
}

export function sandboxSubagentTools(environment: () => Promise<unknown>, runSignal: AbortSignal) {
  async function access(signal?: AbortSignal) {
    const abort = signal ? AbortSignal.any([signal, runSignal]) : runSignal;
    abort.throwIfAborted();
    const env = await environment().catch(() => undefined);
    abort.throwIfAborted();
    if (!(env instanceof ContainerExecutionEnv)) throw new Error("Sandbox container is unavailable.");
    return { env, context: withAbortSignal(abort, BACKGROUND_CONTEXT) };
  }

  return [
    defineTool({
      name: "bash", label: "bash", description: "Run a shell command in /workspace inside the sandbox.",
      parameters: Type.Object({ command: Type.String(), timeout: Type.Optional(Type.Number()) }),
      async execute(_id, { command, timeout }, signal) {
        const { env, context } = await access(signal);
        if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2_147_483.647)) {
          throw new Error("Invalid timeout in seconds.");
        }
        const buffer = new OutputBuffer({ maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES, retain: "tail" });
        const result = await env.exec(command, {
          cwd: env.cwd, timeout, inheritEnv: true,
          spill: { afterBytes: DEFAULT_MAX_BYTES, afterLines: DEFAULT_MAX_LINES },
          onOutput: (chunk, _context, { skipped }) => { buffer.push(chunk, skipped); },
        }, context);
        buffer.end();
        const spill = result.ok ? result.value.spillPath : result.error.spillPath;
        const output = buffer.snapshot().text + (spill ? `\nFull output: ${spill}` : "");
        if (!result.ok) throw new Error([output, result.error.message].filter(Boolean).join("\n"));
        if (result.value.exitCode !== 0) throw new Error(`${output}\nCommand exited with code ${result.value.exitCode}`);
        return textResult(output || "(no output)");
      },
    }),
    defineTool({
      name: "read", label: "read", description: "Read a file in the sandbox. Use offset and limit to page through text.",
      parameters: Type.Object({ path: Type.String(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) }),
      async execute(_id, { path: file, offset = 1, limit = DEFAULT_MAX_LINES }, signal) {
        const { env, context } = await access(signal);
        const startLine = Math.max(0, Math.trunc(offset) - 1);
        const endLine = startLine + Math.max(1, Math.min(DEFAULT_MAX_LINES, Math.trunc(limit)));
        if (!Number.isSafeInteger(endLine)) throw new Error("Read offset and limit must be finite line counts.");
        const reader = getOrThrow(await env.openBinaryReader(file, undefined, context));
        try {
          const scan = getOrThrow(await reader.scanLines({ startLine, endLine }, context));
          if (startLine > scan.newlines) throw new Error(`Offset ${offset} is beyond the end of ${file}.`);
          const length = Math.min(scan.end - scan.start, DEFAULT_MAX_BYTES + 4);
          const bytes = getOrThrow(await reader.read(scan.start, length, context));
          if (scan.firstLineBytes > DEFAULT_MAX_BYTES) {
            const prefix = new TextDecoder().decode(bytes.subarray(0, characterEnd(bytes, DEFAULT_MAX_BYTES)));
            return textResult(`${prefix}\nLine ${startLine + 1} exceeds the read limit. Use bash to read part of it.`);
          }
          const head = new TextDecoder().decode(bytes, { stream: length < scan.end - scan.start });
          const truncated = truncateHead(head);
          const nextLine = truncated.truncated
            ? startLine + truncated.outputLines + 1
            : endLine <= scan.newlines ? endLine + 1 : undefined;
          return textResult(truncated.content + (nextLine === undefined ? "" : `\nContinue with offset=${nextLine}.`));
        } finally {
          await reader.close(context);
        }
      },
    }),
    defineTool({
      name: "write", label: "write", description: "Create or overwrite a file in the sandbox, up to 8 MiB.",
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      async execute(_id, { path: file, content }, signal) {
        const { env, context } = await access(signal);
        return mutateFile(env, file, context, async (absolute) => {
          getOrThrow(await env.createDir(path.posix.dirname(absolute), { recursive: true }, context));
          await writeText(env, absolute, content, context);
          return textResult(`Successfully wrote to ${file}`);
        });
      },
    }),
    defineTool({
      name: "edit", label: "edit", description: "Replace unique, non-overlapping text in a sandbox file up to 8 MiB.",
      parameters: Type.Object({
        path: Type.String(),
        edits: Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }), { minItems: 1 }),
      }),
      async execute(_id, { path: file, edits }, signal) {
        const { env, context } = await access(signal);
        return mutateFile(env, file, context, async (absolute) => {
          const original = Buffer.from(await env.fileAccess(context).read(absolute, MAX_MUTATION_BYTES)).toString("utf8");
          const replacements = edits.map(({ oldText, newText }) => {
            const start = original.indexOf(oldText);
            if (start < 0 || original.indexOf(oldText, start + 1) >= 0) {
              throw new Error(`Each edit must match exactly once in ${file}.`);
            }
            return { start, end: start + oldText.length, newText };
          }).sort((a, b) => a.start - b.start);
          let cursor = 0;
          let content = "";
          for (const { start, end, newText } of replacements) {
            if (start < cursor) throw new Error(`Edits overlap in ${file}.`);
            content += original.slice(cursor, start) + newText;
            cursor = end;
          }
          await writeText(env, absolute, content + original.slice(cursor), context);
          return textResult(`Successfully edited ${file}`);
        });
      },
    }),
  ];
}
