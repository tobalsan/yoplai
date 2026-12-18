import { expect, it } from "vitest";
import { detectImageMimeType } from "./media-types.js";

it.each([
  ["PNG", "89504e470d0a1a0a00000000", "image/png"],
  ["JPEG", "ffd8ffe00000000000000000", "image/jpeg"],
  ["GIF", "474946383961000000000000", "image/gif"],
  ["WebP", "524946460000000057454250", "image/webp"],
  ["RIFF with a different format", "524946460000000057415645", undefined],
  ["truncated WebP header", "5249464600000000574542", undefined],
  ["unknown bytes", "000102030405060708090a0b", undefined],
] as const)("detects %s from its bytes", (_name, hex, expected) => {
  expect(detectImageMimeType(Buffer.from(hex, "hex"))).toBe(expected);
});
