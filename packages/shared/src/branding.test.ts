import { describe, expect, it } from "vitest";
import { platformName } from "./branding.js";

describe("platformName", () => {
  it.each([
    [{ name: "Acme" }, "Acme"],
    [{ name: "  Acme  " }, "Acme"],
    [{ name: "" }, "Yoplai"],
    [{ name: "  \t" }, "Yoplai"],
    [{ name: null }, "Yoplai"],
    [undefined, "Yoplai"],
  ])("resolves %j to %s", (branding, expected) => {
    expect(platformName(branding)).toBe(expected);
  });
});
