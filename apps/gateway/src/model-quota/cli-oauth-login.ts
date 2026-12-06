/*
 * Quota-only, read-only lookup of the Codex and Claude Code CLIs' saved
 * logins, used when Yoplai has no OAuth login of its own for that provider
 * (Thinh-approved, same rules as the Grok CLI login). The access token is
 * returned to the caller in memory and never stored, cached, logged or
 * written. Refresh tokens are never read: the CLI refreshes its own login.
 * Any error yields no login.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

export type CliOAuthLogin = { accessToken: string; expired: boolean };

type ReadOptions = {
  home?: string;
  env?: Record<string, string | undefined>;
  now: number;
};

/** `exp` claim of a JWT, in seconds; `undefined` when absent or unreadable. */
function jwtExpiry(token: string): number | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof payload?.exp === "number" ? payload.exp : undefined;
  } catch {
    return undefined;
  }
}

const CodexAuthSchema = z.object({
  auth_mode: z.string().optional(),
  tokens: z.object({ access_token: z.string().min(1) }),
});

/** The Codex CLI's ChatGPT login from `$CODEX_HOME/auth.json` (default `~/.codex`). */
export function readCodexCliLogin(options: ReadOptions): CliOAuthLogin | undefined {
  try {
    const env = options.env ?? process.env;
    const dir = env.CODEX_HOME || path.join(options.home ?? os.homedir(), ".codex");
    const parsed = CodexAuthSchema.safeParse(
      JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"))
    );
    // An API-key Codex login has no ChatGPT plan to report.
    if (!parsed.success || (parsed.data.auth_mode && parsed.data.auth_mode !== "chatgpt")) return undefined;
    const accessToken = parsed.data.tokens.access_token;
    const expiresAt = jwtExpiry(accessToken);
    return { accessToken, expired: expiresAt !== undefined && !(expiresAt > options.now) };
  } catch {
    return undefined;
  }
}

const ClaudeCredentialsSchema = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1),
    expiresAt: z.number().optional(),
    scopes: z.array(z.string()).optional(),
  }),
});

/** Claude Code's OAuth login from its credentials JSON (Keychain item or `.credentials.json`). */
export function parseClaudeCodeCredentials(text: string, now: number): CliOAuthLogin | undefined {
  try {
    const parsed = ClaudeCredentialsSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return undefined;
    const { accessToken, expiresAt, scopes } = parsed.data.claudeAiOauth;
    // A `claude setup-token` login is inference-only; the usage endpoint needs user:profile.
    if (scopes && !scopes.includes("user:profile")) return undefined;
    return { accessToken, expired: expiresAt !== undefined && !(expiresAt / 1000 > now) };
  } catch {
    return undefined;
  }
}

export const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
const KEYCHAIN_TIMEOUT_MS = 60_000;
const KEYCHAIN_RETRY_SECONDS = 60 * 60;
/** `security` exit code for "The specified item could not be found in the keychain." */
const KEYCHAIN_NOT_FOUND = 44;

type KeychainResult = { ok: true; text: string } | { ok: false; notFound: boolean };
export type KeychainRead = (service: string) => Promise<KeychainResult>;

/** Reads a generic password with `/usr/bin/security`, which Claude Code itself uses to write it. */
export const readMacKeychain: KeychainRead = (service) =>
  new Promise((resolve) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-w"],
      { timeout: KEYCHAIN_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (!error) return resolve({ ok: true, text: String(stdout) });
        resolve({ ok: false, notFound: (error as { code?: unknown }).code === KEYCHAIN_NOT_FOUND });
      }
    );
  });

/**
 * Claude Code's login: the macOS Keychain item, else `$CLAUDE_CONFIG_DIR/.credentials.json`
 * (default `~/.claude`, where Linux and Windows keep it). A Keychain read that fails for a
 * reason other than "not found" (a denied or ignored access prompt) is not retried for an
 * hour, so a 5-minute poll cannot re-prompt the user. Only one Keychain read runs at a time.
 */
export function createClaudeCodeCliLoginReader(deps: {
  platform?: NodeJS.Platform;
  home?: string;
  env?: Record<string, string | undefined>;
  readKeychain?: KeychainRead;
} = {}) {
  let keychainNotBefore = 0;
  let inFlight: Promise<KeychainResult> | undefined;
  const platform = deps.platform ?? process.platform;
  const readKeychain = deps.readKeychain ?? readMacKeychain;
  return async (now: number): Promise<CliOAuthLogin | undefined> => {
    try {
      if (platform === "darwin" && now >= keychainNotBefore) {
        inFlight ??= readKeychain(CLAUDE_KEYCHAIN_SERVICE).finally(() => {
          inFlight = undefined;
        });
        const result = await inFlight;
        if (result.ok) return parseClaudeCodeCredentials(result.text.trim(), now);
        if (!result.notFound) {
          keychainNotBefore = now + KEYCHAIN_RETRY_SECONDS;
          return undefined;
        }
      }
      const env = deps.env ?? process.env;
      const dir = env.CLAUDE_CONFIG_DIR || path.join(deps.home ?? os.homedir(), ".claude");
      return parseClaudeCodeCredentials(fs.readFileSync(path.join(dir, ".credentials.json"), "utf8"), now);
    } catch {
      return undefined;
    }
  };
}
