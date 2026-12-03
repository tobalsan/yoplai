import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { Context, ImageContent } from "@earendil-works/pi-ai-durable";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";

let root: string;
let home: string;
const modelId = "gpt-6.2-sol";

beforeEach(async () => {
  vi.resetModules();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "durable-model-auth-"));
  home = path.join(root, "yoplai");
  await fs.mkdir(path.join(home, "agents", "test"), { recursive: true });
  await fs.writeFile(path.join(home, "yoplai.json"), JSON.stringify({ version: 3, agents: "agents/*" }));
  stubDesktopTestEnv(root, home);
  const { configureRelay } = await import("../relay/state.js");
  configureRelay("127.0.0.1", false);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function codexAgent(source: "codex" | "pi", expiresInSeconds = 60) {
  const accountId = "fixture-account";
  const payload = { exp: Math.floor(Date.now() / 1000) + expiresInSeconds, "https://api.openai.com/auth": { chatgpt_account_id: accountId } };
  const token = `fake.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
  const file = path.join(root, source === "codex" ? ".codex/auth.json" : ".pi/agent/auth.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(source === "codex"
    ? { tokens: { access_token: token, account_id: accountId } }
    : { "openai-codex": { type: "oauth", access: token, accountId } }));
  await fs.writeFile(path.join(home, "desktop-model-sources.json"), JSON.stringify({ [source]: "enabled" }));
  await fs.writeFile(path.join(home, "agents/test/agent.yaml"), [
    "id: test", "name: Test", "model:", "  provider: openai-codex",
    `  model: ${modelId}`, `  source: ${source}`, "system: Reply briefly.",
  ].join("\n"));
  const { getAgent } = await import("../config/index.js");
  const { createDurableModels } = await import("./models.js");
  const models = await createDurableModels(getAgent("test")!, async () => undefined);
  const model = models.getModel("openai-codex", modelId)!;
  return { models, model, token };
}

it.each(["codex", "pi"] as const)("streams a reply over SSE with the %s Codex login", async (source) => {
  const { models, model, token } = await codexAgent(source);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response([
    'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_fixture","role":"assistant","content":[]}}',
    'data: {"type":"response.output_text.delta","output_index":0,"delta":"Desktop reply"}',
    'data: {"type":"response.completed","response":{"id":"resp_fixture","status":"completed"}}',
  ].join("\n\n") + "\n\n", { headers: { "content-type": "text/event-stream" } }));
  const result = await models.streamSimple(model, {
    messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
  }, { fetch, transport: "websocket" }).result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(result.content).toMatchObject([{ type: "text", text: "Desktop reply" }]);
  expect(fetch.mock.calls[0]?.[0]).toBe("https://chatgpt.com/backend-api/codex/responses");
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(`Bearer ${token}`);
});

it("reports a provider-rejected Codex login from the HTTP status", async () => {
  const { models, model } = await codexAgent("codex");
  const onResponse = vi.fn();
  const result = await models.streamSimple(model, { messages: [] }, {
    fetch: async () => new Response('{"error":{"message":"Provider fixture error"}}', { status: 401 }),
    onResponse,
  }).result();
  expect(onResponse).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }), expect.objectContaining({ id: modelId }));
  expect(result).toMatchObject({
    stopReason: "error",
    errorMessage: "Your Codex login expired. Open Codex once, or sign in here.",
  });
});

it("refuses a locally expired Codex login before contacting the provider", async () => {
  const { models, model } = await codexAgent("codex", -60);
  const fetch = vi.fn<typeof globalThis.fetch>();
  const result = await models.streamSimple(model, { messages: [] }, { fetch }).result();
  expect(result).toMatchObject({
    stopReason: "error",
    errorMessage: "Codex CLI login is not available. Sign in again or pick another source.",
  });
  expect(fetch).not.toHaveBeenCalled();
});

const anthropicModelId = "claude-sonnet-4-6";

async function anthropicAgent(source: "environment" | "owned" | "pi" = "environment", fallback = false) {
  const credential = "invented-anthropic-key";
  if (source === "environment") vi.stubEnv("ANTHROPIC_API_KEY", credential);
  if (source === "owned") {
    await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: credential } }));
  }
  if (source === "pi") {
    await fs.mkdir(path.join(root, ".pi/agent"), { recursive: true });
    await fs.writeFile(path.join(root, ".pi/agent/auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: credential } }));
    await fs.writeFile(path.join(home, "desktop-model-sources.json"), JSON.stringify({ pi: "enabled" }));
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
  { source: "pi", fallback: false },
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
