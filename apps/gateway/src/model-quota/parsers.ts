import { z } from "zod";
import { classifyQuotaWindow, type QuotaParseResult, type QuotaWindow } from "@yoplai/shared";

export type UsageValidationIssue = { path: (string | number)[]; code: string };
type UsageParseResult = QuotaParseResult & { issues?: UsageValidationIssue[] };

function invalidPayload(error: z.ZodError): UsageParseResult {
  return {
    ok: false,
    error: "invalid_payload",
    issues: error.issues.slice(0, 20).map(({ path, code }) => ({
      path: path
        .filter((part): part is string | number => typeof part !== "symbol")
        .slice(0, 8),
      code,
    })),
  };
}

const percent = z.number().finite().min(0).max(100);
const claudeWindow = z.object({
  utilization: percent,
  resets_at: z
    .string()
    .datetime({ offset: true })
    .refine((value) => Date.parse(value) >= 0),
});
const claudeUsage = z
  .object({
    five_hour: z.preprocess(
      (window) =>
        window !== null &&
        typeof window === "object" &&
        !Array.isArray(window) &&
        (!("resets_at" in window) || typeof window.resets_at !== "string")
          ? undefined
          : window,
      claudeWindow.nullish()
    ),
    seven_day: claudeWindow.nullish(),
  })
  .refine((usage) => usage.five_hour || usage.seven_day);

export function parseClaudeUsage(payload: unknown): UsageParseResult {
  const parsed = claudeUsage.safeParse(payload);
  if (!parsed.success) return invalidPayload(parsed.error);
  return {
    ok: true,
    windows: [
      ...(parsed.data.five_hour
        ? [
            {
              kind: "five-hour" as const,
              usedPercent: parsed.data.five_hour.utilization,
              resetAt: Date.parse(parsed.data.five_hour.resets_at) / 1000,
              windowSeconds: 18000,
            },
          ]
        : []),
      ...(parsed.data.seven_day
        ? [
            {
              kind: "weekly" as const,
              usedPercent: parsed.data.seven_day.utilization,
              resetAt: Date.parse(parsed.data.seven_day.resets_at) / 1000,
              windowSeconds: 604800,
            },
          ]
        : []),
    ],
  };
}

const whamWindow = z.object({
  used_percent: percent,
  limit_window_seconds: z.number().finite().positive(),
  reset_at: z.number().finite().nonnegative(),
});
const whamUsage = z.object({
  plan_type: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  rate_limit: z.object({
    primary_window: whamWindow.nullable(),
    secondary_window: whamWindow.nullable(),
  }),
});

export function parseWhamUsage(payload: unknown): UsageParseResult {
  const parsed = whamUsage.safeParse(payload);
  if (!parsed.success) return invalidPayload(parsed.error);
  const { primary_window, secondary_window } = parsed.data.rate_limit;
  return {
    ok: true,
    planLabel: parsed.data.plan_type,
    windows: [primary_window, secondary_window].flatMap((window) =>
      window
        ? [
            {
              kind: classifyQuotaWindow(window.limit_window_seconds),
              usedPercent: window.used_percent,
              resetAt: window.reset_at,
              windowSeconds: window.limit_window_seconds,
            },
          ]
        : []
    ),
  };
}

/*
 * OpenCode Go usage parsing is ported from CodexBar
 * (OpenCodeGoUsageFetcher.swift), MIT License, Copyright (c) Peter Steinberger.
 */
const PERCENT_KEYS = ["usagePercent", "usedPercent", "percentUsed", "percent", "usage_percent", "used_percent", "utilization", "utilizationPercent", "utilization_percent", "usage"];
const USED_KEYS = ["used", "usage", "consumed", "count", "usedTokens", "usedMicroCents"];
const LIMIT_KEYS = ["limit", "total", "quota", "max", "cap", "tokenLimit", "limitMicroCents"];
const RESET_SECONDS_KEYS = ["resetInSec", "resetInSeconds", "resetSeconds", "reset_sec", "reset_in_sec", "resetsInSec", "resetsInSeconds", "resetIn", "resetSec"];
const RESET_DATE_KEYS = ["resetAt", "resetsAt", "reset_at", "resets_at", "nextReset", "next_reset", "renewAt", "renew_at"];

type Raw = Record<string, unknown>;
const isObject = (value: unknown): value is Raw =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}
function firstNumber(raw: Raw, keys: string[]): number | undefined {
  for (const key of keys) {
    const n = toNumber(raw[key]);
    if (n !== undefined) return n;
  }
  return undefined;
}
function toEpochSeconds(value: unknown): number | undefined {
  const n = toNumber(value);
  if (n !== undefined) return n > 1e12 ? n / 1000 : n;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : ms / 1000;
  }
  return undefined;
}

function openCodeGoWindow(raw: Raw, observedAt: number) {
  let used = firstNumber(raw, PERCENT_KEYS);
  if (used === undefined) {
    const amount = firstNumber(raw, USED_KEYS);
    const limit = firstNumber(raw, LIMIT_KEYS);
    if (amount !== undefined && limit !== undefined && limit > 0)
      used = (amount / limit) * 100;
  }
  if (used === undefined) return undefined;
  let resetAt: number | undefined;
  const seconds = firstNumber(raw, RESET_SECONDS_KEYS);
  if (seconds !== undefined) resetAt = observedAt + Math.max(0, seconds);
  else
    for (const key of RESET_DATE_KEYS) {
      const date = toEpochSeconds(raw[key]);
      if (date !== undefined) {
        resetAt = Math.max(observedAt, date);
        break;
      }
    }
  if (resetAt === undefined) return undefined;
  const status =
    raw.status === "ok" ? "allowed" : raw.status === "rate-limited" ? "limited" : undefined;
  return {
    usedPercent: Math.min(100, Math.max(0, used)),
    resetAt,
    ...(status ? { status: status as "allowed" | "limited" } : {}),
  };
}

