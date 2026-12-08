import type { QuotaWindow } from "../model-quota.js";
import type {
  AgentConfig,
  AgentContext,
  ContainerDeliveryContext,
  FileAttachment,
  HistoryEvent,
  McpAppView,
  McpAppViewReference,
  RequiredModelConfig,
  RunOrigin,
  SdkId,
  StreamEvent,
  ThinkLevel,
  ValidationResult,
} from "../types.js";

export type SdkCapabilities = {
  queueWhileStreaming: boolean;
  /**
   * Supports injecting input into an active Durable turn through steer.
   * If images are present and unsupported, steer must return "rejected" so the input remains queued.
   */
  steering?: boolean;
  interrupt: boolean;
  toolEvents: boolean;
  fullHistory: boolean;
};

export type SdkRunResult = {
  text: string;
  aborted?: boolean;
};

export type RuntimeToolDisplay<View extends McpAppView> = { name: string; view?: View; hidden?: boolean };

export type RuntimeMcp = {
  url: string;
  token: string;
  /** Resolve the name advertised by tools/list, after removing any CLI server prefix. */
  resolveTool(name: string, callId: string, phase: "call"): RuntimeToolDisplay<McpAppView> | undefined;
  resolveTool(name: string, callId: string, phase: "result"): RuntimeToolDisplay<McpAppViewReference> | undefined;
};

export type RuntimeHost = {
  sessionMeta: {
    read(key: string): Promise<unknown>;
    write(key: string, value: unknown): Promise<void>;
  };
  systemPrompt(): Promise<{ text: string; renderedContext?: string }>;
  normalizeAttachments(list: FileAttachment[]): Promise<FileAttachment[]>;
  /** Open the turn-scoped MCP endpoint on a gateway that supports tool bridging. */
  mcp?(): Promise<RuntimeMcp>;
};

export type RuntimeRunParams = {
  agentId: string;
  agent: AgentConfig;
  userId?: string;
  actorUserId?: string;
  actorKind?: "user" | "service" | "local" | "eval";
  sessionOwnerId?: string | null;
  requesterId?: string;
  origin?: RunOrigin;
  sessionId: string;
  sessionKey?: string;
  message: string;
  /**
   * Inline base64 image blocks from newly consumed user inputs in this Durable turn.
   * `undefined` when there are none. `message` still includes `Image: <filename>\nPath: <path>`
   * so runtimes without inline image support can ignore this field and use the file path.
   */
  images?: RuntimeImage[];
  source?: string;
  sender?: { kind: string };
  background?: boolean;
  requiresDevice?: boolean;
  deviceTurnToken?: string;
  /** Extra model input appended after message and omitted from history. */
  nudge?: string;
  attachments?: FileAttachment[];
  workspaceDir: string;
  /** String values are set in the spawned CLI process env; `undefined` values clear inherited keys. */
  env?: Record<string, string | undefined>;
  thinkLevel?: ThinkLevel;
  model?: RequiredModelConfig;
  context?: AgentContext;
  onEvent: (event: StreamEvent) => void;
  onHistoryEvent: (event: HistoryEvent) => void;
  onSessionHandle?: (handle: unknown) => void;
  abortSignal: AbortSignal;
  host: RuntimeHost;
};

export type RuntimeFeatures = {
  modelRouting: boolean;
  fallbackModel: boolean;
  codemode: boolean;
  toolDeferral: boolean;
  autoTitle: boolean;
};

export type RuntimeStatus = {
  installed: boolean;
  binaryPath?: string;
  version?: string;
  signedIn?: boolean;
  loginCommand?: string;
};

export type RuntimeModel = {
  id: string;
  label?: string;
};

/** One model group's quota windows, as reported by a runtime's `quota()` hook. */
export type RuntimeQuotaGroup = {
  id: string;
  label: string;
  windows: QuotaWindow[];
};

export type RuntimeQuota = { groups: RuntimeQuotaGroup[] };

export type RuntimeImage = {
  type: "image";
  mimeType: string;
  /** Base64 image bytes without a data URL prefix. */
  data: string;
};

export type RuntimeSteerImage = RuntimeImage;

export type AgentRuntime = {
  id: SdkId;
  displayName: string;
  capabilities: SdkCapabilities;
  features?: Partial<RuntimeFeatures>;
  singleUserOnly?: boolean;
  validateAgentConfig?(agent: AgentConfig): ValidationResult;
  status?(): Promise<RuntimeStatus>;
  listModels?(): Promise<RuntimeModel[]>;
  /** Quota per model group; `undefined` when there is nothing to show. */
  quota?(signal?: AbortSignal): Promise<RuntimeQuota | undefined>;
  resolveDisplayModel(agent: AgentConfig): { provider?: string; model?: string };
  run(params: RuntimeRunParams): Promise<SdkRunResult>;
  queueMessage?(handle: unknown, message: string, context?: ContainerDeliveryContext): Promise<void>;
  /**
   * Use the active onSessionHandle value and acknowledge acceptance by the end of run.
   * If images?.length is nonzero and the runtime cannot forward them, return "rejected".
   * Rejection keeps the input queued for the next turn.
   */
  steer?(handle: unknown, message: string, images?: RuntimeSteerImage[]): Promise<"accepted" | "rejected">;
  abort?(handle: unknown): void;
};
