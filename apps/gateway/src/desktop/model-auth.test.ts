import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let home: string;
let root: string;
beforeEach(async () => {
  vi.resetModules();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-model-auth-"));
  home = path.join(root, "yoplai");
  await fs.mkdir(home);
  stubDesktopTestEnv(root, home);
  const { configureRelay } = await import("../relay/state.js");
  configureRelay("127.0.0.1", false);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it.each([
  { source: "pi", label: "Pi CLI", file: ".pi/agent/auth.json", content: { "opencode-go": { type: "api_key", key: "fake-cli-key" } } },
  { source: "codex", label: "Codex CLI", file: ".codex/auth.json", content: { tokens: { access_token: "fake-cli-token", account_id: "fake" } } },
  { source: "opencode", label: "OpenCode CLI", file: ".local/share/opencode/auth.json", content: { "opencode-go": { type: "api_key", key: "fake-cli-key" } } },
  { source: "claude-code", label: "Claude Code", file: ".claude/.credentials.json", content: { claudeAiOauth: { accessToken: "sk-ant-oat-fake" } } },
] as const)("refuses an agent pinned to the removed $label login without reading it", async ({ source, label, file, content }) => {
  const { resolveGatewayModelCredentials } = await import("./model-auth.js");
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fs.writeFile(path.join(root, file), JSON.stringify(content));
  await fs.writeFile(path.join(home, "desktop-model-sources.json"), JSON.stringify({ [source]: "warning-accepted" }));
  const message = `${label} login is no longer supported. Pick a CLI runtime model or another source.`;
  // The environment key must not be used as a stand-in either.
  const request = { provider: "opencode-go", model: "glm-5.3-flash", env: { OPENCODE_API_KEY: "fake-env-go" } };
  await expect(resolveGatewayModelCredentials({ ...request, source })).rejects.toThrow(message);
  vi.stubEnv("YOPLAI_DESKTOP", undefined);
  await expect(resolveGatewayModelCredentials({ ...request, source })).rejects.toThrow(message);
  expect(await resolveGatewayModelCredentials(request)).toMatchObject({ apiKey: "fake-env-go" });
});

it("keeps the owned and environment pins working", async () => {
  const { resolveGatewayModelCredentials } = await import("./model-auth.js");
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ "opencode-go": { type: "api_key", key: "fake-owned-go" } }));
  const request = { provider: "opencode-go", model: "glm-5.3-flash" };
  expect(await resolveGatewayModelCredentials({ ...request, source: "owned" })).toMatchObject({ apiKey: "fake-owned-go" });
  await fs.unlink(path.join(home, "auth.json"));
  expect(await resolveGatewayModelCredentials({ ...request, source: "environment", env: { OPENCODE_API_KEY: "fake-env-go" } })).toMatchObject({ apiKey: "fake-env-go" });
  await expect(resolveGatewayModelCredentials({ ...request, source: "owned" })).rejects.toThrow(
    "Yoplai credential is not available. Sign in again or pick another source.",
  );
});

it("prefers an owned key and keeps the environment path", async () => {
  const { createModelAuth } = await import("./model-auth.js");
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fake-owned" } }));
  vi.stubEnv("OPENAI_API_KEY", "fake-env");
  const { resolveModelAuth } = await createModelAuth();
  expect((await resolveModelAuth("openai"))?.auth.apiKey === "fake-owned").toBe(true);
  const env = await createModelAuth({ primaryProvider: "openai", mode: "api_key" });
  await fs.unlink(path.join(home, "auth.json"));
  expect((await env.resolveModelAuth("openai"))?.auth.apiKey === "fake-env").toBe(true);
});

it("refuses key commands and environment references", async () => {
  const { isLiteralKey } = await import("./model-auth.js");
  for (const candidate of ["!cmd", "$VAR", "key${VAR}", "  !cmd"]) expect(isLiteralKey(candidate)).toBe(false);
  expect(isLiteralKey("fake-literal-key")).toBe(true);
});

