import { describe, expect, it } from "vitest";
import type { QuotaLogin } from "../api/model-quota";
import { quotaRing, quotaRings, sortQuotaLogins } from "./quota-ring";

const NOW = 1_800_000_000;
const H = 3600;
const D = 86400;
const login = (over: Partial<QuotaLogin>): QuotaLogin => ({
  provider: "anthropic", accountRef: "host", source: "headers", updatedAt: NOW - 120, stale: false, error: null,
  fiveHour: { usedPercent: 20, resetAt: NOW + 2 * H }, weekly: { usedPercent: 30, resetAt: NOW + 3 * D },
  monthly: null, weeklyPace: 0.9, fiveHourState: "ok", ...over,
});
const five = (usedPercent: number, status?: "rejected") => ({ usedPercent, resetAt: NOW + 6480, ...(status ? { status } : {}) });
const week = (usedPercent: number, status?: "limited") => ({ usedPercent, resetAt: NOW + 3 * D + 5 * H, ...(status ? { status } : {}) });
const ring = (over: Partial<QuotaLogin>) => quotaRing(login(over), NOW);

describe("quotaRing main arc", () => {
  it.each([[0, "calm"], [74, "calm"], [75, "warn"], [89, "warn"], [90, "crit"], [100, "crit"]])(
    "shows the 5-hour window at %i%% as %s", (percent, tone) => {
      const r = ring({ fiveHour: five(percent) });
      expect(r.mainPercent).toBe(percent);
      expect(r.mainTone).toBe(tone);
    });

  it.each([[74.6, "calm"], [89.6, "warn"], [75, "warn"], [90, "crit"]])(
    "picks the tone from raw usage %f (as the admin bars do): %s", (percent, tone) => {
      expect(ring({ fiveHour: five(percent) }).mainTone).toBe(tone);
      expect(ring({ fiveHour: five(percent) }).rows[0]?.tone).toBe(tone);
    });

  it("shows the weekly window when the plan has no 5-hour limit", () => {
    const r = ring({ fiveHour: null, fiveHourState: "absent", weekly: week(46) });
    expect(r.mainPercent).toBe(46);
    expect(r.innerPercent).toBeNull();
    expect(r.rows.map((row) => row.label)).toEqual(["Weekly"]);
    expect(r.note).toBe("No 5-hour limit on this plan.");
  });

  it("adds an inner weekly arc on 5-hour plans from 75%", () => {
    expect(ring({ weekly: week(74) }).innerPercent).toBeNull();
    expect(ring({ weekly: week(74.6) }).innerPercent).toBeNull();
    const at75 = ring({ weekly: week(75) });
    expect(at75.innerPercent).toBe(75);
    expect(at75.innerTone).toBe("warn");
    const r = ring({ fiveHour: five(20), weekly: week(94) });
    expect(r.innerPercent).toBe(94);
    expect(r.innerTone).toBe("crit");
    expect(r.mainTone).toBe("calm");
  });
});

