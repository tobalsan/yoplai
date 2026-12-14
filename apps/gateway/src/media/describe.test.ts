import { describe, expect, it, vi } from "vitest";
import { describeImage } from "./describe.js";

const completeSimple = vi.hoisted(() => vi.fn());
const ambientComplete = vi.hoisted(() => vi.fn());
const getAuth = vi.hoisted(() => vi.fn(async () => ({ auth: { apiKey: "fake-key" }, source: "stored credential" })));
const find = vi.hoisted(() => vi.fn());

vi.mock("@earendil-works/pi-ai/compat", () => ({ completeSimple: ambientComplete }));
vi.mock("@earendil-works/pi-coding-agent", () => ({
  ModelRuntime: { create: vi.fn(async () => ({ getModel: find, getAuth, completeSimple })) },
}));

const config = {
  agents: [], extensions: {}, imageDescription: { enabled: true, provider: "vision", model: "vision-1" },
} as never;

describe("describeImage", () => {
  it("preserves the describer's transcription and passes an optional question", async () => {
    find.mockReturnValue({ input: ["text", "image"] });
    completeSimple.mockResolvedValue({ content: [{ type: "text", text: "Row 4: [illegible]" }] });
    await expect(describeImage(Buffer.from("image"), "image/png", config, "Read row 4")).resolves.toBe("Row 4: [illegible]");
    expect(completeSimple).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ messages: [expect.objectContaining({ content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("Read row 4") })]) })] }), expect.anything());
  });

  it("forwards cancellation to the model and rejects a late success", async () => {
    find.mockReturnValue({ input: ["text", "image"] });
    const controller = new AbortController();
    completeSimple.mockImplementationOnce(async () => {
      controller.abort();
      return { content: [{ type: "text", text: "Late result" }] };
    });
    await expect(describeImage(Buffer.from("image"), "image/png", config, undefined, controller.signal)).rejects.toThrow();
    expect(completeSimple).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ signal: controller.signal }));
  });

  it("fails loudly when the describer errors or returns nothing", async () => {
    find.mockReturnValue({ input: ["text", "image"] });
    completeSimple.mockResolvedValue({ stopReason: "error", errorMessage: "No API key for provider: openrouter", content: [] });
    await expect(describeImage(Buffer.from("image"), "image/png", config)).rejects.toThrow("No API key for provider: openrouter");
    completeSimple.mockResolvedValue({ content: [{ type: "text", text: "   " }] });
    await expect(describeImage(Buffer.from("image"), "image/png", config)).rejects.toThrow("returned no text");
  });

  it.each([
    { provider: "opencode-go", baseUrl: "https://opencode.ai/inference/go/openai/v1", session: true },
    { provider: "vision", baseUrl: "https://opencode.ai/zen/v1", session: true },
    { provider: "anthropic", baseUrl: "https://api.anthropic.com", session: false },
  ])("sends a session only to OpenCode targets: $provider $baseUrl", async ({ provider, baseUrl, session }) => {
    find.mockReturnValue({ provider, baseUrl, input: ["text", "image"] });
    completeSimple.mockResolvedValue({ content: [{ type: "text", text: "A chart" }] });
    await describeImage(Buffer.from("image"), "image/png", config);
    const options = completeSimple.mock.lastCall?.[2] as { sessionId?: string; headers?: Record<string, string> };
    expect(Boolean(options.sessionId)).toBe(session);
    expect(options.headers?.["x-opencode-session"]).toBe(session ? options.sessionId : undefined);
  });

  it("uses the provider's ambient auth only when the runtime has no credential", async () => {
    find.mockReturnValue({ provider: "amazon-bedrock", input: ["text", "image"] });
    completeSimple.mockClear();
    getAuth.mockResolvedValueOnce(undefined as never);
    ambientComplete.mockResolvedValueOnce({ content: [{ type: "text", text: "A chart" }] });
    await expect(describeImage(Buffer.from("image"), "image/png", config)).resolves.toBe("A chart");
    expect(ambientComplete).toHaveBeenCalledOnce();
    expect(completeSimple).not.toHaveBeenCalled();
  });

  it("rejects a configured model without image input", async () => {
    find.mockReturnValue({ input: ["text"] });
    await expect(describeImage(Buffer.from("image"), "image/png", config)).rejects.toThrow("does not support image input");
  });
});
