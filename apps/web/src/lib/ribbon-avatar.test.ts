// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { decodeRibbonAvatar, encodeRibbonAvatar, ribbonColors, ribbonMoods, ribbonShapes } from "@mage/shared/ribbon-avatar";
import { defaultRibbonAvatar, drawRibbonAvatar, ribbonAvatarUrl, surpriseRibbonAvatar } from "./ribbon-avatar";

describe("ribbon avatars", () => {
  it("draws and decodes each of the 144 choices", () => {
    const images = new Set<string>();
    const parser = new DOMParser();
    for (const shape of ribbonShapes) for (const mood of ribbonMoods) for (const color of ribbonColors) {
      const choice = { shape, mood, color };
      expect(decodeRibbonAvatar(encodeRibbonAvatar(choice))).toEqual(choice);
      const image = drawRibbonAvatar(choice, { still: true });
      expect(parser.parseFromString(image, "image/svg+xml").documentElement.localName).toBe("svg");
      images.add(image);
    }
    expect(images.size).toBe(144);
  });

  it("uses the full agent ID for a stable default", () => {
    const ids = ["scribe", "scribe@east", "scribe@west", "écrivain", "writer"];
    const choices = ids.map((id) => encodeRibbonAvatar(defaultRibbonAvatar(id)));
    expect(choices).toEqual(ids.map((id) => encodeRibbonAvatar(defaultRibbonAvatar(id))));
    expect(new Set(choices).size).toBe(ids.length);
  });

  it("staggers identical avatars by agent and keeps still images shared", () => {
    const choice = defaultRibbonAvatar("iris");
    const image = (agentId: string, still = false) => ribbonAvatarUrl(choice, { agentId, still });
    expect(image("iris")).toBe(image("iris"));
    const timing = (id: string) => decodeURIComponent(image(id)).match(/animation:listen [^}]+/)?.[0];
    expect(timing("iris")).toBeDefined();
    expect(timing("iris")).not.toBe(timing("pom"));
    expect(image("iris", true)).toBe(image("pom", true));
  });

  it("rejects malformed or unknown choices", () => {
    for (const value of ["ribbon:v2:round:calm:mint", "ribbon:v1:round:calm:green", "ribbon:v1:round:calm:mint:extra"]) {
      expect(decodeRibbonAvatar(value)).toBeUndefined();
    }
  });

  it("uses a still image when the system motion preference changes", async () => {
    const preference = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", () => preference);
    vi.resetModules();
    try {
      const { ribbonAvatarUrl } = await import("./ribbon-avatar");
      const choice = defaultRibbonAvatar("iris");
      expect(decodeURIComponent(ribbonAvatarUrl(choice))).toContain("@keyframes lift");
      preference.dispatchEvent(Object.assign(new Event("change"), { matches: true }));
      expect(decodeURIComponent(ribbonAvatarUrl(choice))).not.toContain("@keyframes lift");
      preference.dispatchEvent(Object.assign(new Event("change"), { matches: false }));
      expect(decodeURIComponent(ribbonAvatarUrl(choice))).toContain("@keyframes lift");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("picks a different choice for Surprise me", () => {
    const choice = defaultRibbonAvatar("iris");
    expect(surpriseRibbonAvatar(choice)).not.toEqual(choice);
  });
});