describe("quotaRing state", () => {
  it("is exhausted via fiveHourState, weekly status, or weekly 100%", () => {
    expect(ring({ fiveHourState: "exhausted", fiveHour: five(100) }).state).toBe("exhausted");
    expect(ring({ fiveHour: null, fiveHourState: "absent", weekly: week(40, "limited") }).state).toBe("exhausted");
    expect(ring({ fiveHour: null, fiveHourState: "absent", weekly: week(100) }).state).toBe("exhausted");
    const r = ring({ fiveHourState: "exhausted", fiveHour: five(60, "rejected") });
    expect(r.mainTone).toBe("crit");
    expect(r.alert).toEqual({ tone: "crit", text: "5-hour limit reached. Claude refuses new requests on this login until it resets in 1h 48m." });
  });

  it("names the weekly window when only the week is exhausted", () => {
    const r = ring({ fiveHour: null, fiveHourState: "absent", weekly: week(100) });
    expect(r.alert?.text).toBe("Weekly limit reached. Claude refuses new requests on this login until it resets in 3d 5h.");
  });

  it.each([
    ["stale flag", { stale: true, error: "network" }],
    ["expired reset with a fresh flag", { fiveHourState: "unknown" as const }],
    ["no windows at all", { fiveHour: null, weekly: null, fiveHourState: "unknown" as const }],
    ["never seen", { error: "never_seen", updatedAt: null, fiveHour: null, weekly: null, fiveHourState: "unknown" as const }],
  ])("draws no fill for %s", (_name, over) => {
    const r = ring(over);
    expect(r.state === "stale" || r.state === "error").toBe(true);
    expect(r.mainPercent).toBeNull();
    expect(r.innerPercent).toBeNull();
  });

  it("treats a real error as error and never_seen as stale", () => {
    expect(ring({ stale: true, error: "token_error" }).state).toBe("error");
    expect(ring({ stale: true, error: "never_seen", updatedAt: null, fiveHour: null, weekly: null }).state).toBe("stale");
    expect(ring({ stale: true, error: "never_seen", updatedAt: null, fiveHour: null, weekly: null }).updated).toBe("No reading yet");
  });
});

describe("quotaRing card text", () => {
  it("builds aria labels from plan and numbers only, never the account ref", () => {
    const weekly = ring({ plan: "Ultra (20x)", accountRef: "secret-ref", fiveHour: null, fiveHourState: "absent", weekly: week(46) });
    expect(weekly.ariaLabel).toBe("Claude Ultra (20x): weekly limit 46% used, no 5-hour limit");
    expect(ring({ fiveHour: five(20), weekly: week(94) }).ariaLabel).toBe("Claude: 5-hour window 20% used, weekly 94% used");
    expect(ring({ stale: true, error: null, fiveHourState: "unknown" }).ariaLabel).toBe("Claude: usage reading out of date");
    expect(ring({ stale: true, error: "token_error" }).ariaLabel).toBe("Claude: usage unavailable, sign-in expired");
  });

  it("shows the plan in the title only when the gateway reports one", () => {
    expect(ring({ provider: "openai-codex", plan: "plus" }).title).toBe("ChatGPT · Plus");
    expect(ring({}).title).toBe("Claude");
  });

  it("lists each window with its reset time and the update age", () => {
    const r = ring({ fiveHour: five(38), weekly: week(46), updatedAt: NOW - 120 });
    expect(r.rows).toEqual([
      { label: "5-hour window", valueText: "38% used", percent: 38, tone: "calm", resetText: "Resets in 1h 48m" },
      { label: "Weekly", valueText: "46% used", percent: 46, tone: "calm", resetText: "Resets in 3d 5h" },
    ]);
    expect(r.updated).toBe("Updated 2m ago");
    expect(r.alert).toBeNull();
  });

  it("warns about pace above 1.1x only", () => {
    expect(ring({ weeklyPace: 1.1 }).alert).toBeNull();
    expect(ring({ weeklyPace: 1.11, weekly: week(62) }).alert).toEqual({ tone: "warn", text: "At this pace the weekly limit runs out before it resets in 3d 5h." });
    expect(ring({ weeklyPace: 1.5, weekly: week(91) }).alert?.tone).toBe("crit");
  });

  it("shows stale readings as last known values with a muted alert", () => {
    const r = ring({ stale: true, updatedAt: NOW - 34 * 60 });
    expect(r.rows[0]).toMatchObject({ valueText: "Last known 20% used", tone: "stale", resetText: "Reset time unknown" });
    expect(r.alert).toEqual({ tone: "muted", text: "No new reading for 34 minutes. The next poll will refresh it." });
  });

  it("explains ChatGPT reading lag on a stale ChatGPT login", () => {
    const r = ring({ stale: true, updatedAt: NOW - 34 * 60, provider: "openai-codex" });
    expect(r.alert?.text).toBe("No new reading for 34 minutes. ChatGPT readings can lag, the next poll will refresh it.");
  });

  it("says so when a stale login has no reading to show", () => {
    const r = ring({ stale: true, fiveHour: null, weekly: null, fiveHourState: "unknown" });
    expect(r.rows).toEqual([]);
    expect(r.note).toBe("No usage reading yet.");
  });

  it("explains a token error with what to do", () => {
    const r = ring({ stale: true, error: "token_error" });
    expect(r.alert?.text).toBe("Sign-in expired. Sign in to Claude again in Settings → Providers to see usage.");
    expect(r.alert?.lead).toBe("Sign-in expired.");
    expect(ring({ stale: true, error: "token_error", provider: "openai-codex" }).alert?.text).toBe("Sign-in expired. Sign in to ChatGPT again in Settings → Providers to see usage.");
  });
});

