import fs from "node:fs/promises";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";

// Real Pi request path: the outgoing request must carry the configured key, OpenCode's session header, or
// the provider's ambient auth when no key is configured.
let root: string;
let home: string;
beforeEach(async () => {
  vi.resetModules();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "describe-request-"));
  home = path.join(root, "yoplai");
  await fs.mkdir(home);
  stubDesktopTestEnv(root, home);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

function chatStream(text: string) {
  const chunks = [
    { id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ];
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

const opencodeGo = { provider: "opencode-go", model: "deepseek-v4.1-flash" };
it.each([
  { label: "an OpenCode Go key saved in Model access", target: opencodeGo, setup: () => fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ "opencode-go": { type: "api_key", key: "fake-saved-key" } })), key: "fake-saved-key" },
  { label: "an OpenCode Go key in the environment", target: opencodeGo, setup: async () => { vi.stubEnv("OPENCODE_API_KEY", "fake-env-key"); }, key: "fake-env-key" },
  {
    label: "a custom provider on opencode.ai from models.json",
    target: { provider: "vision", model: "vision-1" },
    setup: () => fs.writeFile(path.join(home, "models.json"), JSON.stringify({ providers: { vision: {
      baseUrl: "https://opencode.ai/zen/v1", api: "openai-completions", apiKey: "fake-config-key",
      models: [{ id: "vision-1", name: "Vision", input: ["text", "image"], contextWindow: 32_000, maxTokens: 4_096 }],
    } } })),
    key: "fake-config-key",
  },
])("describes an image with $label and OpenCode's session header", async ({ target, setup, key }) => {
  await setup();
  const requests: Array<{ authorization: string | null; session: string | null }> = [];
  vi.stubGlobal("fetch", async (input: string | Request | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    requests.push({ authorization: headers.get("authorization"), session: headers.get("x-opencode-session") });
    return chatStream("A red square");
  });
  const { describeImage } = await import("./describe.js");
  const config = { agents: [], extensions: {}, imageDescription: { enabled: true, ...target } } as never;
  await expect(describeImage(Buffer.from("image"), "image/png", config)).resolves.toBe("A red square");
  expect(requests).toEqual([{ authorization: `Bearer ${key}`, session: expect.any(String) }]);
  expect(requests[0].session).not.toBe("");
});

it("keeps Bedrock's ambient auth when no credential is configured", async () => {
  const requests: Array<{ url?: string; authorization?: string }> = [];
  // The AWS SDK talks HTTP/2 to Bedrock.
  const server = http2.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    req.resume();
    req.on("end", () => res.writeHead(400, { "content-type": "application/json", "x-amzn-errortype": "ValidationException" }).end(JSON.stringify({ message: "fixture" })));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    vi.stubEnv("AWS_BEDROCK_SKIP_AUTH", "1");
    vi.stubEnv("AWS_REGION", "us-east-1");
    await fs.writeFile(path.join(home, "models.json"), JSON.stringify({ providers: { "amazon-bedrock": { baseUrl: `http://127.0.0.1:${port}` } } }));
    const { describeImage } = await import("./describe.js");
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
    const runtime = await ModelRuntime.create({ authPath: path.join(home, "auth.json"), modelsPath: path.join(home, "models.json") });
    const model = runtime.getModels("amazon-bedrock").find((entry) => entry.input.includes("image"));
    const config = { agents: [], extensions: {}, imageDescription: { enabled: true, provider: "amazon-bedrock", model: model!.id } } as never;
    const error = await describeImage(Buffer.from("image"), "image/png", config).then(() => undefined, (failure: unknown) => String(failure));
    expect(error).not.toContain("not configured");
    expect(requests.length).toBeGreaterThan(0);
    // Skip-auth signs with Pi's dummy credentials for proxies that ignore the signature.
    expect(requests[0].authorization).toContain("Credential=dummy");
  } finally {
    server.close();
  }
});
