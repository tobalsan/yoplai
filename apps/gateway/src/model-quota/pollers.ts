import type { LoginIdentity, QuotaSource, QuotaWindow, RuntimeQuota } from "@mage/shared";
import {
  describeRefreshError,
  type OAuthTokenLookup,
} from "../sdk/container/oauth-tokens.js";
import {
  CLAUDE_HEADER_IDLE_SECONDS,
  QUOTA_AGY_TIMEOUT_MS,
  QUOTA_CLI_USAGE_ABORT_GRACE_MS,
  QUOTA_CLI_USAGE_TIMEOUT_MS,
  QUOTA_MAX_BACKOFF_SECONDS,
  QUOTA_POLL_INTERVAL_SECONDS,
  QUOTA_REQUEST_TIMEOUT_MS,
  QUOTA_STALE_ALERT_SECONDS,
} from "./constants.js";
import {
  apiKeyIdentity,
  CLAUDE_CODE_CLI_IDENTITY,
  extractCodexAccountId,
  grokIdentity,
  resolveLoginIdentity,
  type QuotaCredential,
} from "./identity.js";
import { type GrokLogin } from "./grok-cli-login.js";
import type { CliOAuthLogin } from "./cli-oauth-login.js";
import {
  parseClaudeUsage,
  parseGrokBilling,
  parseGrokCliUsage,
  parseOpenCodeGoUsage,
  parseWhamUsage,
  type UsageValidationIssue,
} from "./parsers.js";
import type { QuotaStore } from "./store.js";

type Provider = "anthropic" | "openai-codex" | "opencode-go" | "grok" | "antigravity";
const ANTIGRAVITY = "antigravity";
type ProviderEntry = {
  provider: Provider;
  source: QuotaSource;
  auth: "oauth" | "api-key" | "cli-login";
  url: string;
  /** `secret` is the OAuth access token, the API key or the CLI login key; `account` is Codex only. */
  buildHeaders: (secret: string, account?: string) => Record<string, string>;
  parse: (payload: unknown, observedAt: number) => ReturnType<typeof parseClaudeUsage>;
};
const bearer = (secret: string) => ({
  Authorization: `Bearer ${secret}`,
  Accept: "application/json",
});
const PROVIDERS: ProviderEntry[] = [
  {
    provider: "anthropic",
    source: "usage-endpoint",
    auth: "oauth",
    url: "https://api.anthropic.com/api/oauth/usage",
    buildHeaders: (secret) => ({
      ...bearer(secret),
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": "claude-cli/2.1.280 (external, cli)",
    }),
    parse: parseClaudeUsage,
  },
  {
    provider: "openai-codex",
    source: "wham-usage",
    auth: "oauth",
    url: "https://chatgpt.com/backend-api/wham/usage",
    buildHeaders: (secret, account) => ({
      ...bearer(secret),
      "ChatGPT-Account-Id": account!,
    }),
    parse: parseWhamUsage,
  },
  {
    provider: "opencode-go",
    source: "opencode-go-usage",
    auth: "api-key",
    url: "https://opencode.ai/zen/go/v1/usage",
    buildHeaders: (secret) => bearer(secret.trim()),
    parse: parseOpenCodeGoUsage,
  },
  {
    provider: "grok",
    source: "grok-billing",
    auth: "cli-login",
    url: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
    buildHeaders: (secret) => ({
      ...bearer(secret),
      "x-xai-token-auth": "xai-grok-cli",
    }),
    parse: parseGrokBilling,
  },
];
type QuotaLogEvent = {
  provider: Provider;
  source: QuotaSource;
  outcome: "success" | "error" | "stale";
  level?: "error";
  ageSeconds?: number;
  errorKind?: string;
  /** Sanitized refresh error text, only for `token_error`. */
  error?: string;
  httpStatus?: number;
  reason?: "not_json" | "shape";
  shape?: {
    type: string;
    keys?: Record<string, string>;
    issues: UsageValidationIssue[];
  };
};