describe("sortQuotaLogins", () => {
  it("orders Claude before ChatGPT, then by account", () => {
    const sorted = sortQuotaLogins([
      login({ provider: "openai-codex", accountRef: "a" }), login({ provider: "anthropic", accountRef: "z" }), login({ provider: "anthropic", accountRef: "b" }),
    ]);
    expect(sorted.map((l) => `${l.provider}/${l.accountRef}`)).toEqual(["anthropic/b", "anthropic/z", "openai-codex/a"]);
  });
});

describe("quotaRing OpenCode Go", () => {
  const month = (usedPercent: number, status?: "limited") => ({ usedPercent, resetAt: NOW + 20 * D, ...(status ? { status } : {}) });
  const go = (over: Partial<QuotaLogin>) => quotaRing(login({ provider: "opencode-go", accountRef: "0123456789abcdef", source: "opencode-go-usage", weeklyPace: null, ...over }), NOW);

  it("names the provider and lists 5-hour, weekly and monthly rows", () => {
    const r = go({ monthly: month(40) });
    expect(r.providerName).toBe("OpenCode Go");
    expect(r.title).toBe("OpenCode Go");
    expect(r.rows.map((row) => row.label)).toEqual(["5-hour window", "Weekly", "Monthly"]);
    expect(r.rows[2]).toMatchObject({ valueText: "40% used", percent: 40, tone: "calm" });
  });

  it("is exhausted with a monthly alert when only the monthly window is at its limit", () => {
    const r = go({ weekly: null, monthly: month(100) });
    expect(r.state).toBe("exhausted");
    expect(r.alert?.text).toMatch(/^Monthly limit reached\. OpenCode Go refuses new requests/);
  });

  it("names the weekly window before the monthly one", () => {
    const r = go({ weekly: week(100, "limited"), monthly: month(100) });
    expect(r.alert?.text).toMatch(/^Weekly limit reached/);
  });

  it("orders OpenCode Go after Claude and ChatGPT", () => {
    const sorted = sortQuotaLogins([login({ provider: "opencode-go", accountRef: "a" }), login({ provider: "zzz", accountRef: "a" }), login({ provider: "openai-codex", accountRef: "a" }), login({})]);
    expect(sorted.map((l) => l.provider)).toEqual(["anthropic", "openai-codex", "opencode-go", "zzz"]);
  });

  it("works for a login with no 5-hour window", () => {
    const r = go({ fiveHour: null, fiveHourState: "absent", weekly: week(46), monthly: month(10) });
    expect(r.mainPercent).toBe(46);
    expect(r.rows.map((row) => row.label)).toEqual(["Weekly", "Monthly"]);
  });
});

