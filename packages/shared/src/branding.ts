export const DEFAULT_PLATFORM_NAME = "Yoplai";

export function platformName(branding?: { name?: string | null } | null): string {
  return branding?.name?.trim() || DEFAULT_PLATFORM_NAME;
}
