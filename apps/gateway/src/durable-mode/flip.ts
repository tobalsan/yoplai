import { hasPendingLegacyWork } from "../agents/sessions.js";
import { ingressFence } from "./fence.js";
import { durableModeTime, type DurableMode, type DurableModeStore } from "./store.js";

/** The flip was abandoned because an admission did not finish in time. The setting is unchanged. */
export class FlipBusyError extends Error {
  constructor() {
    super("Durable mode could not change: a message is still being admitted. Try again.");
  }
}

// Starting values, not sourced limits. Tests and operators can override them with the environment.
const limit = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};
const holdTimeoutMs = () => limit("YOPLAI_FLIP_HOLD_MS", 30_000);
const drainTimeoutMs = () => limit("YOPLAI_FLIP_DRAIN_MS", 30_000);
const DRAIN_POLL_MS = 50;

type DurableDrain = (owner: string) => Promise<boolean>;
let durableDrain: DurableDrain | undefined;

/** The Durable side of a rollback drain. The gateway registers it while it runs. */
export function registerDurableDrain(drain: DurableDrain): () => void {
  durableDrain = drain;
  return () => { if (durableDrain === drain) durableDrain = undefined; };
}

/**
 * Waits for the old backend to go quiet for this user, never longer than the drain bound.
 * Nothing is aborted: work still running at the bound ends on its own, or is denied at a later authority check.
 */
async function drainOldBackend(toDurable: boolean, userId: string | undefined) {
  const quiet = () => toDurable ? Promise.resolve(!hasPendingLegacyWork(userId)) : durableDrain?.(userId ?? "local") ?? Promise.resolve(true);
  const deadline = Date.now() + drainTimeoutMs();
  while (!await quiet() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, DRAIN_POLL_MS));
}

const queues = new Map<string, Promise<unknown>>();

function inQueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation);
  queues.set(key, run);
  return run.finally(() => { if (queues.get(key) === run) queues.delete(key); });
}

/**
 * The only writer of the Durable mode setting. Moving a user between backends is
 * ordered: fence the user's new events, then write the setting, then release.
 * Flips of one user run one at a time and re-read the stored value on their turn.
 */
export function setDurableMode(store: DurableModeStore, enabled: boolean, updatedAt?: string): Promise<DurableMode> {
  const key = store.userId ?? "local";
  const owner = store.userId === "local" ? undefined : store.userId;
  return inQueue(key, async () => {
    const current = await store.read();
    const time = updatedAt === undefined ? Date.now() : durableModeTime(updatedAt);
    if (updatedAt !== undefined && time <= durableModeTime(current.updatedAt)) return current;
    // A newer timestamp for the same value only moves the sync watermark.
    if (current.enabled === enabled) return store.set(enabled, updatedAt);
    const hold = await ingressFence.hold(key, holdTimeoutMs());
    try {
      if (!hold.ok) throw new FlipBusyError();
      await drainOldBackend(enabled, owner);
      return await store.set(enabled, updatedAt);
    } finally {
      hold.release();
    }
  });
}