function payloadShape(
  payload: unknown,
  issues: UsageValidationIssue[]
): NonNullable<QuotaLogEvent["shape"]> {
  const typeOf = (value: unknown): string =>
    value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  return {
    type: typeOf(payload),
    ...(payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload)
      ? {
          keys: Object.fromEntries(
            Object.keys(payload)
              .filter(
                (key) =>
                  /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) &&
                  !["__proto__", "constructor", "prototype"].includes(key)
              )
              .slice(0, 20)
              .map((key) => [
                key,
                typeOf((payload as Record<string, unknown>)[key]),
              ])
          ),
        }
      : {}),
    issues,
  };
}
type PollerDeps = {
  store: QuotaStore;
  readCredential: (provider: string) => QuotaCredential | undefined;
  /** Distinct literal API keys currently available for an API-key provider. */
  listApiKeys?: (provider: string) => Promise<string[]>;
  /** The saved CLI login of a CLI-login provider; `undefined` when absent or not allowed. */
  readCliLogin?: (provider: string) => GrokLogin | undefined;
  /**
   * The JSON printed by `grok usage --json`; `undefined` when the CLI is not available
   * (not installed, signed out, or not allowed). Rejects when the command fails, and with
   * `CliUsageRevoked` when the runtime was replaced or disallowed during the call.
   */
  readCliUsage?: (provider: "grok", signal: AbortSignal) => Promise<unknown>;
  /** The Codex or Claude Code CLI login, used only while Mage has no OAuth login for the provider. */
  readCliOAuthLogin?: (provider: string) => Promise<CliOAuthLogin | undefined>;
  resolveToken: (
    provider: string,
    allowedProviders: readonly string[]
  ) => Promise<OAuthTokenLookup>;
  /** The loaded extension runtime with this id; its optional `quota` hook feeds Antigravity. */
  agentRuntime?: (id: string) => { quota?(signal?: AbortSignal): Promise<RuntimeQuota | undefined> } | undefined;
  fetch: typeof fetch;
  now: () => number;
  log: (event: QuotaLogEvent) => void;
};

/**
 * Thrown by `readCliUsage` when the CLI's runtime was replaced or disallowed during the run:
 * the poller ends the cycle with no reading and no fallback.
 */
export class CliUsageRevoked extends Error {
  constructor() {
    super("cli_usage_revoked");
  }
}

