import { DURABLE_MAIN_SESSION_ID } from "@yoplai/shared/types";

const basePath = import.meta.env.BASE_URL?.replace(/\/+$/, "") ?? "";

export function stripBase(pathname: string): string {
  if (basePath && pathname.startsWith(basePath)) {
    return pathname.slice(basePath.length) || "/";
  }
  return pathname;
}

/** Prefixes an app route with the deployment base path. */
export function withBase(pathname: string): string {
  return `${basePath}${pathname}`;
}

/** Agent and session ids addressed by a `/chat/:agentId?session=…` URL. */
export function chatRouteSession(pathname: string, search: string): { agentId?: string; sessionId?: string } {
  const match = stripBase(pathname).match(/^\/chat\/([^/?]+)/);
  const params = new URLSearchParams(search);
  return {
    agentId: match ? decodeURIComponent(match[1]) : undefined,
    sessionId: params.get("session") ?? undefined,
  };
}

/** The agent whose Main chat is on screen. Older sessions and runs are other views, so they do not count as reading Main. */
export function mainChatReadingAgentId(pathname: string, search: string): string | undefined {
  const { agentId, sessionId } = chatRouteSession(pathname, search);
  if (new URLSearchParams(search).has("run") || (sessionId && sessionId !== DURABLE_MAIN_SESSION_ID)) return;
  return agentId;
}

/** Router params hold the raw path segment ("pom%40ams"). Decode it, or keep it raw when the escape is malformed. */
export function decodeRouteParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
