import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";

// Real Pi request path (no compat mock): the outgoing request must carry OpenCode's session header.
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

it("sends OpenCode's session header with an OpenCode Go image description", async () => {
  vi.stubEnv("OPENCODE_API_KEY", "fake-env-key");
  const sessions: Array<string | null> = [];
  vi.stubGlobal("fetch", async (input: string | Request | URL, init?: RequestInit) => {
    sessions.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("x-opencode-session"));
    return chatStream("A red square");
  });
  const { describeImage } = await import("./describe.js");
  const config = { agents: [], extensions: {}, imageDescription: { enabled: true, provider: "opencode-go", model: "deepseek-v4.1-flash" } } as never;
  await expect(describeImage(Buffer.from("image"), "image/png", config)).resolves.toBe("A red square");
  expect(sessions).toHaveLength(1);
  expect(sessions[0]).toBeTruthy();
});
