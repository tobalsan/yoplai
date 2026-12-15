import { describe, expect, it } from "vitest";
import { parseClaudeUsage, parseGrokBilling, parseGrokCliUsage, parseOpenCodeGoUsage } from "./parsers.js";

it.each([
  { utilization: 0, resets_at: null },
  { utilization: 0 },
  { utilization: 66, resets_at: 42 },
  { utilization: 0, resets_at: {} },
  { utilization: 0, resets_at: [] },
  { utilization: 0, resets_at: false },
])("keeps weekly usage when the five-hour window is idle: %j", (five_hour) => {
  expect(
    parseClaudeUsage({
      five_hour,
      seven_day: { utilization: 50, resets_at: "2026-11-03T06:00:00Z" },
    })
  ).toEqual({
    ok: true,
    windows: [
      {
        kind: "weekly",
        usedPercent: 50,
        resetAt: 1793685600,
        windowSeconds: 604800,
      },
    ],
  });
});

it.each([null, undefined])(
  "keeps weekly usage when the five-hour window is %s",
  (five_hour) => {
    expect(
      parseClaudeUsage({
        five_hour,
        seven_day: { utilization: 50, resets_at: "2026-11-03T06:00:00Z" },
      })
    ).toEqual({
      ok: true,
      windows: [
        {
          kind: "weekly",
          usedPercent: 50,
          resetAt: 1793685600,
          windowSeconds: 604800,
        },
      ],
    });
  }
);

it.each([null, undefined])(
  "keeps five-hour usage when the weekly window is %s",
  (seven_day) => {
    expect(
      parseClaudeUsage({
        five_hour: { utilization: 66, resets_at: "2026-11-01T19:00:00Z" },
        seven_day,
      })
    ).toEqual({
      ok: true,
      windows: [
        {
          kind: "five-hour",
          usedPercent: 66,
          resetAt: 1793559600,
          windowSeconds: 18000,
        },
      ],
    });
  }
);

it("normalizes endpoint percentages from the Claude probe without spend or model limits", () => {
  expect(
    parseClaudeUsage({
      five_hour: { utilization: 66, resets_at: "2026-11-01T19:00:00.000Z" },
      seven_day: { utilization: 50, resets_at: "2026-11-03T06:00:00.000Z" },
      seven_day_opus: null,
      limits: [{ utilization: 2 }],
      extra_usage: { secret: "ignored" },
    })
  ).toEqual({
    ok: true,
    windows: [
      {
        kind: "five-hour",
        usedPercent: 66,
        resetAt: 1793559600,
        windowSeconds: 18000,
      },
      {
        kind: "weekly",
        usedPercent: 50,
        resetAt: 1793685600,
        windowSeconds: 604800,
      },
    ],
  });
});

import { parseWhamUsage } from "./parsers.js";
it.each([
  [
    "prolite",
    { used_percent: 21, limit_window_seconds: 604800, reset_at: 1793904558 },
    null,
    [
      {
        kind: "weekly",
        usedPercent: 21,
        windowSeconds: 604800,
        resetAt: 1793904558,
      },
    ],
  ],
  [
    "plus",
    { used_percent: 10, limit_window_seconds: 18000, reset_at: 1793559600 },
    { used_percent: 50, limit_window_seconds: 604800, reset_at: 1793685600 },
    [
      {
        kind: "five-hour",
        usedPercent: 10,
        windowSeconds: 18000,
        resetAt: 1793559600,
      },
      {
        kind: "weekly",
        usedPercent: 50,
        windowSeconds: 604800,
        resetAt: 1793685600,
      },
    ],
  ],
  [
    "plus",
    { used_percent: 50, limit_window_seconds: 604800, reset_at: 1793685600 },
    { used_percent: 10, limit_window_seconds: 18000, reset_at: 1793559600 },
    [
      {
        kind: "weekly",
        usedPercent: 50,
        windowSeconds: 604800,
        resetAt: 1793685600,
      },
      {
        kind: "five-hour",
        usedPercent: 10,
        windowSeconds: 18000,
        resetAt: 1793559600,
      },
    ],
  ],
  [
    "future",
    null,
    { used_percent: 10, limit_window_seconds: 3600, reset_at: 1793559600 },
    [
      {
        kind: "other",
        usedPercent: 10,
        windowSeconds: 3600,
        resetAt: 1793559600,
      },
    ],
  ],
])(
  "normalizes %s by duration rather than plan or primary position",
  (plan, primary, secondary, windows) => {
    expect(
      parseWhamUsage({
        plan_type: plan,
        rate_limit: { primary_window: primary, secondary_window: secondary },
        additional_rate_limits: [{ secret: "ignored" }],
      })
    ).toEqual({ ok: true, windows, planLabel: plan });
  }
);

