import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root: string;
let home: string;
beforeEach(async () => {
  vi.resetModules();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-picker-"));
  home = path.join(root, "yoplai");
  await fs.mkdir(home);
  stubDesktopTestEnv(root, home);
  const { configureRelay } = await import("../relay/state.js");
  configureRelay("127.0.0.1", false);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

function successfulCall(text = "OK", status: "completed" | "incomplete" = "completed") {
  const item = { id: "fixture", type: "message", role: "assistant", status, content: [{ type: "output_text", text, annotations: [] }] };
  const events = [
    { type: "response.output_item.done", output_index: 0, item },
    { type: `response.${status}`, response: { id: "fixture", status, incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null, output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

it.each([
  ["completed", "Use the project plan.", { text: "Use the project plan.\n", source: "model" }],
  ["incomplete", "Use the project plan.\n\n- The project", { text: "Use the project plan.\n", source: "model" }],
  ["incomplete", "# Role\n\n- The project", { text: "You are Fixture.\nAsk for details when you need them.\n", source: "template" }],
] as const)("writes clean instructions for a %s model reply", async (status, reply, expected) => {
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fake-picker-key" } }));
  vi.stubGlobal("fetch", async () => successfulCall(reply, status));
  const { createModelAccess } = await import("./model-access.js");
  const { createInstructionWriter } = await import("./agent-instructions.js");
  const model = { provider: "openai", model: "gpt-4.1-mini" };
  const { getAuth } = createModelAccess(home);
  await expect(createInstructionWriter(getAuth)({ name: "Fixture", model })).resolves.toEqual(expected);
});

it("lists a default without calling the model and marks it ready after a successful check", async () => {
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fake-picker-key" } }));
  const call = vi.fn(async () => successfulCall());
  vi.stubGlobal("fetch", call);
  const { createModelAccess } = await import("./model-access.js");
  const { routes } = createModelAccess(home);
  const list = async () => (await (await routes.request("/models")).json()).models;
  expect(await list()).toEqual(expect.arrayContaining([expect.objectContaining({ provider: "openai", model: "gpt-4.1-mini", ready: false, default: true })]));
  expect(call).not.toHaveBeenCalled();
  const res = await routes.request("/models/check", { method: "POST", body: '{"provider":"openai","model":"gpt-4.1-mini"}' });
  expect(await res.json()).toMatchObject({ ready: true });
  expect(await list()).toEqual(expect.arrayContaining([expect.objectContaining({ provider: "openai", model: "gpt-4.1-mini", ready: true, default: true })]));
  expect(call).toHaveBeenCalledTimes(1);
  expect((await routes.request("/openai", { method: "DELETE" })).status).toBe(204);
  expect(await list()).toEqual([]);
});

it("does not set a default or probe an API key for a free-only catalog", async () => {
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fake-picker-key" } }));
  const { createModelAccess } = await import("./model-access.js");
  const { createModelAuth } = await import("./model-auth.js");
  const auth = await createModelAuth({ home });
  const base = auth.runtime.getModel("openai", "gpt-4.1-mini")!;
  const free = { ...base, id: "fixture:free", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const read = auth.runtime.getModels.bind(auth.runtime);
  vi.spyOn(auth.runtime, "getModels").mockImplementation((provider) => provider === "openai" ? [free] : read(provider));
  const available = auth.runtime.getAvailable.bind(auth.runtime);
  vi.spyOn(auth.runtime, "getAvailable").mockImplementation(async (provider) => provider === "openai" ? [free] : available(provider));
  const checkKey = vi.fn(async () => true as const);
  const { routes } = createModelAccess(home, { createAuth: async () => auth, checkKey });
  expect(await (await routes.request("/models")).json()).toEqual({ models: [
    expect.objectContaining({ provider: "openai", model: free.id, default: false, free: true, ready: false }),
  ] });
  const status = await (await routes.request("/")).json();
  expect(status.apiKeyProviders).not.toContainEqual(expect.objectContaining({ id: "openai" }));
  const probe = await routes.request("/api-key", { method: "POST", body: JSON.stringify({ provider: "openai", key: "fake-new-key" }) });
  expect(probe.status).toBe(404);
  expect(checkKey).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

it("does not use the old key when a provider rejects the submitted key", async () => {
  const file = path.join(home, "auth.json");
  const before = JSON.stringify({ openai: { type: "api_key", key: "fake-old-key" } });
  await fs.writeFile(file, before);
  const call = vi.fn(async (_input: unknown, init?: RequestInit) => new Headers(init?.headers).get("authorization") === "Bearer fake-new-key" ? successfulCall() : new Response('{"error":{"message":"fake-private-error"}}', { status: 401 }));
  vi.stubGlobal("fetch", call);
  const { createModelAccess } = await import("./model-access.js");
  const { routes } = createModelAccess(home);
  const check = (key: string) => routes.request("/api-key", { method: "POST", body: JSON.stringify({ provider: "openai", checkOnly: true, key }) });
  const bad = await check("fake-bad-key");
  expect(bad.status).toBe(422);
  expect((await bad.text()).includes("fake-private-error")).toBe(false);
  expect((await check("fake-new-key")).status).toBe(200);
  expect(call).toHaveBeenCalledTimes(2);
  expect((await fs.readFile(file, "utf8")) === before).toBe(true);
});

function providerStream(events: Array<{ type?: string; [key: string]: unknown }>) {
  return new Response(events.map((event) => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

it("lists a separate default row for the stored key and environment key of the same provider", async () => {
  vi.stubEnv("OPENAI_API_KEY", "fake-environment-key");
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fake-owned-key" } }));
  const { createModelAccess } = await import("./model-access.js");
  const { models } = await (await createModelAccess(home).routes.request("/models")).json();
  expect(models.filter((row: { provider: string; model: string }) => row.provider === "openai" && row.model === "gpt-4.1-mini")).toEqual([
    expect.objectContaining({ source: "owned", credentialType: "api_key", default: true, ready: false }),
    expect.objectContaining({ source: "environment", credentialType: "api_key", default: true, ready: false }),
  ]);
});

it("checks the chosen environment row using the environment key", async () => {
  vi.stubEnv("OPENAI_API_KEY", "fake-environment-key");
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fake-owned-key" } }));
  const usedEnv: boolean[] = [];
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    usedEnv.push(new Headers(init?.headers).get("authorization") === "Bearer fake-environment-key");
    return successfulCall();
  });
  const { createModelAccess } = await import("./model-access.js");
  const { routes } = createModelAccess(home);
  const response = await routes.request("/models/check", {
    method: "POST", body: '{"provider":"openai","model":"gpt-4.1-mini","source":"environment"}',
  });
  expect(response.status).toBe(200);
  expect(usedEnv).toEqual([true]);
  const { models } = await (await routes.request("/models")).json();
  expect(models.filter((row: { provider: string; model: string }) => row.provider === "openai" && row.model === "gpt-4.1-mini")).toEqual([
    expect.objectContaining({ source: "owned", ready: false }),
    expect.objectContaining({ source: "environment", ready: true }),
  ]);
});

it.each(["desktop", "web"])("uses the pinned environment key over a stored key on the %s gateway", async (mode) => {
  vi.stubEnv("YOPLAI_DESKTOP", mode === "desktop" ? "1" : undefined);
  vi.stubEnv("OPENAI_API_KEY", "fake-environment-key");
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "fake-owned-key" } }));
  const matches: boolean[] = [];
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    matches.push(new Headers(init?.headers).get("authorization") === "Bearer fake-environment-key");
    return successfulCall();
  });
  const { createModelAuth } = await import("./model-auth.js");
  const { runtime, requireModelAuth } = await createModelAuth({ home, primaryProvider: "openai", primaryModel: "gpt-4.1-mini", primarySource: "environment", mode: "api_key" });
  const model = runtime.getModel("openai", "gpt-4.1-mini")!;
  await requireModelAuth(model);
  expect(await runtime.checkAuth("openai")).toMatchObject({ source: "environment" });
  expect((await runtime.completeSimple(model, { messages: [] })).stopReason).toBe("stop");
  expect(matches).toEqual([true]);
});

it("fails a pinned Yoplai key with an unset reference while an environment key exists", async () => {
  vi.stubEnv("OPENAI_API_KEY", "fake-environment-key");
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "$FIXTURE_UNSET" } }));
  const callProvider = vi.fn(async () => successfulCall());
  vi.stubGlobal("fetch", callProvider);
  const { createModelAuth } = await import("./model-auth.js");
  const { runtime } = await createModelAuth({ home, primaryProvider: "openai", primaryModel: "gpt-4.1-mini", primarySource: "owned" });
  const model = runtime.getModel("openai", "gpt-4.1-mini")!;
  expect(await runtime.completeSimple(model, { messages: [] })).toMatchObject({
    stopReason: "error", errorMessage: "Yoplai credential is not available. Sign in again or pick another source.",
  });
  expect(callProvider).not.toHaveBeenCalled();
});

