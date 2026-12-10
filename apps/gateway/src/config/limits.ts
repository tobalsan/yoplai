// Starting values, not sourced limits. Tests and operators can override them with the environment.

/** The longest delay a Node timer accepts; a longer one wraps to about 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Whole milliseconds from 1 to MAX_TIMER_MS read from the environment variable, or the fallback when it is unset or
 * unusable: a fraction, zero, a negative or too large a number, or text. Each consumer passes the result to a timer.
 */
export function envLimit(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= MAX_TIMER_MS ? value : fallback;
}

/** A lower and an upper bound in order. A maximum below the minimum is raised to it. */
export function orderedRange(min: number, max: number): { minMs: number; maxMs: number } {
  return { minMs: min, maxMs: Math.max(min, max) };
}
