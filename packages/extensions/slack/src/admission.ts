import { clearTimeout, setTimeout } from "node:timers";
import { getSlackContext } from "./context.js";
import { getSlackPairingService } from "./pairing.js";
import { getSlackWorkspace } from "./requester.js";
import type { SlackWebClient } from "./types.js";

const CACHE_MS = 5 * 60_000;
const LOOKUP_MS = 5_000;

type LookupRefusal = "lookup_failed" | "guest" | "external";
type Admission = { ok: true } | { ok: false; reason: LookupRefusal | "external_channel" | "no_user" };
type CachedLookup = { result: Promise<Admission>; expiresAt: number };
const lookups = new WeakMap<SlackWebClient, Map<string, CachedLookup>>();

async function lookupSender(client: SlackWebClient, user: string): Promise<LookupRefusal | undefined> {
  const workspace = await getSlackWorkspace(client);
  if (!workspace || !client.users) return "lookup_failed";

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      client.users.info({ user }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), LOOKUP_MS);
        timer.unref();
      }),
    ]);
    if (result?.ok === false || !result?.user) return "lookup_failed";
    if (result.user.is_restricted || result.user.is_ultra_restricted) return "guest";
    if (result.user.is_stranger || result.user.team_id !== workspace) return "external";
    return undefined;
  } catch {
    return "lookup_failed";
  } finally {
    clearTimeout(timer);
  }
}

export async function admitSlackSender(
  client: SlackWebClient,
  { user, externallyShared, logPrefix }: { user?: string; externallyShared?: boolean; logPrefix: string },
): Promise<Admission> {
  if (!getSlackPairingService()) return { ok: true };
  if (externallyShared || !user) {
    const reason = externallyShared ? "external_channel" : "no_user";
    console.debug(`${logPrefix} Slack sender refused`, { user, reason });
    return { ok: false, reason };
  }

  let cache = lookups.get(client);
  if (!cache) {
    cache = new Map();
    lookups.set(client, cache);
  }
  const cached = cache.get(user);
  if (cached && cached.expiresAt > Date.now()) return cached.result;

  const entries = cache;
  const entry: CachedLookup = {
    expiresAt: Infinity,
    result: lookupSender(client, user).then((reason): Admission => {
      if (reason === "lookup_failed") entries.delete(user);
      else entry.expiresAt = Date.now() + CACHE_MS;
      if (!reason) return { ok: true };
      getSlackContext().logger?.warn(`${logPrefix} Slack sender refused`, { user, reason });
      return { ok: false, reason };
    }),
  };
  cache.set(user, entry);
  return entry.result;
}
