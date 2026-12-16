import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEnv } from "@mage/shared";

/**
 * Mage's own icons, used when `branding.icon` is not set. The source files are in `apps/web/public/brand`, so they ship
 * with the web build; the gateway build copies them to `dist/server/brand` for installs without a web directory.
 */
export const DEFAULT_BRAND_ICONS = {
  favicon: "favicon.ico",
  appleTouch: "apple-touch-icon.png",
  manifest192: "icon-192.png",
  manifest512: "icon-512.png",
} as const;

export type DefaultBrandIcon = (typeof DEFAULT_BRAND_ICONS)[keyof typeof DEFAULT_BRAND_ICONS];

const names = new Set<string>(Object.values(DEFAULT_BRAND_ICONS));

export function isDefaultBrandIcon(name: string): name is DefaultBrandIcon {
  return names.has(name);
}

/** The first existing copy: the served web build, then the gateway build, then the source tree (dev). */
export function defaultBrandIconPath(name: DefaultBrandIcon): string | undefined {
  const webDist = readEnv("WEB_DIST");
  const candidates = [
    ...(webDist ? [path.join(webDist, "brand", name)] : []),
    fileURLToPath(new URL(`./brand/${name}`, import.meta.url)),
    fileURLToPath(new URL(`../../../web/public/brand/${name}`, import.meta.url)),
  ];
  return candidates.find((candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile());
}
