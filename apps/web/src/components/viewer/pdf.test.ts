// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { PDF_LIMIT, openPdf } from "./pdf";

afterEach(() => vi.unstubAllGlobals());

it("refuses a PDF whose declared size is above 25 MB without reading it", async () => {
  const body = vi.fn();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, headers: new Headers({ "content-length": String(25 * 1024 * 1024 + 1) }), arrayBuffer: body }));
  await expect(openPdf("/big.pdf", new AbortController().signal)).rejects.toThrow("too large");
  expect(body).not.toHaveBeenCalled();
});

it("refuses a PDF whose actual size is above 25 MB when no size was declared", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(PDF_LIMIT + 1) }));
  await expect(openPdf("/big.pdf", new AbortController().signal)).rejects.toThrow("too large");
});

it("fails on an unsuccessful response", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404, headers: new Headers() }));
  await expect(openPdf("/gone.pdf", new AbortController().signal)).rejects.toThrow("404");
});