it.each([
  null,
  {},
  { five_hour: null, seven_day: null },
  { five_hour: null },
  { seven_day: null },
  { five_hour: { utilization: 0, resets_at: null }, seven_day: null },
  { five_hour: { utilization: 0 }, seven_day: null },
  {
    five_hour: { utilization: 0, resets_at: null },
    seven_day: { utilization: 50, resets_at: null },
  },
  {
    five_hour: { utilization: 0, resets_at: null },
    seven_day: { utilization: "50", resets_at: "2026-11-03T06:00:00Z" },
  },
  {
    five_hour: [],
    seven_day: { utilization: 50, resets_at: "2026-11-03T06:00:00Z" },
  },
  {
    five_hour: { utilization: 101, resets_at: "2026-11-01T19:00:00Z" },
    seven_day: { utilization: 50, resets_at: "2026-11-03T06:00:00Z" },
  },
  {
    five_hour: { utilization: 66, resets_at: "garbage" },
    seven_day: { utilization: 50, resets_at: "2026-11-03T06:00:00Z" },
  },
  {
    five_hour: { utilization: 66, resets_at: "1969-01-01T00:00:00Z" },
    seven_day: { utilization: 50, resets_at: "2026-11-03T06:00:00Z" },
  },
])(
  "rejects an invalid Claude payload rather than returning partial windows",
  (payload) => {
    expect(parseClaudeUsage(payload)).toMatchObject({
      ok: false,
      error: "invalid_payload",
    });
  }
);
it.each([
  null,
  {},
  { plan_type: "plus", rate_limit: { primary_window: null } },
  {
    plan_type: "Bearer secret",
    rate_limit: { primary_window: null, secondary_window: null },
  },
  ...[-1, 101, Infinity, NaN, "21"].map((used_percent) => ({
    plan_type: "plus",
    rate_limit: {
      primary_window: {
        used_percent,
        limit_window_seconds: 18000,
        reset_at: 1793559600,
      },
      secondary_window: null,
    },
  })),
  ...[0, -1, Infinity, undefined].map((limit_window_seconds) => ({
    plan_type: "plus",
    rate_limit: {
      primary_window: {
        used_percent: 21,
        limit_window_seconds,
        reset_at: 1793559600,
      },
      secondary_window: null,
    },
  })),
  ...[-1, Infinity, undefined].map((reset_at) => ({
    plan_type: "plus",
    rate_limit: {
      primary_window: {
        used_percent: 21,
        limit_window_seconds: 18000,
        reset_at,
      },
      secondary_window: null,
    },
  })),
])("rejects malformed Wham payloads", (payload) => {
  expect(parseWhamUsage(payload)).toMatchObject({
    ok: false,
    error: "invalid_payload",
  });
});

