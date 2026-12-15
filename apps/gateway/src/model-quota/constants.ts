export const QUOTA_MAX_AGE_SECONDS = 20 * 60;
export const QUOTA_STALE_ALERT_SECONDS = 30 * 60;
export const QUOTA_POLL_INTERVAL_SECONDS = 5 * 60;
export const CLAUDE_HEADER_IDLE_SECONDS = 10 * 60;
export const QUOTA_REQUEST_TIMEOUT_MS = 10_000;
export const QUOTA_MAX_BACKOFF_SECONDS = 60 * 60;
export const QUOTA_PACE_FLOOR = 0.05;
export const QUOTA_AGY_TIMEOUT_MS = 100_000;
/** `grok usage --json` asks the CLI's background service; it answers in about 3 seconds. */
export const QUOTA_CLI_USAGE_TIMEOUT_MS = 30_000;
/** After a timeout, how long the poller waits for the aborted CLI call to report how it ended. */
export const QUOTA_CLI_USAGE_ABORT_GRACE_MS = 5_000;
