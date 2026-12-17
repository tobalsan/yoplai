import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_UPLOAD_SIZE_BYTES } from "../media/upload.js";
import { ROOM_FILE_CHUNK_BYTES as CHUNK_BYTES, roomAttachmentMetadata, type RoomAttachment } from "./file-tools.js";
import { PeerOfflineError, type RoomPeerHub } from "./peer-hub.js";

const WINDOW_BYTES = 2 * 1024 * 1024;
const HEADER_BYTES = 16;
const NO_PROGRESS_MS = 30_000;
const IDLE_MS = 60_000;
const COMMIT_MS = 120_000;
const transferId = z.string().uuid();
const written = z.number().int().nonnegative().max(MAX_UPLOAD_SIZE_BYTES);
const binding = { roomId: z.string().uuid(), agent: z.string().regex(/^[A-Za-z0-9_-]+$/), generation: z.number().int().positive().safe() };
export const attachmentFrames = [
  z.object({ op: z.literal("room_file_begin"), ...binding, name: z.string().max(200), size: written }),
  z.object({ op: z.literal("room_file_commit"), ...binding, transferId }),
  z.object({ op: z.literal("room_file_abort"), ...binding, transferId }),
  z.object({ op: z.literal("room_file_ack"), transferId, written: written.optional(), error: z.string().max(1000).optional() }),
] as const;
type Ack = z.infer<(typeof attachmentFrames)[3]>;
type Binding = z.infer<z.ZodObject<typeof binding>>;
type Link = ReturnType<RoomPeerHub["fileLink"]>;
type Attach = (source: RoomAttachment, name: string, mayWrite: () => boolean) => Promise<unknown>;

const dropped = () => new Error("The link to the room's gateway dropped during the transfer. Nothing was added. Try again.");
const unknownOutcome = () => new Error("The link to the room's gateway dropped while the file was being saved. It may already be in the room. Call room_file_attach again: if it was saved, the call returns the existing file.");
const membershipEnded = () => new Error("Room membership ended.");

class IncomingFile {
  private readonly queue: Buffer[] = [];
  private readonly abort = new AbortController();
  private received = 0;
  private written = 0;
  private committing = false;
  private wake?: () => void;
  private idle?: ReturnType<typeof setTimeout>;
  private readonly connectionClosed = () => this.fail(dropped(), false);
  private readonly result: Promise<unknown>;
  readonly ready: Promise<void>;

  constructor(
    readonly link: Link,
    readonly binding: Binding,
    readonly id: string,
    private readonly size: number,
    name: string,
    readonly mayWrite: () => boolean,
    attach: Attach,
    closed: () => void,
  ) {
    link.signal.addEventListener("abort", this.connectionClosed, { once: true });
    this.restartIdle();
    let ready: () => void;
    let failed: (error: unknown) => void;
    this.ready = new Promise((resolve, reject) => { ready = resolve; failed = reject; });
    this.result = attach({ size, bytes: this.bytes(() => ready()) }, name, () => !this.abort.signal.aborted && mayWrite())
      .catch((error: unknown) => {
        failed(error);
        this.fail(error instanceof Error ? error : new Error("Could not save the room file."));
        throw error;
      }).finally(() => {
        clearTimeout(this.idle);
        link.signal.removeEventListener("abort", this.connectionClosed);
        closed();
      });
    // The staging write can fail before the sender requests commit.
    void this.result.catch(() => {});
  }

  private restartIdle() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.fail(new Error("Room file transfer expired. Try again.")), IDLE_MS);
    this.idle.unref();
  }

  fail(error: Error, notify = true) {
    if (this.abort.signal.aborted) return;
    this.abort.abort(error);
    this.queue.length = 0;
    this.wake?.();
    if (notify) this.link.send({ op: "room_file_ack", transferId: this.id, error: error.message.slice(0, 1000) });
  }

  push(chunk: Buffer) {
    if (this.abort.signal.aborted) return;
    if (!this.mayWrite()) { this.fail(membershipEnded()); return; }
    if (this.committing || this.received === this.size || chunk.length !== Math.min(CHUNK_BYTES, this.size - this.received) ||
        this.received + chunk.length - this.written > WINDOW_BYTES) {
      this.fail(new Error("Invalid room file chunk."));
      return;
    }
    this.received += chunk.length;
    this.queue.push(chunk);
    this.restartIdle();
    this.wake?.();
  }

  async commit() {
    if (!this.mayWrite()) this.fail(membershipEnded());
    if (this.received !== this.size) this.fail(new Error("Room file transfer is incomplete."));
    this.committing = true;
    clearTimeout(this.idle);
    this.wake?.();
    return this.result;
  }

  private async *bytes(ready: () => void) {
    this.abort.signal.throwIfAborted();
    ready();
    while (true) {
      this.abort.signal.throwIfAborted();
      const chunk = this.queue.shift();
      if (chunk) {
        yield chunk;
        this.abort.signal.throwIfAborted();
        this.written += chunk.length;
        this.link.send({ op: "room_file_ack", transferId: this.id, written: this.written });
      } else {
        if (this.committing) return;
        await new Promise<void>((resolve) => { this.wake = resolve; });
      }
    }
  }
}

class OutgoingFile {
  private readonly stop = new AbortController();
  private sent = 0;
  private written = 0;
  private wake?: () => void;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(readonly link: Link) {}

  ack(frame: Ack) {
    if (frame.error !== undefined) this.stop.abort(new Error(frame.error));
    else if (frame.written !== undefined && frame.written > this.written && frame.written <= this.sent) {
      this.written = frame.written;
      this.watchProgress();
      this.wake?.();
    }
  }