describe("quotaRing Grok", () => {
  const month = (usedPercent: number) => ({ usedPercent, resetAt: NOW + 20 * D });
  const grok = (over: Partial<QuotaLogin>) => quotaRing(login({ provider: "grok", accountRef: "0123456789abcdef", source: "grok-billing", fiveHour: null, fiveHourState: "absent", weekly: null, monthly: null, weeklyPace: null, ...over }), NOW);

  it("shows a monthly-only login: main arc, one row, no 5-hour note, readable aria label", () => {
    const r = grok({ monthly: month(42) });
    expect(r.providerName).toBe("Grok");
    expect(r.mainPercent).toBe(42);
    expect(r.mainTone).toBe("calm");
    expect(r.rows.map((row) => row.label)).toEqual(["Monthly"]);
    expect(r.note).toBeNull();
    expect(r.ariaLabel).toBe("Grok: monthly limit 42% used, no 5-hour limit");
  });

  it("shows a weekly-only login", () => {
    const r = grok({ weekly: week(80) });
    expect(r.mainPercent).toBe(80);
    expect(r.mainTone).toBe("warn");
    expect(r.rows.map((row) => row.label)).toEqual(["Weekly"]);
    expect(r.note).toBeNull();
    expect(r.ariaLabel).toBe("Grok: weekly limit 80% used, no 5-hour limit");
  });

  it("points an expired sign-in at `grok login`", () => {
    const r = grok({ monthly: month(42), error: "token_error" });
    expect(r.state).toBe("error");
    expect(r.alert?.text).toBe("Grok sign-in expired. Run `grok login` on this machine to see usage.");
    expect(r.ariaLabel).toBe("Grok: usage unavailable, sign-in expired");
  });

  it("orders Grok after OpenCode Go", () => {
    const sorted = sortQuotaLogins([login({ provider: "grok", accountRef: "a" }), login({ provider: "opencode-go", accountRef: "a" }), login({})]);
    expect(sorted.map((l) => l.provider)).toEqual(["anthropic", "opencode-go", "grok"]);
  });
});

describe("quotaRing antigravity", () => {
  it("titles a model group ring with the provider and group", () => {
    const r = ring({ provider: "antigravity", accountRef: "gemini", plan: "Gemini", source: "agy-usage" });
    expect(r.title).toBe("Antigravity · Gemini");
    expect(r.providerName).toBe("Antigravity");
  });

  it("notes a weekly-only group", () => {
    const r = ring({ provider: "antigravity", accountRef: "gemini", plan: "Gemini", fiveHour: null, fiveHourState: "absent", weekly: week(10) });
    expect(r.note).toBe("No 5-hour limit on this plan.");
    expect(r.rows.map((row) => row.label)).toEqual(["Weekly"]);
  });

  it("shows fresh 0% usage with no reset deadline as live, not out of date", () => {
    const r = ring({ provider: "antigravity", accountRef: "claude-gpt", plan: "Claude/GPT", fiveHour: { usedPercent: 0, resetAt: 0 }, weekly: { usedPercent: 0, resetAt: 0 } });
    expect(r.state).toBe("ok");
    expect(r.rows.map((row) => [row.valueText, row.resetText])).toEqual([["0% used", "No reset scheduled"], ["0% used", "No reset scheduled"]]);
  });

  it("sorts after Claude and ChatGPT", () => {
    const sorted = sortQuotaLogins([login({ provider: "antigravity", accountRef: "gemini" }), login({ provider: "openai-codex" }), login({ provider: "anthropic" })]);
    expect(sorted.map((l) => l.provider).slice(0, 2)).toEqual(["anthropic", "openai-codex"]);
  });
});

describe("quotaRing with usage left", () => {
  const left = (over: Partial<QuotaLogin>) => quotaRing(login(over), NOW, "left");

  it("fills arcs and bars with the share left, keeping tones on the share used", () => {
    const r = left({ fiveHour: five(38), weekly: week(92) });
    expect(r.mainPercent).toBe(62);
    expect(r.mainTone).toBe("calm");
    expect(r.innerPercent).toBe(8);
    expect(r.innerTone).toBe("crit");
    expect(r.rows.map((row) => [row.valueText, row.percent, row.tone])).toEqual([["62% left", 62, "calm"], ["8% left", 8, "crit"]]);
    expect(r.ariaLabel).toBe("Claude: 5-hour window 62% left, weekly 8% left");
  });

  it("empties the main arc when a limit is reached", () => {
    const r = left({ fiveHour: five(100) });
    expect(r.state).toBe("exhausted");
    expect(r.mainPercent).toBe(0);
    expect(r.mainTone).toBe("crit");
  });

  it("words stale and weekly-only readings as left too", () => {
    expect(left({ stale: true, updatedAt: NOW - 60 }).rows[0]?.valueText).toBe("Last known 80% left");
    expect(left({ fiveHour: null, fiveHourState: "absent", weekly: week(46) }).ariaLabel).toBe("Claude: weekly limit 54% left, no 5-hour limit");
  });

  it("clamps readings above 100% used to 0% left", () => {
    expect(left({ fiveHour: five(104) }).rows[0]).toMatchObject({ valueText: "0% left", percent: 0 });
  });
});

