import type {
  AgentConfig,
  ContainerDeliveryContext,
  RuntimeRunParams,
  SdkCapabilities,
  SdkId,
  SdkRunResult,
} from "@yoplai/shared";
import type { ExtensionRuntime } from "../extensions/runtime.js";

export type { HistoryEvent, SdkCapabilities, SdkId, SdkRunResult } from "@yoplai/shared";

export type SdkRunParams = Omit<RuntimeRunParams, "host" | "env"> & {
  extensionRuntime?: ExtensionRuntime;
};

export type SdkAdapter = {
  id: SdkId;
  displayName: string;
  capabilities: SdkCapabilities;
  resolveDisplayModel(agent: AgentConfig): {
    provider?: string;
    model?: string;
  };
  run(params: SdkRunParams): Promise<SdkRunResult>;
  queueMessage?: (
    handle: unknown,
    message: string,
    context?: ContainerDeliveryContext
  ) => Promise<void>;
  abort?: (handle: unknown) => void;
};