export function parseOpenCodeGoUsage(
  payload: unknown,
  observedAt: number
): UsageParseResult {
  const usage = isObject(payload) ? payload.usage : undefined;
  const rolling = isObject(usage) && isObject(usage.rolling) ? openCodeGoWindow(usage.rolling, observedAt) : undefined;
  if (!isObject(usage) || !rolling) return { ok: false, error: "invalid_payload", issues: [] };
  const windows: QuotaWindow[] = [{ kind: "five-hour", windowSeconds: 18000, ...rolling }];
  if (isObject(usage.weekly)) {
    const weekly = openCodeGoWindow(usage.weekly, observedAt);
    const hasPercent =
      firstNumber(usage.weekly, PERCENT_KEYS) !== undefined ||
      (firstNumber(usage.weekly, USED_KEYS) !== undefined &&
        (firstNumber(usage.weekly, LIMIT_KEYS) ?? 0) > 0);
    if (!hasPercent) return { ok: false, error: "invalid_payload", issues: [] };
    if (weekly) windows.push({ kind: "weekly", windowSeconds: 604800, ...weekly });
  }
  if (isObject(usage.monthly)) {
    const monthly = openCodeGoWindow(usage.monthly, observedAt);
    if (monthly) windows.push({ kind: "monthly", windowSeconds: 2592000, ...monthly });
  }
  return { ok: true, windows };
}

/*
 * Grok credit parsing is ported from CodexBar (GrokCreditsProxyFetcher.swift,
 * parseSnapshot), MIT License, Copyright (c) Peter Steinberger.
 */
const GROK_DEFAULT_WINDOW_SECONDS = 2592000;

const grokVal = (value: unknown): number | undefined =>
  isObject(value) ? toNumber(value.val) : undefined;

export function parseGrokBilling(
  payload: unknown,
  _observedAt: number
): UsageParseResult {
  const invalid = { ok: false as const, error: "invalid_payload" as const, issues: [] };
  const config = isObject(payload) && isObject(payload.config) ? payload.config : undefined;
  if (!config) return invalid;
  let used = typeof config.creditUsagePercent === "number" && Number.isFinite(config.creditUsagePercent)
    ? config.creditUsagePercent
    : undefined;
  if (used === undefined) {
    const amount = grokVal(config.onDemandUsed);
    const cap = grokVal(config.onDemandCap);
    if (amount !== undefined && cap !== undefined && cap > 0) used = (amount / cap) * 100;
  }
  // The period start pairs with whichever end was chosen; never mix the two.
  const current = isObject(config.currentPeriod) ? config.currentPeriod : {};
  const currentEnd = toEpochSeconds(current.end);
  const end = currentEnd ?? toEpochSeconds(config.billingPeriodEnd);
  const start = toEpochSeconds(currentEnd !== undefined ? current.start : config.billingPeriodStart);
  if (used === undefined || end === undefined) return invalid;
  const windowSeconds =
    start !== undefined && start < end ? end - start : GROK_DEFAULT_WINDOW_SECONDS;
  return {
    ok: true,
    windows: [
      {
        kind: classifyQuotaWindow(windowSeconds) === "weekly" ? "weekly" : "monthly",
        usedPercent: Math.min(100, Math.max(0, used)),
        resetAt: end,
        windowSeconds,
      },
    ],
  };
}

const GROK_CLI_PERIOD_SECONDS: Readonly<Record<string, number>> = { weekly: 604800, monthly: 2592000 };

/**
 * The plan limit printed by `grok usage --json` (Grok CLI 2.0.21+), which works for every
 * Grok CLI sign-in, including the Cursor one: `{ status: "ok", plan, period, usedPercent,
 * resetsAt }`. Any other status, or a period other than weekly or monthly, is unreadable.
 */
export function parseGrokCliUsage(
  payload: unknown,
  _observedAt: number
): UsageParseResult {
  const invalid = { ok: false as const, error: "invalid_payload" as const, issues: [] };
  if (!isObject(payload) || payload.status !== "ok") return invalid;
  const windowSeconds = typeof payload.period === "string" && Object.hasOwn(GROK_CLI_PERIOD_SECONDS, payload.period)
    ? GROK_CLI_PERIOD_SECONDS[payload.period]
    : undefined;
  const used = typeof payload.usedPercent === "number" && Number.isFinite(payload.usedPercent)
    ? payload.usedPercent
    : undefined;
  const resetAt = typeof payload.resetsAt === "string" ? toEpochSeconds(payload.resetsAt) : undefined;
  if (windowSeconds === undefined || used === undefined || resetAt === undefined) return invalid;
  const plan = typeof payload.plan === "string" ? payload.plan.trim() : "";
  return {
    ok: true,
    windows: [
      {
        kind: payload.period === "weekly" ? "weekly" : "monthly",
        usedPercent: Math.min(100, Math.max(0, used)),
        resetAt,
        windowSeconds,
      },
    ],
    ...(plan ? { planLabel: plan.slice(0, 40) } : {}),
  };
}