it.each([
  { source: "environment", stopReason: "stop", status: 200, reason: "", kind: "generic", retry: false, fallback: false },
  { source: "environment", stopReason: "error", status: 429, reason: "", kind: "rate_limit", retry: true, fallback: true },
  { source: "owned", stopReason: "error", status: 401, reason: "", kind: "generic", retry: false, fallback: false },
  { source: "environment", stopReason: "error", status: 400, reason: "Maximum context length exceeded", kind: "context_overflow", retry: false, fallback: false },
  { source: "owned", stopReason: "error", status: 403, reason: "Billing access denied", kind: "quota", retry: false, fallback: false },
  { source: "owned", stopReason: "error", status: 429, reason: "Quota exceeded", kind: "quota", retry: true, fallback: true },
] as const)("sanitizes $source provider results with HTTP $status ($kind)", async ({ source, stopReason, status, reason, kind, retry, fallback }) => {
  const { isRetryableProviderError, isFallbackEligibleError } = await import("@yoplai/shared");
  const { classifyRunFailure } = await import("@yoplai/shared/run-failure");
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const { createModelAuth } = await import("./model-auth.js");
  if (source === "owned") await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fake-owned" } }));
  else vi.stubEnv("OPENAI_API_KEY", "fake-env");
  const { runtime } = await createModelAuth();
  const provider = runtime.getProvider("openai")!;
  const model = runtime.getModels(provider.id)[0];
  const response: import("@earendil-works/pi-ai").AssistantMessage = {
    role: "assistant", content: stopReason === "stop" ? [{ type: "text", text: "Test reply." }] : [],
    provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(), stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  const providerStream = createAssistantMessageEventStream();
  runtime.registerNativeProvider({ ...provider, streamSimple: (_model, _context, options) => {
    void options?.onResponse?.({ status, headers: {} }, model);
    providerStream.push({ type: "start", partial: response });
    return providerStream;
  } });
  const stream = runtime.streamSimple(model, { messages: [] });
  const events = [];
  for await (const event of stream) {
    events.push(event);
    if (event.type !== "start") continue;
    expect(event.partial).not.toHaveProperty("diagnostics");
    expect(event.partial).not.toHaveProperty("errorMessage");
    response.diagnostics = [{ type: "provider_transport_failure", timestamp: Date.now(), error: { message: "fake-private-diagnostic", stack: "fake-private-stack" } }];
    response.stopReason = stopReason;
    if (stopReason === "error") {
      response.errorMessage = `${reason} fake-private-error`;
      providerStream.push({ type: "error", reason: stopReason, error: response });
    } else providerStream.push({ type: "done", reason: stopReason, message: response });
    providerStream.end(response);
  }
  const final = await stream.result();
  expect(final.stopReason).toBe(stopReason);
  expect(events.map((event) => event.type)).toEqual(["start", stopReason === "stop" ? "done" : "error"]);
  expect.soft(JSON.stringify({ events, final }).includes("fake-private-")).toBe(false);
  expect(final).not.toHaveProperty("diagnostics");
  const message = final.errorMessage ?? "";
  expect.soft(classifyRunFailure(final, message)).toBe(kind);
  expect.soft(isRetryableProviderError(final, message)).toBe(retry);
  expect.soft(isFallbackEligibleError(final, message)).toBe(fallback);
});

it.each([
  { code: "image_dimensions_too_large", expected: "400 invalid_request_error: An image in this conversation is too large for the model provider (image_dimensions_too_large). Try sending a smaller image." },
  { code: "sk-ant-invented-private-code", expected: "400 invalid_request_error." },
  { code: undefined, expected: "400 invalid_request_error." },
])("maps provider 400 codes to fixed copy", async ({ code, expected }) => {
  const { safeProviderError } = await import("./model-auth.js");
  const body = JSON.stringify({ error: {
    type: "invalid_request_error", code, message: "private provider detail",
  } });
  expect(safeProviderError(400, body)).toBe(expected);
});
