import { expect, it } from "vitest";
import { webPreviewHeaders } from "./csp";

it("restricts preview images and omits the referrer", () => {
  const directives = webPreviewHeaders["Content-Security-Policy"].split("; ");

  expect(directives.filter((directive) => directive.startsWith("img-src "))).toEqual([
    "img-src 'self' data: blob: https://*.googleusercontent.com",
  ]);
  expect(directives).toContain("default-src 'self'");
  expect(directives).toContain("object-src 'none'");
  expect(directives).toContain("connect-src 'self' blob:");
  expect(webPreviewHeaders["Referrer-Policy"]).toBe("no-referrer");
});
