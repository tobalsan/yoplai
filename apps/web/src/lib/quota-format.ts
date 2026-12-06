/** Reset countdown text shared by the admin Quota page and the rail quota rings. */
function durationText(seconds: number): string {
  if (seconds < 60) return "<1m";
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d ${Math.floor(minutes / 60) % 24}h`;
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function resetText(seconds: number): string {
  return seconds <= 0 ? "Reset due" : `Resets in ${durationText(seconds)}`;
}

/** "in 1h 48m" for sentences; "now" once the reset time has passed. */
export function untilText(seconds: number): string {
  return seconds <= 0 ? "now" : `in ${durationText(seconds)}`;
}

/** "Updated 2m ago" style text; `null` means the store never had a reading. */
export function updatedText(updatedAt: number | null, now: number): string {
  if (updatedAt === null) return "No reading yet";
  const seconds = now - updatedAt;
  if (seconds < 60) return "Updated just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `Updated ${minutes}m ago`;
  return minutes < 1440 ? `Updated ${Math.floor(minutes / 60)}h ago` : `Updated ${Math.floor(minutes / 1440)}d ago`;
}
