import { createHash } from "node:crypto";
import type { LoginIdentity } from "@yoplai/shared";

export type QuotaCredential = { type: string; access?: string };

/** Same namespaced access-token claim used by pi-ai 1.3.0. */
export function extractCodexAccountId(accessToken: string): string | undefined {
  try {
    const parts = accessToken.split(".");
    if (parts.length !== 3) return undefined;
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8")
    );
    const account =
      payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    return typeof account === "string" && account.trim() ? account : undefined;
  } catch {
    return undefined;
  }
}

export function resolveLoginIdentity(
  provider: string,
  credential: QuotaCredential | undefined
): LoginIdentity | undefined {
  if (credential?.type !== "oauth") return undefined;
  if (provider === "anthropic") return { provider, accountRef: "host" };
  if (provider !== "openai-codex" || !credential.access) return undefined;
  const account = extractCodexAccountId(credential.access);
  return account
    ? {
        provider,
        accountRef: createHash("sha256")
          .update(account)
          .digest("hex")
          .slice(0, 16),
      }
    : undefined;
}

/** Identity of an API-key login: only a hash of the key is kept. */
export function apiKeyIdentity(provider: string, key: string): LoginIdentity {
  return {
    provider,
    accountRef: createHash("sha256").update(key).digest("hex").slice(0, 16),
  };
}

/**
 * Identity of a Claude Code CLI login. It is kept apart from Yoplai's own `host` login, which
 * routing reads, because the CLI may be signed in to a different Claude account.
 */
export const CLAUDE_CODE_CLI_IDENTITY: LoginIdentity = { provider: "anthropic", accountRef: "claude-code" };

/** Identity of a Grok CLI login: the user id, since the key rotates about weekly. */
export function grokIdentity(userId: string): LoginIdentity {
  return {
    provider: "grok",
    accountRef: createHash("sha256").update(userId).digest("hex").slice(0, 16),
  };
}
