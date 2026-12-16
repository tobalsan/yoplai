import type { MiddlewareHandler } from "hono";
import { logger } from "hono/logger";
import { EXTENSION_VIEW_NAMESPACE, ownsExtensionViewPath, redactedTarget, redactedWebhookTarget } from "@mage/shared/secret-paths";
import { originalRequestPath } from "./request-target.js";

const SLOW_REQUEST_MS = 500;
const SECRET_QUERY_NAMES = new Set([
  "code",
  "state",
  "verifier",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "password",
  "api_key",
  "apikey",
  "signature",
  "sig",
]);
const ANSI_ESCAPE = new RegExp(
  `${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`,
  "g"
);

export function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE, "");
}

function redactQuery(target: string): string {
  const queryStart = target.indexOf("?");
  if (queryStart === -1 || queryStart === target.length - 1) return target;

  const path = target.slice(0, queryStart);
  try {
    const query = target
      .slice(queryStart + 1)
      .split("&")
      .map((pair) => {
        const equals = pair.indexOf("=");
        const name = equals === -1 ? pair : pair.slice(0, equals);
        const decodedName = decodeURIComponent(
          name.replace(/\+/g, " ")
        ).toLowerCase();
        return equals !== -1 && SECRET_QUERY_NAMES.has(decodedName)
          ? `${name}=[redacted]`
          : pair;
      })
      .join("&");
    return `${path}?${query}`;
  } catch {
    return path;
  }
}

function isPollingOrHealthPath(path: string): boolean {
  return (
    path === "/health" ||
    path === "/api/agents/sessions" ||
    path === "/api/auth/get-session" ||
    /^\/api\/agents\/[^/]+\/history$/.test(path) ||
    /^\/api\/chat-projects(?:\/[^/]+)?$/.test(path) ||
    (path !== "/api/skills/import-token" &&
      path !== "/api/skills/recipients" &&
      /^\/api\/skills(?:\/[^/]+)?$/.test(path)) ||
    /^\/d-assets\//.test(path) ||
    /^\/api\/(?:theme\.css|branding\/(?:logo|icon|apple-touch-icon|default\/[^/]+)|manifest\.webmanifest)$/.test(
      path
    )
  );
}

function redactRequestTarget(message: string): string {
  return message.replace(/^(--> \S+ )([\s\S]+?)( \d{3} \S+)$/, (_, prefix: string, target: string, suffix: string) => {
    const path = target.split("?")[0];
    return prefix + (redactedWebhookTarget(target, true) ?? redactedTarget(target) ?? (path === "/api/desktop-setup" ? path : target)) + suffix;
  });
}

export function accessLogger(): MiddlewareHandler {
  const normalLogger = logger((message) => {
    if (message.startsWith("<-- ")) return;
    const safeMessage = redactRequestTarget(stripAnsi(message)).replace(/\/(sandbox|content|open)\/[^/?\s]+(?:\?[^\s]*)?/g, "/$1/[redacted]").replace(
      /(\/api\/surface-links\/pair\/|%2fapi%2fsurface-links%2fpair%2f)[A-Za-z0-9_-]+/gi,
      "$1[redacted]"
    ).replace(
      /^(--> \S+ )(\S+)/,
      (_, prefix: string, target: string) => prefix + redactQuery(target)
    );
    console.log(safeMessage);
  });

  return async (c, next) => {
    const originalPath = originalRequestPath(c);
    // If normalization changed the path, neither version is safe to log in parts.
    const normalizedWebhookTarget = originalPath !== undefined && originalPath !== c.req.path
      ? redactedWebhookTarget(originalPath) ?? redactedWebhookTarget(c.req.path)
      : undefined;
    const hiddenTarget = normalizedWebhookTarget ?? (ownsExtensionViewPath(originalPath ?? "") && !ownsExtensionViewPath(c.req.path)
      ? `${EXTENSION_VIEW_NAMESPACE}/[redacted]` : undefined);
    if (hiddenTarget) {
      const startedAt = Date.now();
      await next();
      console.log(`--> ${c.req.method} ${hiddenTarget} ${c.res.status} ${Date.now() - startedAt}ms`);
      return;
    }
    if (c.req.method !== "GET" || !isPollingOrHealthPath(c.req.path)) {
      return normalLogger(c, next);
    }

    const startedAt = Date.now();
    await next();

    const elapsedMs = Date.now() - startedAt;
    if (c.res.status < 300 && elapsedMs <= SLOW_REQUEST_MS) return;

    console.log(
      `--> ${c.req.method} ${redactedWebhookTarget(c.req.path, true) ?? redactedTarget(c.req.path) ?? c.req.path} ${c.res.status} ${elapsedMs}ms`
    );
  };
}
