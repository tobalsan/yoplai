import { addAbortListener } from "node:events";
import { EVERYONE, ingressFence } from "./fence.js";

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let listener: Disposable | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

/** Drain operations that can change both sides of the snapshot while turns keep running. */
export class MaintenancePause {
  private held?: ReturnType<typeof barrier>;
  private drained?: ReturnType<typeof barrier>;
  private active = 0;

  get paused() { return this.held !== undefined; }

  tryEnter() {
    if (this.held) return;
    this.active++;
    return () => {
      if (--this.active === 0) this.drained?.release();
    };
  }

  async enter(signal: AbortSignal) {
    while (this.held) await beforeAbort(this.held.promise, signal);
    signal.throwIfAborted();
    return this.tryEnter()!;
  }

  async snapshot<T>(action: (signal: AbortSignal) => Promise<T>, timeoutMs = 30_000) {
    const signal = AbortSignal.timeout(timeoutMs);
    const ingress = await ingressFence.hold(EVERYONE, timeoutMs);
    try {
      if (!ingress.ok) throw new Error("Durable backup timed out waiting for ingress.");
      signal.throwIfAborted();
      this.held = barrier();
      if (this.active) {
        this.drained = barrier();
        await beforeAbort(this.drained.promise, signal);
      }
      signal.throwIfAborted();
      return await beforeAbort(action(signal), signal);
    } finally {
      this.drained = undefined;
      this.held?.release();
      this.held = undefined;
      ingress.release();
    }
  }
}