it("does not substitute the ambient Cloudflare key for an unresolved Yoplai key", async () => {
  vi.stubEnv("CLOUDFLARE_API_KEY", "fake-environment-key");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "fixture-account");
  const provider = "cloudflare-workers-ai";
  const id = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ [provider]: { type: "api_key", key: "$FIXTURE_UNSET" } }));
  const callProvider = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", callProvider);
  const { createModelAuth } = await import("./model-auth.js");
  const { runtime } = await createModelAuth({ home, primaryProvider: provider, primaryModel: id, primarySource: "owned" });
  const model = runtime.getModel(provider, id)!;
  expect(await runtime.completeSimple(model, { messages: [] })).toMatchObject({
    stopReason: "error", errorMessage: "Yoplai credential is not available. Sign in again or pick another source.",
  });
  expect(callProvider).not.toHaveBeenCalled();
});

it.each(["$FIXTURE_MODEL_KEY", "!printf fake-config-key"])("lists and uses a native models.json credential configured as %s", async (apiKey) => {
  vi.stubEnv("FIXTURE_MODEL_KEY", "fake-config-key");
  await fs.writeFile(path.join(home, "models.json"), JSON.stringify({ providers: { openai: { apiKey } } }));
  const { createModelAccess } = await import("./model-access.js");
  const { routes } = createModelAccess(home);
  const { models } = await (await routes.request("/models")).json();
  expect(models.find((row: { provider: string; model: string }) => row.provider === "openai" && row.model === "gpt-4.1-mini")).toMatchObject({
    source: "environment", native: true, credentialType: "api_key",
  });
  const matches: boolean[] = [];
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    matches.push(new Headers(init?.headers).get("authorization") === "Bearer fake-config-key");
    return successfulCall();
  });
  const response = await routes.request("/models/check", {
    method: "POST", body: '{"provider":"openai","model":"gpt-4.1-mini","source":"environment"}',
  });
  expect(response.status).toBe(200);
  expect(matches).toEqual([true]);
});

