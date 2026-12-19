import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { createAssistantMessageEventStream, type Context, type ImageContent } from "@earendil-works/pi-ai-durable";
import { createModels } from "@earendil-works/pi-ai-durable/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai-durable/providers/faux";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";

let root: string;
let home: string;
const modelId = "gpt-6.2-sol";

beforeEach(async () => {
  vi.resetModules();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "durable-model-auth-"));
  home = path.join(root, "mage");
  await fs.mkdir(path.join(home, "agents", "test"), { recursive: true });
  await fs.writeFile(path.join(home, "mage.json"), JSON.stringify({ version: 3, agents: "agents/*" }));
  stubDesktopTestEnv(root, home);
  const { configureRelay } = await import("../relay/state.js");
  configureRelay("127.0.0.1", false);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function codexAgent(source: "owned" | "codex" | "pi" | "claude-code" | "opencode", selectedModel = modelId) {
  await fs.writeFile(path.join(home, "agents/test/agent.yaml"), [
    "id: test", "name: Test", "model:", "  provider: openai-codex",
    `  model: ${selectedModel}`, `  source: ${source}`, "system: Reply briefly.",
  ].join("\n"));
  const { getAgent } = await import("../config/index.js");
  const { createDurableModels } = await import("./models.js");
  const models = await createDurableModels(getAgent("test")!, async () => undefined);
  return { models, model: models.getModel("openai-codex", selectedModel)! };
}

