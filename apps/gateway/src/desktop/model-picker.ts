import type { Api, Model } from "@earendil-works/pi-ai";

const preferred: Readonly<Record<string, readonly string[]>> = {
  "openai-codex": ["gpt-6-astra", "gpt-5.6-sol"],
  anthropic: ["claude-haiku-5-5", "claude-haiku-4-5"],
  openai: ["gpt-6-luna"],
  google: ["gemini-2.5-flash"],
  openrouter: ["anthropic/claude-haiku-5.5"],
  opencode: ["deepseek-v4.1-flash"],
  "opencode-go": ["deepseek-v4.1-flash"],
  zai: ["glm-5.3-flash"],
  deepseek: ["deepseek-flash"],
};

// Pi coding-agent 1.9.1 defaultModelPerProvider (core/model-resolver).
// Yoplai overrides OpenRouter's moonshotai/kimi-k2.7-code.
export const strongModels: ReadonlyMap<string, string> = new Map([
  ["amazon-bedrock", "us.anthropic.claude-opus-5-5"],
  ["ant-ling", "Ling-3.1-flash"],
  ["anthropic", "claude-opus-5-5"],
  ["openai", "gpt-6.2-sol"],
  ["azure", "gpt-6.2-sol"],
  ["openai-codex", "gpt-6.2-sol"],
  ["radius", "deepseek-v4.1-flash"],
  ["nvidia", "nvidia/nemotron-3.5-super-vl-120b-a12b"],
  ["deepseek", "deepseek-v4-pro"],
  ["google", "gemini-4-argon"],
  ["google-vertex", "gemini-4-argon"],
  ["google-ai-ultra", "gemini-4-hydrogen"],
  ["github-copilot", "gpt-6.1-sol"],
  ["openrouter", "moonshotai/kimi-k3.1-pro"],
  ["vercel-ai-gateway", "zai/glm-5.3"],
  ["xai", "grok-4.7"],
  ["groq", "openai/gpt-oss-120b"],
  ["cerebras", "gpt-oss-120b"],
  ["zai", "glm-5.3"],
  ["zai-coding-cn", "glm-5.3"],
  ["mistral", "mistral-medium-latest"],
  ["minimax", "MiniMax-M3"],
  ["minimax-cn", "MiniMax-M3"],
  ["moonshotai", "kimi-k2.7-code"],
  ["moonshotai-cn", "kimi-k2.7-code"],
  ["huggingface", "moonshotai/Kimi-K2.7-Code"],
  ["fireworks", "accounts/fireworks/models/kimi-k3"],
  ["together", "moonshotai/Kimi-K3"],
  ["baseten", "zai-org/GLM-5.3"],
  ["opencode", "kimi-k3.1-pro"],
  ["opencode-go", "kimi-k3.1-pro"],
  ["kimi-coding", "kimi-for-coding"],
  ["meta", "muse-spark-1.3"],
  ["cloudflare-workers-ai", "@cf/zai-org/glm-5.3"],
  ["cloudflare-ai-gateway", "workers-ai/@cf/zai-org/glm-5.3"],
  ["qwen-token-plan", "qwen3.8-max"],
  ["qwen-token-plan-cn", "qwen3.8-max"],
  ["qwen-token-plan-individual", "qwen3.8-max"],
  ["qwen-token-plan-individual-cn", "qwen3.8-max"],
  ["xiaomi", "mimo-v2.6-pro"],
  ["xiaomi-token-plan-cn", "mimo-v2.6-pro"],
  ["xiaomi-token-plan-ams", "mimo-v2.6-pro"],
  ["xiaomi-token-plan-sgp", "mimo-v2.6-pro"],
]);

export function freeModel(model: Model<Api>): boolean {
  return /[:-]free$/i.test(model.id);
}

export function pickerModel(model: Model<Api>): boolean {
  return freeModel(model) || (model.id.toLowerCase() !== "free" && Object.values(model.cost).some((cost) => typeof cost === "number" && cost > 0));
}

export function defaultModel(models: readonly Model<Api>[]) {
  const candidates = models.filter((model) => !freeModel(model) && pickerModel(model));
  const provider = candidates[0]?.provider;
  const ids = provider && Object.hasOwn(preferred, provider) ? preferred[provider] : [];
  return ids.map((id) => candidates.find((model) => model.id === id)).find(Boolean) ?? candidates[0];
}

export function createModelReadiness() {
  const ready = new Map<string, { source: string; provider: string; model: string }>();
  const key = (source: string, provider: string, model: string) => JSON.stringify([source, provider, model]);
  return {
    isReady(source: string, provider: string, model: string) { return ready.has(key(source, provider, model)); },
    record(source: string, provider: string, model: string, success: boolean) {
      const id = key(source, provider, model);
      if (success) {
        if (ready.size >= 4096 && !ready.has(id)) ready.delete(ready.keys().next().value!);
        ready.set(id, { source, provider, model });
      } else ready.delete(id);
    },
    clear(source: string, provider?: string) {
      for (const [id, record] of ready) {
        if (record.source === source && (provider === undefined || record.provider === provider)) ready.delete(id);
      }
    },
  };
}

export const modelReadiness = createModelReadiness();
