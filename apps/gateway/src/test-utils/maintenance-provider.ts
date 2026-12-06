import fs from "node:fs/promises";
import path from "node:path";
import { createAssistantMessageEventStream, type Provider } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { vi } from "vitest";

export const ownedClaudeKey = "fake-owned-maintenance-key";
export const claudeModel = { provider: "anthropic", model: "claude-haiku-5-5" };

/** A Claude API key saved by Yoplai, the source an agent should be re-picked onto. */
export async function seedOwnedClaudeKey(configHome: string) {
  await fs.writeFile(path.join(configHome, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: ownedClaudeKey } }));
}

/** A leftover Pi CLI login. Yoplai no longer reads it. */
export async function seedPiClaudeLogin(userHome: string, configHome: string) {
  const piHome = path.join(userHome, ".pi", "agent");
  await fs.mkdir(piHome, { recursive: true });
  await fs.writeFile(path.join(piHome, "auth.json"), JSON.stringify({
    anthropic: { type: "oauth", access: "sk-ant-oat-maintenance-fixture", expires: Date.now() + 60_000 },
  }));
  await fs.writeFile(path.join(configHome, "desktop-model-sources.json"), '{"pi":"warning-accepted"}');
}

export async function stubMaintenanceProvider(text: string) {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const create = ModelRuntime.create.bind(ModelRuntime);
  const streamSimple = vi.fn<Provider["streamSimple"]>((model) => {
    const stream = createAssistantMessageEventStream();
    const message = {
      ...fauxAssistantMessage(text),
      api: model.api,
      provider: model.provider,
      model: model.id,
    };
    stream.push({ type: "done", reason: "stop", message });
    stream.end(message);
    return stream;
  });
  const runtime = vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
    const instance = await create(options);
    const provider = instance.getProvider(claudeModel.provider);
    if (!provider) throw new Error("Anthropic fixture provider is missing");
    instance.registerNativeProvider({ ...provider, streamSimple });
    return instance;
  });
  return { streamSimple, restore: () => runtime.mockRestore() };
}