describe("quotaRings", () => {
  const agy = (accountRef: string, plan: string, over: Partial<QuotaLogin> = {}) =>
    login({ provider: "antigravity", accountRef, plan, source: "agy-usage", ...over });

  it("keeps one ring per account for other providers, in rail order", () => {
    const keys = quotaRings([login({ provider: "grok", accountRef: "g" }), login({ accountRef: "b" }), login({ accountRef: "a" })], NOW).map((r) => r.key);
    expect(keys).toEqual(["anthropic:a", "anthropic:b", "grok:g"]);
  });

  it("merges Antigravity model groups into one ring at the provider's rail position", () => {
    const rings = quotaRings([agy("gemini", "Gemini"), login({ provider: "grok", accountRef: "g" }), agy("claude-gpt", "Claude/GPT"), login({})], NOW);
    expect(rings.map((r) => r.key)).toEqual(["anthropic:host", "grok:g", "antigravity"]);
    const merged = rings[2]!;
    expect(merged.title).toBe("Antigravity");
    expect(merged.rows).toEqual([]);
    expect(merged.sections?.map((s) => [s.key, s.title, s.rows.map((row) => row.label)])).toEqual([
      ["gemini", "Gemini", ["5-hour window", "Weekly"]],
      ["claude-gpt", "Claude/GPT", ["5-hour window", "Weekly"]],
    ]);
  });

  it("draws the group closest to its limit", () => {
    const [ring] = quotaRings([
      agy("gemini", "Gemini", { fiveHour: five(30), weekly: week(40) }),
      agy("claude-gpt", "Claude/GPT", { fiveHour: five(10), weekly: week(80) }),
    ], NOW);
    expect(ring).toMatchObject({ mainPercent: 10, innerPercent: 80, innerTone: "warn" });
  });

  it("draws an exhausted group over a busier one, and names the group in its alert", () => {
    const [ring] = quotaRings([
      agy("gemini", "Gemini", { fiveHour: five(95), weekly: week(95) }),
      agy("claude-gpt", "Claude/GPT", { fiveHour: five(100, "rejected") }),
    ], NOW);
    expect(ring).toMatchObject({ state: "exhausted", mainPercent: 100, mainTone: "crit" });
    expect(ring!.sections![1]!.alert?.text).toMatch(/^5-hour limit reached\. Antigravity refuses new requests for Claude\/GPT models until it resets/);
    expect(ring!.sections![0]!.alert).toBeNull();
  });

  it("shows the error badge only when every group fails, and keeps each group's error in its section", () => {
    const failed = { error: "network", fiveHour: null, weekly: null };
    const [mixed] = quotaRings([agy("gemini", "Gemini", failed), agy("claude-gpt", "Claude/GPT")], NOW);
    expect(mixed!.state).toBe("ok");
    expect(mixed!.sections!.find((s) => s.key === "gemini")!.alert?.lead).toBe("Could not reach the provider.");
    const [broken] = quotaRings([agy("gemini", "Gemini", failed), agy("claude-gpt", "Claude/GPT", failed)], NOW);
    expect(broken!.state).toBe("error");
  });

  it("reports the latest update of any group", () => {
    const [ring] = quotaRings([agy("gemini", "Gemini", { updatedAt: NOW - 600 }), agy("claude-gpt", "Claude/GPT", { updatedAt: NOW - 60 })], NOW);
    expect(ring!.updated).toBe(quotaRing(login({ updatedAt: NOW - 60 }), NOW).updated);
  });
});