it("does not treat the Bedrock ambient credential sentinel as a separate API key", async () => {
  vi.stubEnv("AWS_PROFILE", "fixture-profile");
  const { createModelAccess } = await import("./model-access.js");
  const { routes, getAuth } = createModelAccess(home);
  const bedrock = async () => (await (await routes.request("/models")).json()).models.filter((row: { provider: string }) => row.provider === "amazon-bedrock");
  expect(await bedrock()).toContainEqual(expect.objectContaining({ source: "environment", native: true }));
  const choice = (await bedrock()).find((row: { default: boolean }) => row.default);
  const { runtime, requireModelAuth } = await getAuth(choice);
  const model = runtime.getModel(choice.provider, choice.model)!;
  await expect(requireModelAuth(model)).resolves.toBeUndefined();
  expect(await runtime.checkAuth("amazon-bedrock")).toMatchObject({ source: "environment" });
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ "amazon-bedrock": { type: "api_key", key: "fake-bedrock-key" } }));
  expect(await bedrock()).not.toContainEqual(expect.objectContaining({ source: "environment" }));
});

it("does not list previously enabled device credentials in a non-desktop gateway", async () => {
  const file = path.join(root, ".pi/agent/auth.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ openai: { type: "api_key", key: "fake-device-key" } }));
  await fs.writeFile(path.join(home, "desktop-model-sources.json"), '{"pi":"enabled"}');
  vi.stubEnv("YOPLAI_DESKTOP", undefined);
  const { createModelAccess } = await import("./model-access.js");
  const response = await createModelAccess(home).routes.request("/models");
  expect(await response.json()).toEqual({ models: [] });
});

it("probes and generates instructions at the current endpoint after opening setup", async () => {
  const { createServer } = await import("node:http");
  const requests: Array<{ path?: string; submitted: boolean }> = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, submitted: req.headers.authorization === "Bearer fake-submitted-key" });
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    void successfulCall().text().then((text) => res.end(text));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const bound = server.address();
    if (!bound || typeof bound === "string") throw new Error("The test server did not bind.");
    const baseUrl = `http://127.0.0.1:${bound.port}`;
    const setEndpoint = (name: string) => fs.writeFile(path.join(home, "models.json"), JSON.stringify({
      providers: { openai: { baseUrl: `${baseUrl}/${name}` } },
    }));
    await setEndpoint("old");
    const fetchLocal = globalThis.fetch;
    const otherEndpoint = vi.fn();
    vi.stubGlobal("fetch", (input: string | Request | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== new URL(baseUrl).origin) {
        otherEndpoint();
        return Promise.resolve(new Response(null, { status: 401 }));
      }
      return fetchLocal(input, init);
    });
    const { createModelAccess } = await import("./model-access.js");
    const { createInstructionWriter } = await import("./agent-instructions.js");
    const { routes, getAuth } = createModelAccess(home);
    expect((await routes.request("/")).status).toBe(200);
    await setEndpoint("current");
    const checked = await routes.request("/api-key", { method: "POST", body: JSON.stringify({ provider: "openai", key: "fake-submitted-key" }) });
    expect(await checked.json()).toMatchObject({ ready: true, saved: true });
    const write = createInstructionWriter(getAuth);
    expect(await write({ name: "Fixture", model: { provider: "openai", model: "gpt-4.1-mini" } })).toMatchObject({ source: "model" });
    expect(requests).toEqual([
      { path: "/current/responses", submitted: true },
      { path: "/current/responses", submitted: true },
    ]);
    expect(otherEndpoint).not.toHaveBeenCalled();
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

