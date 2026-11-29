import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareExtensionView, releaseExtensionView } from "./extension-views";

const handle = "h".repeat(43);
const input = { gateway: "east", extensionId: "interview", url: "/x/interview/guide/form-one" };
const prepared = {
  handle, pageUrl: `/api/relay/extension-views/${handle}/x/interview/guide/form-one`,
  expiresAt: "2030-01-01T00:00:00.000Z", gateway: "east",
};
const fetchMock = vi.fn();
const signal = new AbortController().signal;

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal("fetch", fetchMock); });
afterEach(() => vi.unstubAllGlobals());

it("prepares only the requested gateway and extension page", async () => {
  fetchMock.mockResolvedValue(new Response(JSON.stringify(prepared), { status: 201 }));
  await expect(prepareExtensionView(input, signal)).resolves.toEqual({ ...prepared, expiresAt: 1_893_456_000_000 });
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("/api/relay/extension-views");
  expect(init).toMatchObject({ method: "POST", headers: { "content-type": "application/json" }, signal });
  expect(JSON.parse(init.body)).toEqual(input);
});

it("rejects mismatched capability URLs and invalid prepare responses", async () => {
  for (const bad of [
    { ...prepared, gateway: "west" },
    { ...prepared, handle: "short" },
    { ...prepared, expiresAt: "soon" },
    { ...prepared, pageUrl: prepared.pageUrl.replace("form-one", "form-two") },
    { ...prepared, pageUrl: `${prepared.pageUrl}?tab=answers` },
    { ...prepared, pageUrl: `https://foreign.example.test${prepared.pageUrl}` },
  ]) {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(bad), { status: 201 }));
    await expect(prepareExtensionView(input, signal)).rejects.toMatchObject({ code: "invalid_response", status: 502 });
  }
  fetchMock.mockResolvedValue(new Response(JSON.stringify(prepared), { status: 200 }));
  await expect(prepareExtensionView(input, signal)).rejects.toMatchObject({ code: "invalid_response", status: 502 });
});

it("reports a typed refusal and sends release handles only in the request body", async () => {
  fetchMock.mockResolvedValueOnce(new Response('{"error":"unknown_gateway"}', { status: 404 }));
  await expect(prepareExtensionView(input, signal)).rejects.toMatchObject({ code: "unknown_gateway", status: 404 });
  fetchMock.mockRejectedValueOnce(new TypeError("offline"));
  releaseExtensionView(handle);
  const [url, init] = fetchMock.mock.calls[1];
  expect(url).toBe("/api/relay/extension-views/release");
  expect(init).toMatchObject({ method: "POST", keepalive: true });
  expect(JSON.parse(init.body)).toEqual({ handle });
});
