import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GatewayConfigSchema } from "@yoplai/shared";
import { loadExtensions } from "./registry.js";

async function loadedIds(extensions?: Record<string, unknown>) {
  const extensionsPath = await mkdtemp(path.join(tmpdir(), "yoplai-empty-extensions-"));
  const config = GatewayConfigSchema.parse({
    version: 2,
    extensionsPath,
    agents: [{ id: "main", name: "Main", workspace: "~/agents/main", model: { provider: "anthropic", model: "claude" }, extensions }],
  });
  try {
    return (await loadExtensions(config)).map((e) => e.id);
  } finally {
    await rm(extensionsPath, { recursive: true, force: true });
  }
}

describe("human-chat registration", () => {
  it("is always loaded, so rooms can use it for agents without configuration", async () => {
    expect(await loadedIds()).toContain("human-chat");
    expect(await loadedIds({ "human-chat": { enabled: false } })).toContain("human-chat");
  });
  it("loads when an agent has the block", async () => {
    expect(await loadedIds({ "human-chat": {} })).toContain("human-chat");
  });
  it("loads for a bare `human-chat:` key (null in YAML)", async () => {
    expect(await loadedIds({ "human-chat": null })).toContain("human-chat");
  });
});