it("lists only the Copilot models that the owned account can use", async () => {
  const allowed = "claude-fable-5.1";
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ "github-copilot": {
    type: "oauth", access: "fake-copilot-access", refresh: "fake-copilot-refresh",
    expires: Date.now() + 3_600_000, availableModelIds: [allowed],
  } }));
  const call = vi.fn(async () => new Response(null, { status: 500 }));
  vi.stubGlobal("fetch", call);
  const { createModelAccess } = await import("./model-access.js");
  const response = await createModelAccess(home).routes.request("/models");
  expect(response.status).toBe(200);
  const body = await response.json() as { models: Array<{ provider: string }> };
  expect(body.models.filter((model) => model.provider === "github-copilot")).toEqual([
    expect.objectContaining({ model: allowed, source: "owned", default: true, ready: false }),
  ]);
  expect(call).not.toHaveBeenCalled();
});

it("does not send a submitted key when the model config is invalid", async () => {
  await fs.writeFile(path.join(home, "models.json"), '{"providers":');
  const call = vi.fn(async () => successfulCall());
  vi.stubGlobal("fetch", call);
  const { createModelAccess } = await import("./model-access.js");
  const response = await createModelAccess(home).routes.request("/api-key", {
    method: "POST", body: JSON.stringify({ provider: "openai", key: "fake-submitted-key", checkOnly: true }),
  });
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: "key_check_failed", message: "The API key check failed." });
  expect(call).not.toHaveBeenCalled();
});

it.each([
  { level: "provider", config: { headers: { "x-goog-api-key": "fake-configured-key" } } },
  { level: "model", config: { modelOverrides: { "gemini-2.5-flash": { headers: { "x-test-label": "test" } } } } },
])("refuses a custom header on the $level without a request or save", async ({ config }) => {
  await fs.writeFile(path.join(home, "models.json"), JSON.stringify({ providers: { google: config } }));
  const call = vi.fn(async () => successfulCall());
  vi.stubGlobal("fetch", call);
  const { createModelAccess } = await import("./model-access.js");
  const { routes } = createModelAccess(home);
  const response = await routes.request("/api-key", {
    method: "POST", body: JSON.stringify({ provider: "google", key: "fake-bad-key" }),
  });
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: "key_check_failed", message: "Yoplai cannot check this key because the model config adds custom headers." });
  expect(call).not.toHaveBeenCalled();
  expect(await (await routes.request("/")).json()).toMatchObject({ owned: [] });
});

it.each([
  { provider: "google", host: "generativelanguage.googleapis.com", header: "x-goog-api-key", value: "fake-submitted-key" },
  { provider: "cloudflare-ai-gateway", host: "gateway.ai.cloudflare.com", header: "cf-aig-authorization", value: "Bearer fake-submitted-key" },
  { provider: "openai", host: "api.openai.com", header: "authorization", value: "Bearer fake-submitted-key" },
])("checks the submitted key through native $provider auth", async ({ provider, host, header, value }) => {
  if (provider === "cloudflare-ai-gateway") {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "fixture-account");
    vi.stubEnv("CLOUDFLARE_GATEWAY_ID", "fixture-gateway");
  }
  const calls: Array<{ host: string; keyMatches: boolean }> = [];
  vi.stubGlobal("fetch", async (input: string | Request | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const keyMatches = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get(header) === value;
    calls.push({ host: url.hostname, keyMatches });
    if (!keyMatches || url.hostname !== host) return new Response(null, { status: 401 });
    if (provider === "google") return providerStream([{ candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }] }]);
    if (url.pathname.endsWith("/messages")) return providerStream([
      { type: "message_start", message: { id: "fake", type: "message", role: "assistant", content: [], stop_reason: null, model: "fixture", usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]);
    return successfulCall();
  });
  if (provider === "cloudflare-ai-gateway") {
    const { createModelAuth, checkLiteralModelKey } = await import("./model-auth.js");
    const { defaultModel } = await import("./model-picker.js");
    const { runtime } = await createModelAuth({ home });
    const model = defaultModel(runtime.getModels(provider));
    expect(await checkLiteralModelKey(provider, "fake-submitted-key", model!.id, home)).toBe(true);
  } else {
    const { createModelAccess } = await import("./model-access.js");
    const { routes } = createModelAccess(home);
    const save = provider === "openai";
    const response = await routes.request("/api-key", {
      method: "POST", body: JSON.stringify({ provider, key: "fake-submitted-key", ...(!save && { checkOnly: true }) }),
    });
    expect(await response.json()).toMatchObject({ provider, ready: true, saved: save });
    if (save) {
      const credentials = JSON.parse(await fs.readFile(path.join(home, "auth.json"), "utf8"));
      expect(credentials.openai?.key === "fake-submitted-key").toBe(true);
    }
  }
  expect(calls).toEqual([{ host, keyMatches: true }]);
});