export function createQuotaPollers(deps: PollerDeps) {
  let timer: ReturnType<typeof setInterval> | undefined;
  // Bumped by stop(), so a lookup that outlives its run (a Keychain prompt, say) sends nothing.
  let run = 0;
  // Poll state is per login: provider + account ref (OAuth providers have one).
  const notBefore = new Map<string, number>();
  const backoff = new Map<string, number>();
  const controllers = new Map<string, AbortController>();
  const failureLogged = new Set<string>();
  const activeRefs = new Map<Provider, Set<string>>();
  const staleEpisodes = new Map<
    string,
    { firstSeen: number; alerted: boolean }
  >();
  function episode(identity: LoginIdentity) {
    const key = JSON.stringify([identity.provider, identity.accountRef]);
    let state = staleEpisodes.get(key);
    if (!state) {
      state = { firstSeen: deps.now(), alerted: false };
      staleEpisodes.set(key, state);
    }
    return state;
  }
  function checkStale(
    identity: LoginIdentity,
    provider: Provider,
    source: QuotaSource
  ) {
    if (!timer) return;
    const state = episode(identity);
    const snapshot = deps.store.get(identity);
    if (snapshot.status === "known") state.alerted = false;
    const ageSeconds = Math.max(
      0,
      deps.now() - (snapshot.updatedAt ?? state.firstSeen)
    );
    if (ageSeconds > QUOTA_STALE_ALERT_SECONDS && !state.alerted) {
      state.alerted = true;
      deps.log({
        level: "error",
        provider,
        source,
        outcome: "stale",
        ageSeconds,
        errorKind: snapshot.errorKind ?? "never_seen",
      });
    }
  }
  function hasReading(identity: LoginIdentity): boolean {
    return deps.store.get(identity).updatedAt !== undefined;
  }
  let agyController: AbortController | undefined;
  let agyVisible = false;
  function agyHide(errorKind: string) {
    deps.store.clearProvider(ANTIGRAVITY);
    if (agyVisible)
      deps.log({ provider: ANTIGRAVITY, source: "agy-usage", outcome: "error", errorKind });
    agyVisible = false;
  }
  async function pollAntigravity(): Promise<void> {
    if (agyController) return;
    let runtime: ReturnType<NonNullable<PollerDeps["agentRuntime"]>>;
    try {
      runtime = deps.agentRuntime?.(ANTIGRAVITY);
    } catch {
      runtime = undefined;
    }
    // No runtime or hook (extension removed): no ring, nothing to call, no backoff.
    if (!runtime?.quota) return agyHide("no_runtime");
    if (deps.now() < (notBefore.get(ANTIGRAVITY) ?? 0)) return;
    const controller = new AbortController();
    agyController = controller;
    const timeout = setTimeout(() => controller.abort(), QUOTA_AGY_TIMEOUT_MS);
    try {
      const aborted = new Promise<never>((_, reject) =>
        controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      );
      const observedAt = deps.now();
      const report = await Promise.race([runtime.quota(controller.signal), aborted]);
      if (!timer) return;
      if (!report?.groups.length) throw new Error("no_report");
      // Replace the whole set so a group that is no longer reported loses its ring.
      deps.store.clearProvider(ANTIGRAVITY);
      for (const group of report.groups) {
        deps.store.record(
          { provider: ANTIGRAVITY, accountRef: group.id },
          "agy-usage",
          group.windows,
          observedAt,
          group.label
        );
      }
      backoff.delete(ANTIGRAVITY);
      notBefore.delete(ANTIGRAVITY);
      if (!agyVisible) deps.log({ provider: ANTIGRAVITY, source: "agy-usage", outcome: "success" });
      agyVisible = true;
    } catch {
      if (!timer) return;
      const delay = Math.min((backoff.get(ANTIGRAVITY) ?? QUOTA_POLL_INTERVAL_SECONDS) * 2, QUOTA_MAX_BACKOFF_SECONDS);
      backoff.set(ANTIGRAVITY, delay);
      notBefore.set(ANTIGRAVITY, deps.now() + delay);
      agyHide(controller.signal.aborted ? "timeout" : "no_report");
    } finally {
      clearTimeout(timeout);
      agyController = undefined;
    }
  }
  async function pollAll(): Promise<void> {
    await Promise.all([
      pollAntigravity(),
      ...PROVIDERS.map(async (entry) => {
        if (entry.auth === "oauth") return pollOAuth(entry);
        if (entry.auth === "cli-login") return pollCliLogin(entry);
        const started = run;
        let keys: string[] = [];
        try {
          keys = (await deps.listApiKeys?.(entry.provider)) ?? [];
        } catch {
          keys = [];
        }
        if (started !== run) return;
        activeRefs.set(
          entry.provider,
          new Set(keys.map((key) => apiKeyIdentity(entry.provider, key).accountRef))
        );
        await Promise.all(keys.map((key) => poll(entry, key)));
      }),
    ]);
  }
  function readCliLogin(provider: Provider): { login: GrokLogin; identity: LoginIdentity } | undefined {
    let login: GrokLogin | undefined;
    try {
      login = deps.readCliLogin?.(provider);
    } catch {
      login = undefined;
    }
    const identity = login && grokIdentity(login.userId);
    return login && identity ? { login, identity } : undefined;
  }
  /**
   * One Grok cycle: the CLI's own `grok usage --json` first, which works for every sign-in
   * (the Cursor one included), then the billing endpoint for an xAI login only.
   */
  async function pollCliLogin(entry: (typeof PROVIDERS)[number]): Promise<void> {
    const started = run;
    const first = readCliLogin(entry.provider);
    activeRefs.set(entry.provider, new Set(first ? [first.identity.accountRef] : []));
    if (!first) return;
    const { identity } = first;
    const cliSource = "grok-usage";
    const cli = await readGrokCliUsage(identity);
    if (started !== run || !timer || cli.kind === "skip") return;
    // The login can change, or stop being allowed, while the CLI runs: discard the result.
    const current = readCliLogin(entry.provider);
    if (!current || current.identity.accountRef !== identity.accountRef) return;
    const { login } = current;
    if (cli.kind === "ok") {
      deps.store.record(identity, cliSource, cli.windows, cli.observedAt, cli.planLabel);
      failureLogged.delete(JSON.stringify([entry.provider, identity.accountRef, cliSource]));
      deps.log({ provider: entry.provider, source: cliSource, outcome: "success" });
      checkStale(identity, entry.provider, cliSource);
      return;
    }
    if (cli.kind === "error") logCliFailure(entry.provider, identity, cli);
    // The CLI reading is now out of date, so a failed fallback cannot leave it showing.
    const seen = hasReading(identity);
    if (seen) deps.store.markError(identity, cliSource, cli.errorKind);
    // An expired login makes no request; the CLI refreshes its own login.
    if (login.expired) {
      if (seen) deps.store.markError(identity, entry.source, "token_error");
    } else if (login.billing) {
      // Only an xAI login is accepted by the billing endpoint; a Cursor key gets a 401.
      return poll(entry, login.key, identity); // runs its own stale check
    }
    if (seen) checkStale(identity, entry.provider, cliSource);
  }
  type CliUsageResult =
    | { kind: "skip" } // a run in flight, or the runtime changed under it
    | { kind: "ok"; windows: QuotaWindow[]; planLabel?: string; observedAt: number }
    | { kind: "unavailable"; errorKind: "no_cli" }
    | { kind: "error"; errorKind: string; shape?: QuotaLogEvent["shape"] };
  /** Runs `grok usage --json` under a 30 s timeout; aborted by stop(). */
  async function readGrokCliUsage(identity: LoginIdentity): Promise<CliUsageResult> {
    if (!deps.readCliUsage) return { kind: "unavailable", errorKind: "no_cli" };
    const key = JSON.stringify(["grok", identity.accountRef, "grok-usage"]);
    if (controllers.has(key)) return { kind: "skip" };
    const controller = new AbortController();
    controllers.set(key, controller);
    const timeout = setTimeout(() => controller.abort(), QUOTA_CLI_USAGE_TIMEOUT_MS);
    let grace: ReturnType<typeof setTimeout> | undefined;
    try {
      const observedAt = deps.now();
      type Settled = { ok: true; value: unknown } | { ok: false; error: unknown };
      const settled: Promise<Settled> = deps.readCliUsage("grok", controller.signal).then(
        (value) => ({ ok: true, value }),
        (error: unknown) => ({ ok: false, error })
      );
      const aborted = new Promise<void>((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(), { once: true })
      );
      let outcome = await Promise.race([settled, aborted.then(() => undefined)]);
      // After an abort, give the call a moment to say how it ended (CliUsageRevoked, say),
      // without waiting forever on one that ignores its signal.
      outcome ??= await Promise.race([
        settled,
        new Promise<Settled>((resolve) => {
          grace = setTimeout(() => resolve({ ok: false, error: new Error("timeout") }), QUOTA_CLI_USAGE_ABORT_GRACE_MS);
        }),
      ]);
      if (!outcome.ok && outcome.error instanceof CliUsageRevoked) return { kind: "skip" };
      if (!outcome.ok || controller.signal.aborted)
        return { kind: "error", errorKind: controller.signal.aborted ? "timeout" : "cli_error" };
      const payload = outcome.value;
      if (payload === undefined) return { kind: "unavailable", errorKind: "no_cli" };
      const parsed = parseGrokCliUsage(payload, observedAt);
      if (!parsed.ok)
        return { kind: "error", errorKind: "invalid_payload", shape: payloadShape(payload, parsed.issues ?? []) };
      return {
        kind: "ok",
        windows: parsed.windows,
        observedAt,
        ...(parsed.planLabel === undefined ? {} : { planLabel: parsed.planLabel }),
      };
    } finally {
      clearTimeout(timeout);
      if (grace) clearTimeout(grace);
      if (controllers.get(key) === controller) controllers.delete(key);
    }
  }
  /** One log line per failure streak; the billing fallback logs its own outcome. */
  function logCliFailure(
    provider: Provider,
    identity: LoginIdentity,
    failure: Extract<CliUsageResult, { kind: "error" }>
  ) {
    const key = JSON.stringify([provider, identity.accountRef, "grok-usage"]);
    if (failureLogged.has(key)) return;
    failureLogged.add(key);
    deps.log({
      provider,
      source: "grok-usage",
      outcome: "error",
      errorKind: failure.errorKind,
      ...(failure.errorKind === "invalid_payload"
        ? { reason: "shape" as const, ...(failure.shape ? { shape: failure.shape } : {}) }
        : {}),
    });
  }
  /** Mage's own OAuth login first; the provider's CLI login only when Mage has none. */
  async function pollOAuth(entry: ProviderEntry, forced = false): Promise<void> {
    let credential: QuotaCredential | undefined;
    try {
      credential = deps.readCredential(entry.provider);
    } catch {
      credential = undefined;
    }
    if (credential?.type === "oauth" || !deps.readCliOAuthLogin) {
      // No CLI login in use: activity follows the Mage credential again.
      activeRefs.delete(entry.provider);
      return poll(entry, undefined, undefined, forced);
    }
    const started = run;
    let login: CliOAuthLogin | undefined;
    try {
      login = await deps.readCliOAuthLogin(entry.provider);
    } catch {
      login = undefined;
    }
    // Stopped while the lookup ran (a Keychain read can wait on a prompt): send nothing.
    if (started !== run) return;
    // Mage signed in while the lookup ran: its own login wins, and the CLI token is not sent.
    let signedIn = false;
    try {
      signedIn = deps.readCredential(entry.provider)?.type === "oauth";
    } catch {
      signedIn = false;
    }
    if (signedIn) {
      activeRefs.delete(entry.provider);
      return poll(entry, undefined, undefined, forced);
    }
    // A Codex login is keyed by its ChatGPT account, so a different account never shares a ring.
    const identity = !login
      ? undefined
      : entry.provider === "anthropic"
        ? CLAUDE_CODE_CLI_IDENTITY
        : resolveLoginIdentity(entry.provider, { type: "oauth", access: login.accessToken });
    activeRefs.set(entry.provider, new Set(identity ? [identity.accountRef] : []));
    if (!login || !identity) return;
    // An expired login makes no request; the CLI refreshes its own login.
    if (login.expired) {
      if (hasReading(identity)) deps.store.markError(identity, entry.source, "token_error");
      return;
    }
    return poll(entry, login.accessToken, identity, forced);
  }
  async function poll(
    entry: ProviderEntry,
    apiKey?: string,
    loginIdentity?: LoginIdentity,
    forced = false
  ): Promise<void> {
    const { provider, source } = entry;
    const started = run;
    // A key or CLI login token is sent as is; only Mage's own OAuth login is resolved and refreshed.
    const direct = entry.auth !== "oauth" || apiKey !== undefined;
    const cliLogin = entry.auth === "cli-login" || (entry.auth === "oauth" && direct);
    const apiIdentity = apiKey
      ? (loginIdentity ?? apiKeyIdentity(provider, apiKey))
      : undefined;
    const loginKey = JSON.stringify([provider, apiIdentity?.accountRef ?? "oauth"]);
    if (controllers.has(loginKey)) return;
    let identity: LoginIdentity | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let errorKind = "network";
    let httpStatus: number | undefined;
    let reason: QuotaLogEvent["reason"];
    let shape: QuotaLogEvent["shape"];
    const controller = new AbortController();
    controllers.set(loginKey, controller);
    try {
      if (apiIdentity) identity = apiIdentity;
      else {
        const credential = deps.readCredential(provider);
        if (credential?.type !== "oauth") return;
        identity = resolveLoginIdentity(provider, credential);
        if (identity) episode(identity);
      }
      if (deps.now() < (notBefore.get(loginKey) ?? 0)) return;
      if (!forced && provider === "anthropic" && identity) {
        const headerAt = deps.store.latestHeaderAt(identity);
        if (
          headerAt !== undefined &&
          deps.now() - headerAt <= CLAUDE_HEADER_IDLE_SECONDS
        )
          return;
      }
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true }
        );
      });
      timeout = setTimeout(() => controller.abort(), QUOTA_REQUEST_TIMEOUT_MS);
      const work = async () => {
        let secret = apiKey;
        let account: string | undefined;
        if (!direct) {
          errorKind = "token_error";
          const token = await deps.resolveToken(provider, [provider]);
          if (controller.signal.aborted) return undefined;
          if (token.status !== "ok") throw new Error("token_error");
          identity = resolveLoginIdentity(provider, {
            type: "oauth",
            access: token.accessToken,
          });
          if (identity) episode(identity);
          if (!identity) {
            deps.log({
              provider,
              source,
              outcome: "error",
              errorKind: "no_account",
            });
            return undefined;
          }
          account = extractCodexAccountId(token.accessToken);
          if (provider === "openai-codex" && !account) return undefined;
          secret = token.accessToken;
        } else if (provider === "openai-codex") {
          account = extractCodexAccountId(secret!);
          if (!account) return undefined;
        }
        errorKind = "network";
        const observedAt = deps.now();
        const response = await deps.fetch(entry.url, {
          headers: entry.buildHeaders(secret!, account),
          signal: controller.signal,
          // The bearer must never follow a redirect off the usage endpoint.
          ...(direct ? { redirect: "error" as const } : {}),
        });
        if (controller.signal.aborted) return undefined;
        httpStatus = response.status;
        if (response.status === 429) {
          errorKind = "rate_limited";
          const retry = response.headers.get("Retry-After");
          const seconds =
            retry?.trim() && Number.isFinite(Number(retry))
              ? Number(retry)
              : retry
                ? Date.parse(retry) / 1000 - deps.now()
                : Number.NaN;
          const delay = backoff.get(loginKey) ?? QUOTA_POLL_INTERVAL_SECONDS;
          backoff.set(loginKey, Math.min(delay * 2, QUOTA_MAX_BACKOFF_SECONDS));
          notBefore.set(
            loginKey,
            deps.now() +
              (Number.isFinite(seconds) && seconds >= 0 ? seconds : delay)
          );
          throw new Error("rate_limited");
        }
        if (!response.ok) {
          errorKind = "http_error";
          // A refused or subscription-less key is retried hourly, not every cycle.
          if (direct && [401, 403, 404].includes(response.status))
            notBefore.set(loginKey, deps.now() + QUOTA_MAX_BACKOFF_SECONDS);
          // A refused CLI login needs the CLI to sign in again, not a retry.
          if (cliLogin && [401, 403].includes(response.status))
            errorKind = "token_error";
          throw new Error("http_error");
        }
        errorKind = "invalid_payload";
        reason = "not_json";
        const payload: unknown = await response.json();
        reason = "shape";
        const parsed = entry.parse(payload, observedAt);
        if (!parsed.ok) shape = payloadShape(payload, parsed.issues ?? []);
        return {
          parsed,
          observedAt,
        };
      };
      const result = await Promise.race([work(), aborted]);
      if (started !== run || !identity || !result) return;
      if (!result.parsed.ok) throw new Error("invalid_payload");
      if (result.parsed.ok) {
        backoff.delete(loginKey);
        notBefore.delete(loginKey);
        deps.store.record(
          identity,
          source,
          result.parsed.windows,
          result.observedAt,
          result.parsed.planLabel
        );
        deps.log({ provider, source, outcome: "success" });
      }
    } catch (error) {
      if (started !== run) return;
      if (controller.signal.aborted) errorKind = "timeout";
      // An API-key login gets a ring only after its first good reading, and a
      // key that never worked is logged once per process.
      const seen = !direct || (identity && hasReading(identity));
      if (identity && seen) deps.store.markError(identity, source, errorKind);
      if (!seen) {
        if (failureLogged.has(loginKey)) return;
        failureLogged.add(loginKey);
      }
      deps.log({
        provider,
        source,
        outcome: "error",
        errorKind,
        // A dead login (refresh `invalid_grant`) and a blip both surface as
        // token_error; the refresh error text tells them apart.
        ...(errorKind === "token_error" && !direct
          ? { error: describeRefreshError(error) }
          : {}),
        ...(httpStatus === undefined ? {} : { httpStatus }),
        ...(errorKind === "invalid_payload"
          ? { reason, ...(shape ? { shape } : {}) }
          : {}),
      });
    } finally {
      if (timeout) clearTimeout(timeout);
      if (controllers.get(loginKey) === controller) controllers.delete(loginKey);
      if (started === run && identity && (!direct || hasReading(identity)))
        checkStale(identity, provider, source);
    }
  }
  return {
    async refresh(provider: string | undefined): Promise<void> {
      const entry = PROVIDERS.find((entry) => entry.provider === provider && entry.auth === "oauth");
      if (entry) await pollOAuth(entry, true);
    },
    async start(enabled: boolean): Promise<void> {
      if (!enabled || timer) return;
      timer = setInterval(() => {
        void pollAll();
      }, QUOTA_POLL_INTERVAL_SECONDS * 1000);
      timer.unref?.();
      await pollAll();
    },
    /** `undefined` for OAuth providers on their Mage login, whose activity is resolved from the credential. */
    loginActive(identity: LoginIdentity): boolean | undefined {
      // Antigravity has no credential; the poller owns its logins.
      if (identity.provider === ANTIGRAVITY) return true;
      const entry = PROVIDERS.find((e) => e.provider === identity.provider);
      if (!entry) return undefined;
      if (entry.auth === "oauth") {
        // A CLI login standing in is active. Any other login follows the Mage credential,
        // so a CLI login never hides a Mage reading (routing reads only those).
        if (activeRefs.get(entry.provider)?.has(identity.accountRef)) return true;
        // The Claude Code login has its own identity, so it is never the Mage credential's.
        return identity.provider === CLAUDE_CODE_CLI_IDENTITY.provider &&
          identity.accountRef === CLAUDE_CODE_CLI_IDENTITY.accountRef ? false : undefined;
      }
      return activeRefs.get(entry.provider)?.has(identity.accountRef) ?? false;
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = undefined;
      run += 1;
      for (const controller of controllers.values()) controller.abort();
      // A restart must not wait on the runs it just aborted.
      controllers.clear();
      agyController?.abort();
    },
  };
}
