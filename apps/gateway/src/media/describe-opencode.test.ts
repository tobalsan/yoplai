import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";

// Real Pi request path: the outgoing request must carry the configured key and OpenCode's session header.
let root: string;
let home: string;
beforeEach(async () => {
  vi.resetModules();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "describe-opencode-"));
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
