import { configuredPlatformName } from "./capabilities";
import type { QuotaDisplay, QuotaLogin, QuotaWindow } from "../api/model-quota";
import { resetText, untilText, updatedText } from "./quota-format";

export type QuotaTone = "calm" | "warn" | "crit";
export type QuotaRingState = "ok" | "exhausted" | "stale" | "error";
export type QuotaRow = { label: string; valueText: string; percent: number; tone: QuotaTone | "stale"; resetText: string };
export type QuotaAlert = { tone: "crit" | "warn" | "muted"; text: string; lead?: string };
/** One model group of a subscription that meters groups separately, e.g. Antigravity's Gemini and Claude/GPT. */
export type QuotaSection = { key: string; title: string; rows: QuotaRow[]; note: string | null; alert: QuotaAlert | null };
export type QuotaRingModel = {
  key: string;
  provider: string;
  providerName: string;
  /** Card header: "Claude" or "ChatGPT · Plus"; plan only when the gateway reports one. */
  title: string;
  plan: string | null;
  state: QuotaRingState;
  mainPercent: number | null;
  mainTone: QuotaTone;
  innerPercent: number | null;
  innerTone: QuotaTone;
  ariaLabel: string;
  /** The numbers part of the aria label, without the "Claude Max:" prefix. */
  summary: string;
  rows: QuotaRow[];
  note: string | null;
  alert: QuotaAlert | null;
  /** Set on a merged ring: the card shows one section per model group instead of `rows`. */
  sections?: QuotaSection[];
  updated: string;
};

const PROVIDER_NAMES: Record<string, string> = { anthropic: "Claude", "openai-codex": "ChatGPT", "opencode-go": "OpenCode Go", grok: "Grok", antigravity: "Antigravity" };
const PROVIDER_ORDER = Object.keys(PROVIDER_NAMES);
/**
 * Providers whose logins are model groups of one subscription, not separate accounts:
 * the rail shows one ring for all of them (see `quotaRings`).
 */
const GROUPED_PROVIDERS = new Set(["antigravity"]);
/** CLI-login providers: signing in again happens in the CLI, not in Settings. */
const PROVIDER_ERROR_TEXT: Record<string, Record<string, string>> = {
  grok: { token_error: "Grok sign-in expired. Run `grok login` on this machine to see usage." },
};
const ERROR_TEXT: Record<string, { short: string; text: string }> = {
  token_error: { short: "sign-in expired", text: "Sign-in expired. Sign in to {provider} again in Settings → Providers to see usage." },
  no_account: { short: "no account", text: "No account found. Sign in to {provider} in Settings → Providers to see usage." },
  network: { short: "network error", text: "Could not reach the provider. The next poll will retry." },
  timeout: { short: "request timed out", text: "The usage request timed out. The next poll will retry." },
  rate_limited: { short: "rate limited", text: "The provider rate-limited the usage request. The next poll will retry." },
  http_error: { short: "provider error", text: "The provider returned an error. The next poll will retry." },
  invalid_payload: { short: "unreadable response", text: "The provider sent a usage reading {platform} could not read." },
};

/** The share a ring or bar shows: used, or left when the gateway is set to show usage left. */
export const shownPercent = (usedPercent: number, display: QuotaDisplay) =>
  Math.max(0, Math.min(100, Math.round(display === "left" ? 100 - usedPercent : usedPercent)));
/** Tones always follow the share used, so little left still reads as critical. */
export const toneFor = (percent: number): QuotaTone => (percent >= 90 ? "crit" : percent >= 75 ? "warn" : "calm");
const atLimit = (window: QuotaWindow | null) => !!window && (window.usedPercent >= 100 || window.status === "rejected" || window.status === "limited");
const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Fixed rail order: provider (Claude, ChatGPT, then others), then account. */
export function sortQuotaLogins(logins: QuotaLogin[]): QuotaLogin[] {
  const rank = (provider: string) => { const i = PROVIDER_ORDER.indexOf(provider); return i < 0 ? PROVIDER_ORDER.length : i; };
  return [...logins].sort((a, b) => rank(a.provider) - rank(b.provider) || a.provider.localeCompare(b.provider) || a.accountRef.localeCompare(b.accountRef));
}