describe("parseOpenCodeGoUsage", () => {
  const NOW = 1_800_000_000; // invented observation time (epoch seconds)
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const real = {
    usage: {
      rolling: { status: "ok", percent: 12, resetsAt: iso(NOW + 3600) },
      weekly: { status: "rate-limited", percent: 100, resetsAt: iso(NOW + 86400) },
      monthly: { status: "ok", percent: 40, resetsAt: iso(NOW + 864000) },
    },
  };

  it("parses the real payload shape into three windows", () => {
    expect(parseOpenCodeGoUsage(real, NOW)).toEqual({
      ok: true,
      windows: [
        { kind: "five-hour", usedPercent: 12, resetAt: NOW + 3600, windowSeconds: 18000, status: "allowed" },
        { kind: "weekly", usedPercent: 100, resetAt: NOW + 86400, windowSeconds: 604800, status: "limited" },
        { kind: "monthly", usedPercent: 40, resetAt: NOW + 864000, windowSeconds: 2592000, status: "allowed" },
      ],
    });
  });

  it("omits status when unknown or missing", () => {
    const result = parseOpenCodeGoUsage(
      { usage: { rolling: { status: "weird", percent: 1, resetsAt: iso(NOW + 5) }, weekly: { percent: 2, resetsAt: iso(NOW + 5) } } },
      NOW
    );
    expect(result).toEqual({
      ok: true,
      windows: [
        { kind: "five-hour", usedPercent: 1, resetAt: NOW + 5, windowSeconds: 18000 },
        { kind: "weekly", usedPercent: 2, resetAt: NOW + 5, windowSeconds: 604800 },
      ],
    });
  });

  it("accepts alias keys, numeric strings, epoch seconds and epoch ms", () => {
    const result = parseOpenCodeGoUsage(
      {
        usage: {
          rolling: { usedPercent: "33.5", resetsInSeconds: 600 },
          weekly: { percent_used: 5, percentUsed: "7", reset_at: (NOW + 100) * 1000 },
          monthly: { utilization: 9, resetAt: NOW + 200 },
        },
      },
      NOW
    );
    expect(result).toEqual({
      ok: true,
      windows: [
        { kind: "five-hour", usedPercent: 33.5, resetAt: NOW + 600, windowSeconds: 18000 },
        { kind: "weekly", usedPercent: 7, resetAt: NOW + 100, windowSeconds: 604800 },
        { kind: "monthly", usedPercent: 9, resetAt: NOW + 200, windowSeconds: 2592000 },
      ],
    });
  });

  it("skips an unparseable alias and takes the next parseable one", () => {
    const result = parseOpenCodeGoUsage(
      { usage: { rolling: { usagePercent: "n/a", usedPercent: 20, resetInSec: 60 } } },
      NOW
    );
    expect(result).toMatchObject({ ok: true, windows: [{ usedPercent: 20, resetAt: NOW + 60 }] });
  });

  it("falls back to used / limit and clamps", () => {
    const result = parseOpenCodeGoUsage(
      { usage: { rolling: { used: 25, limit: 100, resetInSec: 1 }, weekly: { percent: 250, resetInSec: 1 } } },
      NOW
    );
    expect(result).toMatchObject({
      ok: true,
      windows: [{ usedPercent: 25 }, { usedPercent: 100 }],
    });
  });

  it("turns a past reset date into now", () => {
    const result = parseOpenCodeGoUsage({ usage: { rolling: { percent: 1, resetsAt: iso(NOW - 500) } } }, NOW);
    expect(result).toMatchObject({ ok: true, windows: [{ resetAt: NOW }] });
  });

  it("omits missing weekly/monthly and treats a non-object weekly as absent", () => {
    const result = parseOpenCodeGoUsage({ usage: { rolling: { percent: 1, resetInSec: 1 }, weekly: "x" } }, NOW);
    expect(result).toMatchObject({ ok: true, windows: [{ kind: "five-hour" }] });
    if (result.ok) expect(result.windows).toHaveLength(1);
  });

  it("fails on missing rolling, or rolling without percent or reset", () => {
    expect(parseOpenCodeGoUsage({ usage: {} }, NOW)).toMatchObject({ ok: false, error: "invalid_payload" });
    expect(parseOpenCodeGoUsage({}, NOW)).toMatchObject({ ok: false });
    expect(parseOpenCodeGoUsage({ usage: { rolling: { percent: 1 } } }, NOW)).toMatchObject({ ok: false });
    expect(parseOpenCodeGoUsage({ usage: { rolling: { resetInSec: 1 } } }, NOW)).toMatchObject({ ok: false });
  });

  it("fails on a weekly object with no percent, drops a bad monthly", () => {
    expect(
      parseOpenCodeGoUsage({ usage: { rolling: { percent: 1, resetInSec: 1 }, weekly: { resetInSec: 1 } } }, NOW)
    ).toMatchObject({ ok: false });
    const result = parseOpenCodeGoUsage(
      { usage: { rolling: { percent: 1, resetInSec: 1 }, monthly: { resetInSec: 1 } } },
      NOW
    );
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.windows).toHaveLength(1);
  });

  it("drops weekly and monthly windows with no reset info", () => {
    const result = parseOpenCodeGoUsage(
      { usage: { rolling: { percent: 1, resetInSec: 1 }, weekly: { percent: 3 }, monthly: { percent: 4 } } },
      NOW
    );
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.windows.map((w) => w.kind)).toEqual(["five-hour"]);
  });
});

