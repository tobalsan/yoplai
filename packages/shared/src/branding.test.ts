import { describe, expect, it } from "vitest";
import { platformName } from "./branding.js";

describe("platformName", () => {
  it.each([
    [{ name: "Acme" }, "Acme"],
    [{ name: "  Acme  " }, "Acme"],
    [{ name: "" }, "Mage"],
    [{ name: "  \t" }, "Mage"],
    [{ name: null }, "Mage"],
    [undefined, "Mage"],
  ])("resolves %j to %s", (branding, expected) => {
    expect(platformName(branding)).toBe(expected);
  });
});