/** Rail rings in rail order, with a grouped provider's model groups merged into one ring. */
export function quotaRings(logins: QuotaLogin[], now: number, display: QuotaDisplay = "used"): QuotaRingModel[] {
  // A grouped provider holds its rail position with its provider id.
  const order: (QuotaLogin | string)[] = [];
  for (const login of sortQuotaLogins(logins)) {
    if (!GROUPED_PROVIDERS.has(login.provider)) order.push(login);
    else if (!order.includes(login.provider)) order.push(login.provider);
  }
  // Sections follow the gateway's order, which is the CLI's own (Antigravity lists Gemini first).
  const inputOrder = (provider: string) => logins.filter((login) => login.provider === provider);
  return order.map((entry) => typeof entry === "string" ? mergedRing(entry, inputOrder(entry), now, display) : quotaRing(entry, now, display));
}

const STATE_RANK: Record<QuotaRingState, number> = { exhausted: 3, ok: 2, stale: 1, error: 0 };
/** How close a group is to its limit: a limit reached first, then the highest share used of any window. */
const pressure = (login: QuotaLogin, ring: QuotaRingModel) =>
  STATE_RANK[ring.state] * 1000 + Math.max(...[login.fiveHour, login.weekly, login.monthly].map((window) => window?.usedPercent ?? 0));

/**
 * One ring for a provider's model groups: it draws the group closest to its limit (so it is an
 * error ring only when every group is), and the card lists every group.
 */
function mergedRing(provider: string, logins: QuotaLogin[], now: number, display: QuotaDisplay): QuotaRingModel {
  const parts = logins.map((login) => {
    const label = login.plan ?? login.accountRef;
    return { login, label, ring: quotaRing({ ...login, plan: undefined }, now, display, `for ${label} models`) };
  });
  const tightest = parts.reduce((best, part) => pressure(part.login, part.ring) > pressure(best.login, best.ring) ? part : best);
  const providerName = tightest.ring.providerName;
  const latest = Math.max(...logins.map((login) => login.updatedAt ?? -Infinity));
  const summary = parts.map(({ label, ring }) => `${label} ${ring.summary}`).join("; ");
  return {
    ...tightest.ring,
    key: provider,
    title: providerName,
    ariaLabel: `${providerName}: ${summary}`,
    summary,
    rows: [],
    note: null,
    alert: null,
    sections: parts.map(({ login, label, ring }) => ({ key: login.accountRef, title: label, rows: ring.rows, note: ring.note, alert: ring.alert })),
    updated: updatedText(Number.isFinite(latest) ? latest : null, now),
  };
}

