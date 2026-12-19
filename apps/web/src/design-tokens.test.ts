import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

function readTokens(css: string, selector: ":root" | '[data-theme="dark"]') {
  const block = css.split(selector + " {")[1]?.split("}")[0] ?? "";
  return Object.fromEntries(
    Array.from(block.matchAll(/(--[\w-]+):\s*([^;]+);/g), ([, name, value]) => [name, value.trim()]),
  );
}

it("publishes the canonical Mage tokens in the web entry point for both themes", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const canonical = readFileSync(new URL("../../../docs/design/tokens.css", import.meta.url), "utf8");
  const light = readTokens(canonical, ":root");
  const dark = readTokens(canonical, '[data-theme="dark"]');

  expect(light["--canvas"]).toBe("#f7f7f5");
  expect(dark["--canvas"]).toBe("#0b0b0b");
  expect(readTokens(html, ":root")).toEqual(light);
  expect(readTokens(html, '[data-theme="dark"]')).toEqual(dark);
});
