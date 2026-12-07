import { isPiSdk, UserFacingError, type AgentRuntime } from "@yoplai/shared";
import { getExtensionRuntime } from "../extensions/registry.js";
import type { SdkAdapter, SdkId } from "./types.js";
import { piAdapter } from "./pi/adapter.js";
import { durableReportEnv } from "../durable/env.js";
import { createRuntimeHost } from "./runtime-host.js";
import { getRuntimeFeatures, runtimeUnavailableMessage } from "./runtime-features.js";

export function listAgentRuntimes() {
  const runtimes: Pick<AgentRuntime, "id" | "displayName" | "singleUserOnly" | "status" | "listModels">[] = [
    piAdapter,
    ...Array.from(getExtensionRuntime().getAgentRuntimes().values(), ({ runtime }) => runtime),
  ];
  return runtimes.map(({ id, displayName, singleUserOnly, status, listModels }) => ({
    id,
    displayName,
    features: getRuntimeFeatures(id),
    singleUserOnly: singleUserOnly === true,
    hasStatus: typeof status === "function",
    hasListModels: typeof listModels === "function",
  }));
}

export function getSdkAdapter(id: SdkId): SdkAdapter {
  if (isPiSdk(id)) return piAdapter;
  const runtime = getExtensionRuntime().getAgentRuntimes().get(id)?.runtime;
  if (!runtime) {
    return {
      id,
      displayName: id,
      capabilities: { queueWhileStreaming: false, interrupt: false, toolEvents: false, fullHistory: false },
      resolveDisplayModel: ({ model }) => ({ provider: model.provider, model: model.model }),
      async run() { throw new UserFacingError(runtimeUnavailableMessage(id)); },
    };
  }
  return {
    id,
    displayName: runtime.displayName,
    capabilities: { ...runtime.capabilities },
    resolveDisplayModel: runtime.resolveDisplayModel.bind(runtime),
    abort: runtime.abort?.bind(runtime),
    queueMessage: runtime.queueMessage?.bind(runtime),
    async run({ extensionRuntime, ...params }) {
      const { host, close } = createRuntimeHost({ ...params, extensionRuntime }, runtime.displayName);
      try {
        return await runtime.run({ ...params, env: durableReportEnv(params.agentId), host });
      } finally {
        close();
      }
    },
  };
}

export function getDefaultSdkId(): SdkId {
  return "pi";
}