export function quotaRing(login: QuotaLogin, now: number, display: QuotaDisplay = "used", scope = "on this login"): QuotaRingModel {
  const shown = (window: QuotaWindow) => shownPercent(window.usedPercent, display);
  const word = display === "left" ? "left" : "used";
  const providerName = PROVIDER_NAMES[login.provider] ?? login.provider;
  const plan = login.plan ? capitalise(login.plan) : null;
  const who = plan ? `${providerName} ${plan}` : providerName;
  const { fiveHour, weekly, monthly } = login;
  const hasFiveHour = login.fiveHourState !== "absent" && fiveHour !== null;
  const real = login.error !== null && login.error !== "never_seen";
  const noWindows = fiveHour === null && weekly === null && monthly === null;
  const state: QuotaRingState = real ? "error"
    : login.stale || login.fiveHourState === "unknown" || noWindows ? "stale"
    : login.fiveHourState === "exhausted" || atLimit(fiveHour) || atLimit(weekly) || atLimit(monthly) ? "exhausted"
    : "ok";
  const live = state === "ok" || state === "exhausted";
  const main = hasFiveHour ? fiveHour : weekly ?? monthly;
  const mainPercent = !live || !main ? null : state === "exhausted" ? (display === "left" ? 0 : 100) : shown(main);
  const innerRaw = live && hasFiveHour && weekly && weekly.usedPercent >= 75 ? weekly.usedPercent : null;
  const inner = innerRaw === null ? null : shown(weekly!);

  const windows: [string, QuotaWindow][] = [];
  if (hasFiveHour) windows.push(["5-hour window", fiveHour]);
  if (weekly) windows.push(["Weekly", weekly]);
  if (monthly) windows.push(["Monthly", monthly]);
  const stale = state === "stale";
  const rows: QuotaRow[] = state === "error" ? [] : windows.map(([label, window]) => {
    const percent = shown(window);
    return stale
      ? { label, valueText: `Last known ${percent}% ${word}`, percent, tone: "stale", resetText: "Reset time unknown" }
      : { label, valueText: `${percent}% ${word}`, percent, tone: toneFor(window.usedPercent), resetText: window.resetAt === 0 ? "No reset scheduled" : resetText(window.resetAt - now) };
  });

  let alert: QuotaRingModel["alert"] = null;
  let note: string | null = null;
  if (state === "error") {
    const full = PROVIDER_ERROR_TEXT[login.provider]?.[login.error!] ?? ERROR_TEXT[login.error!]?.text.replace(/\{(provider|platform)\}/g, (_, field) => field === "provider" ? providerName : configuredPlatformName()) ?? `Usage is unavailable (${login.error}).`;
    const dot = full.indexOf(". ");
    alert = dot > 0 ? { tone: "muted", lead: full.slice(0, dot + 1), text: full } : { tone: "muted", text: full };
  }
  else if (stale) {
    if (rows.length === 0) note = "No usage reading yet.";
    if (login.updatedAt !== null) {
      const minutes = Math.max(1, Math.floor((now - login.updatedAt) / 60));
      alert = { tone: "muted", text: `No new reading for ${minutes} minute${minutes === 1 ? "" : "s"}. ${login.provider === "openai-codex" ? "ChatGPT readings can lag, the next" : "The next"} poll will refresh it.` };
    }
  } else {
    if (login.fiveHourState === "absent" && login.provider !== "grok") note = "No 5-hour limit on this plan.";
    if (state === "exhausted") {
      const fiveHourHit = login.fiveHourState === "exhausted" || (hasFiveHour && atLimit(fiveHour));
      const [name, window] = fiveHourHit ? ["5-hour", fiveHour] : weekly && (atLimit(weekly) || !atLimit(monthly)) ? ["Weekly", weekly] : ["Monthly", monthly];
      alert = { tone: "crit", text: `${name} limit reached. ${providerName} refuses new requests ${scope} until it resets ${untilText(window!.resetAt - now)}.` };
    } else if (weekly && login.weeklyPace !== null && login.weeklyPace > 1.1) {
      alert = { tone: weekly.usedPercent >= 90 ? "crit" : "warn", text: `At this pace the weekly limit runs out before it resets ${untilText(weekly.resetAt - now)}.` };
    }
  }

  const numbers = state === "error" ? `usage unavailable, ${ERROR_TEXT[login.error!]?.short ?? login.error}`
    : stale ? "usage reading out of date"
    : hasFiveHour ? `5-hour window ${shown(fiveHour)}% ${word}${weekly ? `, weekly ${shown(weekly)}% ${word}` : ""}`
    : `${weekly ? "weekly" : "monthly"} limit ${shown(main!)}% ${word}, no 5-hour limit`;

  return {
    key: `${login.provider}:${login.accountRef}`,
    provider: login.provider,
    providerName,
    title: plan ? `${providerName} · ${plan}` : providerName,
    plan,
    state,
    mainPercent,
    mainTone: state === "exhausted" ? "crit" : !main || mainPercent === null ? "calm" : toneFor(main.usedPercent),
    innerPercent: inner,
    innerTone: innerRaw === null ? "calm" : toneFor(innerRaw),
    ariaLabel: `${who}: ${numbers}`,
    summary: numbers,
    rows,
    note,
    alert,
    updated: updatedText(login.updatedAt, now),
  };
}
