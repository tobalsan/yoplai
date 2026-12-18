import type { Context } from "@earendil-works/pi-ai-durable";
import type { resizeImage } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { fitTranscriptImages } from "./image-fit.js";

it("reuses a fitted image across concurrent and later turns", async () => {
  const resize = vi.fn(async () => ({
    data: "Zml0dGVk", mimeType: "image/jpeg", width: 2000, height: 1000,
    originalWidth: 4000, originalHeight: 2000, wasResized: true,
  }));
  const transcript: Context = { messages: [{
    role: "user", timestamp: 0, content: [{ type: "image", data: "b3JpZ2luYWw=", mimeType: "image/png" }],
  }] };
  const expected = { messages: [{
    role: "user", timestamp: 0, content: [{ type: "image", data: "Zml0dGVk", mimeType: "image/jpeg" }],
  }] };
  expect(await Promise.all([fitTranscriptImages(transcript, resize), fitTranscriptImages(transcript, resize)]))
    .toEqual([expected, expected]);
  expect(await fitTranscriptImages(structuredClone(transcript), resize)).toEqual(expected);
  expect(resize).toHaveBeenCalledTimes(1);
});

it.each(["returns null", "throws"] as const)("retries on the next turn when the resizer %s", async (failure) => {
  const resize = vi.fn<typeof resizeImage>(async () => ({
    data: "cmVjb3ZlcmVk", mimeType: "image/jpeg", width: 2000, height: 1000,
    originalWidth: 4000, originalHeight: 2000, wasResized: true,
  })).mockImplementationOnce(async () => {
    if (failure === "throws") throw new Error("private resize error");
    return null;
  });
  const image = {
    type: "image" as const, data: Buffer.from(failure).toString("base64"), mimeType: "image/png",
  };
  const transcript: Context = { messages: [{ role: "user", timestamp: 0, content: [image] }] };
  const expected: Context = { messages: [{ role: "user", timestamp: 0, content: [
    { type: "image", data: "cmVjb3ZlcmVk", mimeType: "image/jpeg" },
  ] }] };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await fitTranscriptImages(transcript, resize)).toEqual(transcript);
    expect(await fitTranscriptImages(transcript, resize)).toEqual(expected);
    expect(await fitTranscriptImages(transcript, resize)).toEqual(expected);
    expect(resize).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.flat().map((line) => JSON.parse(String(line)))).toEqual([
      { level: "warn", ts: expect.any(String), msg: "Could not fit a Durable transcript image" },
    ]);
  } finally {
    warn.mockRestore();
  }
});

it("corrects a mislabeled JPEG even when it fits without resizing", async () => {
  const bytes = Buffer.from("ffd8ffe00000000000000001", "hex");
  const data = bytes.toString("base64");
  const transcript: Context = { messages: [{
    role: "user", timestamp: 0, content: [{ type: "image", data, mimeType: "image/png" }],
  }] };
  const resize = vi.fn<typeof resizeImage>(async (_bytes, mimeType) => ({
    data, mimeType, width: 1, height: 1, originalWidth: 1, originalHeight: 1, wasResized: false,
  }));

  expect(await fitTranscriptImages(transcript, resize)).toEqual({ messages: [{
    role: "user", timestamp: 0, content: [{ type: "image", data, mimeType: "image/jpeg" }],
  }] });
  expect(resize).toHaveBeenCalledWith(bytes, "image/jpeg");
});

it.each([
  ["a correctly labeled PNG", "89504e470d0a1a0a00000001"],
  ["unknown bytes", "000102030405060708090a01"],
])("reuses the original transcript for %s when no resize is needed", async (_name, hex) => {
  const data = Buffer.from(hex, "hex").toString("base64");
  const transcript: Context = { messages: [{
    role: "user", timestamp: 0, content: [{ type: "image", data, mimeType: "image/png" }],
  }] };
  const resize: typeof resizeImage = async (_bytes, mimeType) => ({
    data, mimeType, width: 1, height: 1, originalWidth: 1, originalHeight: 1, wasResized: false,
  });

  expect(await fitTranscriptImages(transcript, resize)).toBe(transcript);
});