describe("parseGrokBilling", () => {
  const NOW = 1_800_000_000; // invented observation time (epoch seconds)
  const DAY = 86400;
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const invalid = { ok: false, error: "invalid_payload", issues: [] };

  it("parses percent + period end into one window", () => {
    expect(
      parseGrokBilling({ config: { creditUsagePercent: 42.5, currentPeriod: { end: iso(NOW + DAY) } } }, NOW)
    ).toEqual({
      ok: true,
      windows: [{ kind: "monthly", usedPercent: 42.5, resetAt: NOW + DAY, windowSeconds: 2592000 }],
    });
  });

  it("keeps the endpoint's reset even when it is already in the past", () => {
    expect(
      parseGrokBilling({ config: { creditUsagePercent: 10, currentPeriod: { end: iso(NOW - DAY) } } }, NOW)
    ).toMatchObject({ ok: true, windows: [{ resetAt: NOW - DAY }] });
  });

  it("falls back to onDemandUsed / onDemandCap and billingPeriodEnd", () => {
    expect(
      parseGrokBilling(
        { config: { onDemandUsed: { val: 25 }, onDemandCap: { val: 200 }, billingPeriodEnd: iso(NOW + DAY) } },
        NOW
      )
    ).toMatchObject({ ok: true, windows: [{ usedPercent: 12.5, resetAt: NOW + DAY }] });
  });

  it.each([
    ["period only", { config: { currentPeriod: { start: iso(NOW - 5 * DAY), end: iso(NOW + 2 * DAY) } } }],
    ["percent without reset", { config: { creditUsagePercent: 10 } }],
    ["cap 0", { config: { onDemandUsed: { val: 5 }, onDemandCap: { val: 0 }, billingPeriodEnd: iso(NOW + DAY) } }],
    ["not an object", null],
  ])("rejects %s", (_name, payload) => {
    expect(parseGrokBilling(payload, NOW)).toEqual(invalid);
  });

  it.each([[150, 100], [-5, 0]])("clamps %s%% to %s", (raw, clamped) => {
    expect(
      parseGrokBilling({ config: { creditUsagePercent: raw, currentPeriod: { end: iso(NOW + DAY) } } }, NOW)
    ).toMatchObject({ ok: true, windows: [{ usedPercent: clamped }] });
  });

  it.each([
    [7, "weekly"],
    [30, "monthly"],
    [14, "monthly"],
  ])("a %s-day period classifies as %s", (days, kind) => {
    const end = NOW + 2 * DAY;
    const result = parseGrokBilling(
      { config: { creditUsagePercent: 1, currentPeriod: { start: iso(end - days * DAY), end: iso(end) } } },
      NOW
    );
    expect(result).toMatchObject({ ok: true, windows: [{ kind, windowSeconds: days * DAY }] });
  });

  it("uses the 30-day default without a period start", () => {
    expect(
      parseGrokBilling({ config: { creditUsagePercent: 1, billingPeriodEnd: iso(NOW + DAY) } }, NOW)
    ).toMatchObject({ ok: true, windows: [{ kind: "monthly", windowSeconds: 2592000 }] });
  });

  it("never mixes currentPeriod.end with billingPeriodStart", () => {
    expect(
      parseGrokBilling(
        { config: { creditUsagePercent: 1, currentPeriod: { end: iso(NOW + DAY) }, billingPeriodStart: iso(NOW - 6 * DAY) } },
        NOW
      )
    ).toMatchObject({ ok: true, windows: [{ kind: "monthly", windowSeconds: 2592000 }] });
  });
});

describe("parseGrokCliUsage", () => {
  const NOW = 1_800_000_000; // invented observation time (epoch seconds)
  const invalid = { ok: false, error: "invalid_payload", issues: [] };
  const report = { status: "ok", plan: "Premium", period: "weekly", usedPercent: 6.63, resetsAt: "2027-01-15T17:05:53Z", payAsYouGo: { mode: "unlimited", usedCents: 0 }, partialFailure: null };
  const reset = Date.parse("2027-01-15T17:05:53Z") / 1000;

  it("reads the weekly plan limit and plan name", () => {
    expect(parseGrokCliUsage(report, NOW)).toEqual({
      ok: true,
      windows: [{ kind: "weekly", usedPercent: 6.63, resetAt: reset, windowSeconds: 604800 }],
      planLabel: "Premium",
    });
  });

  it("reads a monthly period", () => {
    expect(parseGrokCliUsage({ ...report, period: "monthly" }, NOW)).toMatchObject({
      ok: true, windows: [{ kind: "monthly", windowSeconds: 2592000 }],
    });
  });

  it("clamps the percent and omits a blank plan", () => {
    const parsed = parseGrokCliUsage({ ...report, usedPercent: 140, plan: " " }, NOW);
    expect(parsed).toMatchObject({ ok: true, windows: [{ usedPercent: 100 }] });
    expect(parsed).not.toHaveProperty("planLabel");
  });

  it.each([
    ["a non-ok status", { ...report, status: "error" }],
    ["an unknown period", { ...report, period: "daily" }],
    ["a missing percent", { ...report, usedPercent: undefined }],
    ["a non-finite percent", { ...report, usedPercent: Number.NaN }],
    ["a bad reset date", { ...report, resetsAt: "soon" }],
    ["a numeric reset", { ...report, resetsAt: 1 }],
    ["an inherited period name", { ...report, period: "constructor" }],
    ["a non-object", "ok"],
  ])("rejects %s", (_name, payload) => {
    expect(parseGrokCliUsage(payload, NOW)).toEqual(invalid);
  });
});
