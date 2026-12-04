export const ENV_BINARY_CHUNK_BYTES = 48 * 1024;

type BinaryChunk = { type: "chunk"; id: number; data: string };

export type EnvRequest =
  | { type: "call"; id: number; method: string; args: unknown[]; binary?: true }
  | { type: "cancel"; id: number }
  | BinaryChunk;

export type EnvError = {
  code: string;
  message: string;
  path?: string;
  spillPath?: string;
};

export type EnvResponse =
  | { type: "result"; id: number; value?: unknown; binary?: true }
  | { type: "failure"; id: number; error: EnvError }
  | { type: "event"; id: number; value: unknown }
  | BinaryChunk;

export function encodeEnvFrame(frame: EnvRequest | EnvResponse): string {
  return JSON.stringify(frame) + "\n";
}

export function* encodeEnvBytes(id: number, bytes: Uint8Array): Generator<BinaryChunk> {
  for (let offset = 0; offset < bytes.length; offset += ENV_BINARY_CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, offset + ENV_BINARY_CHUNK_BYTES);
    yield { type: "chunk", id, data: Buffer.from(chunk).toString("base64") };
  }
}
