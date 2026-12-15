import { platformName } from "@yoplai/shared/branding";
import { stripBase } from "./path";

const sectionRoutes: Array<[RegExp, string]> = [
  [/^\/agents\/[^/]+\/extensions\/[^/]+\/config$/, "Extension Config"],
  [/^\/agents\/[^/]+\/extensions\/[^/]+$/, "Extension"],
  [/^\/agents\/[^/]+\/edit$/, "Edit Agent"],
  [/^\/agents$/, "Agents"],
  [/^\/rooms\/[^/]+(?:\/[^/]+)?$/, "Rooms"],
  [/^\/dashboards(?:\/.*)?$/, "Dashboards"],
  [/^\/skills(?:\/.*)?$/, "Skills"],
  [/^\/settings\/(?:admin\/)?skills$/, "Skills"],
  [/^\/teams$/, "Teams"],
  [/^\/settings\/admin\/teams$/, "Teams"],
  [/^\/settings\/admin\/users$/, "Users"],
  [/^\/settings\/general$/, "Account settings"],
  [/^\/login$/, "Sign in"],
];

export function buildTitle(segments: (string | undefined | null)[], brandingName?: string | null): string {
  return [
    ...segments
      .filter((segment): segment is string => Boolean(segment?.trim()))
      .map((segment) => segment.trim()),
    platformName({ name: brandingName }),
  ].join(" — ");
}

export function sectionForPath(pathname: string): string | undefined {
  const path = stripBase(pathname);
  return sectionRoutes.find(([pattern]) => pattern.test(path))?.[1];
}

export function documentTitle(options: {
  pathname: string;
  brandingName?: string | null;
  agentName?: string | null;
  devPrefix?: string;
  roomName?: string;
}): string {
  const path = stripBase(options.pathname);
  const agentName = /^\/chat\/[^/]+(?:\/[^/]+)?$/.test(path)
    ? options.agentName
    : undefined;
  const title = buildTitle([
    agentName,
    options.roomName,
    sectionForPath(path),
  ], options.brandingName);
  const devPrefix = import.meta.env.VITE_YOPLAI_DEV === "true" || import.meta.env.VITE_AIHUB_DEV === "true"
    ? `[DEV :${import.meta.env.VITE_YOPLAI_UI_PORT ?? import.meta.env.VITE_AIHUB_UI_PORT ?? "?"}] ` : "";
  return `${options.devPrefix ?? devPrefix}${title}`;
}
