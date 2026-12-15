import { loadConfig } from "../config/index.js";
import { envRefName, isEnvRef } from "../config/secrets.js";
import { TokenCipher } from "./crypto.js";

/**
 * Resolve the OAuth token-at-rest encryption secret from instance config
 * (`oauth.encryptionKey`) and build a {@link TokenCipher} from it.
 *
 * The secret follows the same `$env:` contract as every other operator secret:
 * `oauth.encryptionKey: "$env:OAUTH_ENCRYPTION_KEY"` resolves the value
 * from the environment (loaded from `$MAGE_HOME/.env` or the process env).
 *
 * When no secret is configured, returns `undefined` and logs a one-time warning.
 * The connection store treats a missing cipher as fail-closed: it can still read
 * existing (including legacy plaintext) rows, but any attempt to persist a new
 * token throws rather than writing plaintext. Operators must set a key to
 * connect new accounts.
 */

let warned = false;
let cached: { secret: string; cipher: TokenCipher } | undefined;

function resolveEnvRef(value: string): string {
  if (!isEnvRef(value)) return value;
  const envName = envRefName(value);
  const envValue = process.env[envName];
  if (envValue === undefined || envValue === "") {
    throw new Error(
      `Env var "${envName}" not set (referenced in oauth.encryptionKey)`
    );
  }
  return envValue;
}

export function resolveTokenCipher(
  loadConfigImpl: typeof loadConfig = loadConfig
): TokenCipher | undefined {
  let secretRef: string | undefined;
  try {
    secretRef = loadConfigImpl().oauth?.encryptionKey;
  } catch {
    // Config not loadable in this context (e.g. some tests): no cipher.
    return undefined;
  }

  if (!secretRef) {
    if (!warned) {
      warned = true;
      console.warn(
        "[oauth] oauth.encryptionKey is not set — OAuth tokens are encrypted at " +
          "rest, so connecting a new account will FAIL until you set a key. Set " +
          "oauth.encryptionKey (e.g. $env:OAUTH_ENCRYPTION_KEY) to enable " +
          "the OAuth connect flow."
      );
    }
    return undefined;
  }

  const secret = resolveEnvRef(secretRef);
  // Key derivation (scrypt) is deliberately slow; derive once per secret, not per store.
  if (cached?.secret !== secret) cached = { secret, cipher: new TokenCipher(secret) };
  return cached.cipher;
}