it("sends an OpenCode session with an OpenCode Go key check", async () => {
  const sessions: Array<string | null> = [];
  vi.stubGlobal("fetch", async (input: string | Request | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    sessions.push(headers.get("x-opencode-session"));
    if (headers.get("authorization") !== "Bearer fake-submitted-key") return new Response(null, { status: 401 });
    if (!headers.get("x-opencode-session")) {
      return Response.json({ type: "error", error: { type: "MissingSessionID", message: "Request is missing x-opencode-session" } }, { status: 400 });
    }
    return providerStream([
      { id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] },
      { id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ]);
  });
  const { createModelAccess } = await import("./model-access.js");
  const response = await createModelAccess(home).routes.request("/api-key", {
    method: "POST", body: JSON.stringify({ provider: "opencode-go", key: "fake-submitted-key", checkOnly: true }),
  });
  expect(await response.json()).toMatchObject({ provider: "opencode-go", ready: true, saved: false });
  expect(sessions).toHaveLength(1);
  expect(sessions[0]).toBeTruthy();
});

it.each([
  { provider: "opencode-go", baseUrl: "https://opencode.ai/inference/go/openai/v1", session: true },
  { provider: "fixture", baseUrl: "https://opencode.ai/zen/v1", session: true },
  { provider: "anthropic", baseUrl: "https://api.anthropic.com", session: false },
  { provider: "fixture", baseUrl: "https://opencode.ai.example.com/v1", session: false },
])("gives one-off calls a session only for OpenCode targets: $provider $baseUrl", async ({ provider, baseUrl, session }) => {
  const { completeModelOnce } = await import("./model-auth.js");
  const completeSimple = vi.fn(async () => ({ stopReason: "stop", content: [{ type: "text", text: "OK" }] }));
  const runtime = { completeSimple } as unknown as Parameters<typeof completeModelOnce>[0];
  const model = { provider, baseUrl, id: "fixture" } as Parameters<typeof completeModelOnce>[1];
  expect(await completeModelOnce(runtime, model, "Reply with OK.")).toBe("OK");
  const options = (completeSimple.mock.calls[0] as unknown[])[2] as { sessionId?: string };
  expect(Boolean(options.sessionId)).toBe(session);
});


it("lists and accepts only providers that need no input other than the key", async () => {
  const call = vi.fn(async () => successfulCall());
  vi.stubGlobal("fetch", call);
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "fixture-account");
  vi.stubEnv("CLOUDFLARE_GATEWAY_ID", "fixture-gateway");
  const { createModelAccess } = await import("./model-access.js");
  const { routes } = createModelAccess(home);
  const status = await (await routes.request("/")).json() as { apiKeyProviders: Array<{ id: string }> };
  const choices = status.apiKeyProviders.map(({ id }) => id);
  expect(choices).toContain("openai");
  for (const provider of ["amazon-bedrock", "cloudflare-ai-gateway", "cloudflare-workers-ai", "google-vertex"]) {
    expect(choices).not.toContain(provider);
    for (const checkOnly of [false, true]) {
      const response = await routes.request("/api-key", {
        method: "POST", body: JSON.stringify({ provider, key: "fake-submitted-key", checkOnly }),
      });
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: "unsupported_provider", message: "This provider needs more than an API key. Use another provider." });
    }
  }
  expect(call).not.toHaveBeenCalled();
  expect(await (await routes.request("/")).json()).toMatchObject({ owned: [] });
});