async function writeOwnedCodexSignIn() {
  const accountId = "fixture-account";
  const payload = { exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: accountId } };
  const token = `fake.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({
    "openai-codex": { type: "oauth", access: token, refresh: "invented-refresh", expires: Date.now() + 3_600_000, accountId },
  }));
  return token;
}

function codexReply() {
  return new Response([
    'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_fixture","role":"assistant","content":[]}}',
    'data: {"type":"response.output_text.delta","output_index":0,"delta":"Owned reply"}',
    'data: {"type":"response.completed","response":{"id":"resp_fixture","status":"completed"}}',
  ].join("\n\n") + "\n\n", { headers: { "content-type": "text/event-stream" } });
}

it.each(["stop", "aborted"] as const)("preserves thought times when a provider replaces its partial (%s)", async (reason) => {
  const { withDurableRequestPolicy } = await import("./models.js");
  const faux = fauxProvider();
  const models = createModels();
  const partial = fauxAssistantMessage([{ type: "thinking", thinking: "Counting the trees." }]);
  const final = fauxAssistantMessage([{ type: "thinking", thinking: "The count is four." }], { stopReason: reason });
  const reply = createAssistantMessageEventStream();
  models.setProvider({ ...faux.provider, streamSimple: () => reply });
  withDurableRequestPolicy(models, async () => undefined);
  const wrapped = models.streamSimple(faux.getModel(), { messages: [] });
  const start = Date.now();
  reply.push({ type: "thinking_start", contentIndex: 0, partial });
  const events = wrapped[Symbol.asyncIterator]();
  const opener = await events.next();
  expect(opener.value).toMatchObject({ type: "thinking_start", partial: { content: [{ thinking: "Counting the trees.", startedAt: expect.any(Number) }] } });
  const block = partial.content[0];
  expect(block).not.toHaveProperty("endedAt");
  const startedAt = Reflect.get(block, "startedAt");
  expect(startedAt).toBeGreaterThanOrEqual(start);

  const close = Date.now();
  reply.push({ type: "thinking_end", contentIndex: 0, content: "Counting the trees.", partial });
  expect((await events.next()).value).toMatchObject({ type: "thinking_end", partial: { content: [{ endedAt: expect.any(Number) }] } });
  const endedAt = Reflect.get(block, "endedAt");
  expect(endedAt).toBeGreaterThanOrEqual(close);
  if (reason === "stop") reply.push({ type: "done", reason, message: final });
  else reply.push({ type: "error", reason, error: final });
  reply.end(final);
  expect((await wrapped.result()).content).toEqual([{ type: "thinking", thinking: "The count is four.", startedAt, endedAt }]);
});

it("streams a reply with the owned ChatGPT sign-in", async () => {
  const token = await writeOwnedCodexSignIn();
  const { models, model } = await codexAgent("owned");
  const fetch = vi.fn<typeof globalThis.fetch>(async () => codexReply());
  const result = await models.streamSimple(model, {
    messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
  }, { fetch, transport: "websocket" }).result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(result.content).toMatchObject([{ type: "text", text: "Owned reply" }]);
  expect(fetch.mock.calls[0]?.[0]).toBe("https://chatgpt.com/backend-api/codex/responses");
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(`Bearer ${token}`);
});

it("loads a refreshed Codex model offline and streams a reply with it", async () => {
  await writeOwnedCodexSignIn();
  const refreshedModel = "gpt-fixture-99";
  const now = Date.now();
  await fs.writeFile(path.join(home, "models-store.json"), JSON.stringify({
    "openai-codex": {
      checkedAt: now,
      lastModified: now,
      models: [{
        id: refreshedModel, name: "Fixture Codex", api: "openai-codex-responses",
        provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api", type: "chat",
        reasoning: true, input: ["text"], contextWindow: 128_000, maxTokens: 16_384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    },
  }));
  const startupFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected startup fetch"));
  const { models, model } = await codexAgent("owned", refreshedModel).then((catalog) => {
    expect(startupFetch).not.toHaveBeenCalled();
    return catalog;
  }).finally(() => startupFetch.mockRestore());
  expect(model?.id).toBe(refreshedModel);

  const result = await models.streamSimple(model, {
    messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
  }, { fetch: async () => codexReply() }).result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(result.content).toMatchObject([{ type: "text", text: "Owned reply" }]);
});

it.each([
  { source: "codex", label: "Codex CLI", file: ".codex/auth.json" },
  { source: "pi", label: "Pi CLI", file: ".pi/agent/auth.json" },
] as const)("refuses a turn pinned to the removed $label login and never contacts the provider", async ({ source, label, file }) => {
  const token = `fake.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.sig`;
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await fs.writeFile(path.join(root, file), JSON.stringify({ tokens: { access_token: token, account_id: "fixture-account" }, "openai-codex": { type: "oauth", access: token, accountId: "fixture-account" } }));
  const { models, model } = await codexAgent(source);
  const fetch = vi.fn<typeof globalThis.fetch>();
  const result = await models.streamSimple(model, { messages: [] }, { fetch }).result();
  expect(result).toMatchObject({
    stopReason: "error",
    errorMessage: `${label} login is no longer supported. Pick a CLI runtime model or another source.`,
  });
  expect(fetch).not.toHaveBeenCalled();
});

const anthropicModelId = "claude-sonnet-4-6";

async function anthropicAgent(source: "environment" | "owned" = "environment", fallback = false) {
  const credential = "invented-anthropic-key";
  if (source === "environment") vi.stubEnv("ANTHROPIC_API_KEY", credential);
  if (source === "owned") {
    await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: credential } }));
  }
  await fs.writeFile(path.join(home, "agents/test/agent.yaml"), [
    "id: test", "name: Test", "model:", "  provider: anthropic",
    `  model: ${anthropicModelId}`, `  source: ${source}`, "system: Reply briefly.",
  ].join("\n"));
  const { getAgent } = await import("../config/index.js");
  const { createDurableModels } = await import("./models.js");
  const models = await createDurableModels(getAgent("test")!, async () => ({ fallback, primary: undefined }));
  return { models, model: models.getModel("anthropic", anthropicModelId)! };
}

function solidPng(width: number, height: number): ImageContent {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc((width * 3 + 1) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return { type: "image", mimeType: "image/png", data: bytes.toString("base64") };
}

function anthropicReply() {
  const events = [
    { type: "message_start", message: { id: "msg_fixture", model: anthropicModelId, content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Image thread reply" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

it("gets a reply with more than 20 images including oversized user and tool-result images", async () => {
  const { models, model } = await anthropicAgent();
  const small = solidPng(8, 8);
  const wide = solidPng(3010, 20);
  const tall = solidPng(20, 3010);
  const timestamp = Date.now();
  const transcript: Context = { messages: [
    { role: "user", content: [...Array.from({ length: 20 }, () => small), wide], timestamp },
    {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "toolCall", id: "toolu_fixture", name: "read", arguments: {} }],
    },
    { role: "toolResult", toolCallId: "toolu_fixture", toolName: "read", content: [tall], isError: false, timestamp },
    { role: "user", content: "Try again", timestamp },
  ] };
  const before = structuredClone(transcript);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => anthropicReply());
  const result = await models.streamSimple(model, transcript, { fetch }).result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(result.content).toMatchObject([{ type: "text", text: "Image thread reply" }]);

  const payload = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  const images: { media_type: string; data: string }[] = [];
  for (const message of payload.messages) {
    for (const block of message.content) {
      if (block.type === "image") images.push(block.source);
      if (block.type === "tool_result") {
        for (const part of block.content) if (part.type === "image") images.push(part.source);
      }
    }
  }
  expect(images).toHaveLength(22);
  expect(images.slice(0, 20)).toEqual(Array.from({ length: 20 }, () => ({
    type: "base64", media_type: "image/png", data: small.data,
  })));
  expect(images.slice(20).map(({ media_type, data }) => {
    const bytes = Buffer.from(data, "base64");
    if (media_type === "image/png") {
      expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    }
    expect(media_type).toBe("image/jpeg");
    expect(bytes.readUInt16BE(0)).toBe(0xffd8);
    for (let offset = 2; offset + 8 < bytes.length; offset += 2 + bytes.readUInt16BE(offset + 2)) {
      // Baseline and progressive JPEG start-of-frame markers carry the dimensions.
      if ([0xffc0, 0xffc2].includes(bytes.readUInt16BE(offset))) {
        return [bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5)];
      }
    }
    throw new Error("Missing JPEG frame");
  })).toEqual([[2000, 13], [13, 2000]]);
  expect(transcript).toEqual(before);
});

it.each([
  { source: "owned", fallback: false },
  { source: "environment", fallback: false },
  { source: "environment", fallback: true },
] as const)("keeps safe image rejection detail for $source credentials (fallback: $fallback)", async ({ source, fallback }) => {
  const { models, model } = await anthropicAgent(source, fallback);
  const result = await models.streamSimple(model, {
    messages: [{ role: "user", content: "Try again", timestamp: 0 }],
  }, {
    fetch: async () => Response.json({
      type: "error",
      error: { type: "invalid_request_error", message: "Many-image size cap. Private fixture detail." },
      error_code: "image_dimensions_too_large",
    }, { status: 400 }),
  }).result();

  expect(result.stopReason, result.errorMessage).toBe("error");
  expect(result.errorMessage).toBe(
    "400 invalid_request_error: An image in this conversation is too large for the model provider (image_dimensions_too_large). Try sending a smaller image.",
  );
  expect(result.diagnostics).toBeUndefined();
});

it("hides an unrecognized provider 400 code on the owned-key path", async () => {
  const { models, model } = await anthropicAgent("owned");
  const result = await models.streamSimple(model, {
    messages: [{ role: "user", content: "Try again", timestamp: 0 }],
  }, {
    fetch: async () => Response.json({
      error: { type: "invalid_request_error", code: "sk-ant-invented-private-code", message: "private provider detail" },
    }, { status: 400 }),
  }).result();

  expect(result).toMatchObject({ stopReason: "error", errorMessage: "400 invalid_request_error." });
  expect(result.diagnostics).toBeUndefined();
});

it.each([
  { provider: "openai", modelId: "gpt-5.4", body: { error: {
    type: "invalid_request_error", code: "sk-invented-private-code", message: "private provider detail",
  } } },
  { provider: "google", modelId: "gemini-2.5-flash", body: { error: {
    code: 400, status: "INVALID_ARGUMENT", message: "private provider detail",
  } } },
])("sanitizes an owned-key HTTP 400 from $provider", async ({ provider, modelId, body }) => {
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ [provider]: { type: "api_key", key: "invented-provider-key" } }));
  await fs.writeFile(path.join(home, "agents/test/agent.yaml"), [
    "id: test", "name: Test", "model:", `  provider: ${provider}`,
    `  model: ${modelId}`, "  source: owned", "system: Reply briefly.",
  ].join("\n"));
  const { getAgent } = await import("../config/index.js");
  const { createDurableModels } = await import("./models.js");
  const models = await createDurableModels(getAgent("test")!, async () => undefined);
  const model = models.getModel(provider, modelId)!;
  const result = await models.streamSimple(model, {
    messages: [{ role: "user", content: "Try again", timestamp: 0 }],
  }, {
    fetch: async () => Response.json(body, { status: 400 }),
  }).result();

  expect(result.stopReason, result.errorMessage).toBe("error");
  expect(result.errorMessage).toBe("400 invalid_request_error.");
});

it("keeps a fallback provider error from being retried when the 400 body says overloaded", async () => {
  const { models, model } = await anthropicAgent("environment", true);
  const result = await models.streamSimple(model, {
    messages: [{ role: "user", content: "Try again", timestamp: 0 }],
  }, {
    fetch: async () => Response.json({
      error: { type: "invalid_request_error", message: "Provider overloaded. Private fixture detail." },
    }, { status: 400 }),
  }).result();

  expect(result).toMatchObject({ stopReason: "error", errorMessage: "The fallback provider reached capacity." });
});
