/*
 * Ported from CodexBar (GrokCreditsProxyFetcher.swift / Grok credentials
 * loading), MIT License, Copyright (c) Peter Steinberger.
 *
 * Quota-only, read-only lookup of the Grok CLI's saved login (Thinh-approved
 * waiver, ALG-935). The key is returned to the caller in memory and never
 * stored, cached, logged or written. The refresh token is never read. Any
 * error yields no login.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

export type GrokLogin = { key: string; userId: string; expired: boolean };

const EntrySchema = z.object({
  key: z.string().min(1),
  expires_at: z.string().optional(),
  user_id: z.string().min(1),
});
type Entry = z.infer<typeof EntrySchema>;

const expiryOf = (entry: Entry): number => {
  const ms = entry.expires_at ? Date.parse(entry.expires_at) : Number.NaN;
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms / 1000;
};

export function readGrokCliLogin(options: {
  home?: string;
  env?: Record<string, string | undefined>;
  now: number;
}): GrokLogin | undefined {
  try {
    const env = options.env ?? process.env;
    const dir = env.GROK_HOME || path.join(options.home ?? os.homedir(), ".grok");
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"));
    const candidates =
      raw !== null && typeof raw === "object" && "key" in raw ? [raw] : Object.values(raw as object);
    const entries = candidates.flatMap((value) => {
      const parsed = EntrySchema.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    });
    if (entries.length === 0) return undefined;
    const latest = entries.reduce((a, b) => (expiryOf(b) > expiryOf(a) ? b : a));
    const expiresAt = latest.expires_at ? Date.parse(latest.expires_at) / 1000 : undefined;
    return {
      key: latest.key,
      userId: latest.user_id,
      expired: expiresAt !== undefined && !(expiresAt > options.now),
    };
  } catch {
    return undefined;
  }
}
