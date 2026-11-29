import type { Context } from "hono";

/** The Node adapter's request path before URL normalization, without the query. */
export function originalRequestPath(c: Context): string | undefined {
  const target = (c.env as { incoming?: { url?: string } } | undefined)?.incoming?.url;
  if (!target) return undefined;
  const path = target.startsWith("/") ? target : target.replace(/^https?:\/\/[^/?#]+/i, "");
  return path.split(/[?#]/, 1)[0];
}
