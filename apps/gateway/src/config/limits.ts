// Starting values, not sourced limits. Tests and operators can override them with the environment.

/** The non-negative number stored in the environment variable, or the fallback when it is unset or invalid. */
export function envLimit(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
