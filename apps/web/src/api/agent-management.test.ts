import { afterEach, expect, it, vi } from "vitest";
import { fetchAgentModels } from "./agent-management";

afterEach(() => vi.unstubAllGlobals());

it("gives each CLI's model rows the icon the gateway sends once per runtime", async () => {
  const icon = "data:image/svg+xml;base64,PHN2Zy8+";
  const row = { provider: "grok", source: "cli", runtime: "grok", runtimeName: "Grok CLI", credentialType: "oauth", default: false, ready: false, free: false };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    models: [
      { ...row, model: "orchid", name: "Orchid" },
      { ...row, model: "willow", name: "Willow" },
      { ...row, provider: "antigravity", runtime: "antigravity", runtimeName: "Antigravity", model: "aster", name: "Aster" },
      { ...row, provider: "openai", source: "owned", runtime: undefined, runtimeName: undefined, model: "gpt", name: "GPT" },
    ],
    runtimeIcons: { grok: icon, constructor: "ignored" },
  }), { headers: { "content-type": "application/json" } })));

  const models = await fetchAgentModels();

  expect(models.map(({ model, runtimeIcon }) => [model, runtimeIcon])).toEqual([
    ["orchid", icon], ["willow", icon], ["aster", undefined], ["gpt", undefined],
  ]);
});