  private watchProgress() {
    clearTimeout(this.timer);
    if (this.sent > this.written) {
      this.timer = setTimeout(() => this.stop.abort(dropped()), NO_PROGRESS_MS);
      this.timer.unref();
    }
  }

  async send(id: string, source: RoomAttachment, mayWrite: () => boolean, signal?: AbortSignal) {
    const stopped = AbortSignal.any([this.link.signal, this.stop.signal, ...(signal ? [signal] : [])]);
    const header = Buffer.from(id.replaceAll("-", ""), "hex");
    let interrupt: () => void;
    const interrupted = new Promise<false>((resolve) => {
      interrupt = () => { resolve(false); this.wake?.(); };
    });
    stopped.addEventListener("abort", interrupt!);
    const check = () => {
      if (this.link.signal.aborted) throw dropped();
      stopped.throwIfAborted();
      if (!mayWrite()) throw membershipEnded();
    };
    try {
      check();
      for await (const chunk of source.bytes) {
        check();
        if (chunk.length > CHUNK_BYTES || this.sent + chunk.length > source.size) throw new Error("File size changed during transfer.");
        if (!chunk.length) continue;
        const idle = this.sent === this.written;
        this.sent += chunk.length;
        if (idle) this.watchProgress();
        const sent = await Promise.race([this.link.binary(Buffer.concat([header, chunk])), interrupted]);
        check();
        if (!sent) throw dropped();
        // Leave space for a full chunk before the iterator reads from disk again.
        while (this.sent - this.written > WINDOW_BYTES - CHUNK_BYTES) {
          check();
          await new Promise<void>((resolve) => { this.wake = resolve; });
        }
      }
      while (this.written < this.sent) {
        check();
        await new Promise<void>((resolve) => { this.wake = resolve; });
      }
      check();
      if (this.sent !== source.size) throw new Error("File size changed during transfer.");
    } finally {
      clearTimeout(this.timer);
      stopped.removeEventListener("abort", interrupt!);
    }
  }
}

export class LinkedRoomFiles {
  private readonly incoming = new Map<string, IncomingFile>();
  private readonly outgoing = new WeakMap<AbortSignal, Map<string, OutgoingFile>>();

  receiveBinary(bytes: Buffer, signal: AbortSignal) {
    if (bytes.length < HEADER_BYTES) return;
    const transfer = this.incoming.get(bytes.toString("hex", 0, HEADER_BYTES));
    if (transfer?.link.signal === signal) transfer.push(bytes.subarray(HEADER_BYTES));
  }

  async begin(link: Link, frame: Binding & { size: number; name: string }, mayWrite: () => boolean, attach: Attach) {
    roomAttachmentMetadata(frame.name);
    const id = randomUUID();
    const key = id.replaceAll("-", "");
    const transfer = new IncomingFile(link, frame, id, frame.size, frame.name, mayWrite, attach, () => this.incoming.delete(key));
    this.incoming.set(key, transfer);
    await transfer.ready;
    return { transferId: id };
  }

  finish(frame: Binding & { transferId: string; op: "room_file_commit" | "room_file_abort" }, signal: AbortSignal) {
    const transfer = this.incoming.get(frame.transferId.replaceAll("-", ""));
    if (transfer?.link.signal !== signal || transfer.binding.roomId !== frame.roomId ||
        transfer.binding.agent !== frame.agent || transfer.binding.generation !== frame.generation) {
      if (frame.op === "room_file_commit") throw new Error("Room file transfer is unavailable. Try again.");
      return;
    }
    if (frame.op === "room_file_abort") {
      transfer.fail(new Error("Room file transfer was cancelled."), false);
      return;
    }
    return transfer.commit();
  }

  ack(frame: Ack, signal: AbortSignal) {
    this.outgoing.get(signal)?.get(frame.transferId)?.ack(frame);
  }

  prune() {
    for (const transfer of this.incoming.values()) {
      if (!transfer.mayWrite()) transfer.fail(membershipEnded());
    }
  }

  close() {
    for (const transfer of this.incoming.values()) transfer.fail(dropped(), false);
  }

  async attach(hub: RoomPeerHub, peer: string, binding: Binding, source: RoomAttachment, name: string, mayWrite: () => boolean, signal?: AbortSignal) {
    let link: Link;
    try {
      link = hub.fileLink(peer);
    } catch (error) {
      if (error instanceof PeerOfflineError) throw dropped();
      throw error;
    }
    if (!link.peer.files) throw new Error("The room's gateway must be updated to receive files from linked agents.");
    if (!mayWrite() || signal?.aborted) throw membershipEnded();
    const begin = await link.request({ ...binding, op: "room_file_begin", name, size: source.size }).catch((error: unknown) => {
      if (error instanceof PeerOfflineError) throw dropped();
      throw error;
    });
    const { transferId: id } = z.object({ transferId }).parse(begin);
    const outgoing = this.outgoing.get(link.signal) ?? new Map<string, OutgoingFile>();
    if (outgoing.has(id)) throw new Error("The room gateway reused an active file transfer ID.");
    this.outgoing.set(link.signal, outgoing);
    const transfer = new OutgoingFile(link);
    outgoing.set(id, transfer);
    let committing = false;
    try {
      await transfer.send(id, source, mayWrite, signal);
      if (link.signal.aborted) throw dropped();
      if (!mayWrite() || signal?.aborted) throw membershipEnded();
      return await link.request({ ...binding, op: "room_file_commit", transferId: id }, COMMIT_MS, () => { committing = true; });
    } catch (error) {
      if (!committing) link.send({ ...binding, op: "room_file_abort", transferId: id });
      if (error instanceof PeerOfflineError) throw committing ? unknownOutcome() : dropped();
      throw error;
    } finally {
      outgoing.delete(id);
    }
  }
}
