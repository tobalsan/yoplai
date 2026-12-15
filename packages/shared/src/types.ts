import { z } from "zod";
import { QuotaWindowSchema } from "./model-quota.js";
import { RunFailureKindSchema, type RunFailureKind } from "./run-failure.js";
import type { Hono } from "hono";
import type { CredentialScope } from "./oauth/types.js";
import type { WsDeviceApprovalAnswer, WsDeviceApprovalRequest, WsDeviceApprovalResolved } from "./device-link.js";

export const THIS_COMPUTER_GATEWAY = "_local";

// Think levels
export const ThinkLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ThinkLevel = z.infer<typeof ThinkLevelSchema>;

export const SuggestionSchema = z.object({
  title: z.string().min(1),
  prompt: z.string().min(1),
});
export type Suggestion = z.infer<typeof SuggestionSchema>;

export const SuggestionsDocumentSchema = z.array(SuggestionSchema);

// Agent model config
export const ModelSourceSchema = z.enum(["owned", "pi", "codex", "claude-code", "opencode", "environment", "cli"]);
export type ModelSource = z.infer<typeof ModelSourceSchema>;

export const AgentModelConfigSchema = z.object({
  provider: z.string().optional(), // For display; inferred from sdk if omitted
  model: z.string(),
  source: ModelSourceSchema.optional(),
  base_url: z.string().optional(), // API proxy URL (e.g. for Claude SDK)
  auth_token: z.string().optional(), // API auth token (overrides env)
});
export type AgentModelConfig = z.infer<typeof AgentModelConfigSchema>;

export const RequiredModelConfigSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});
export type RequiredModelConfig = z.infer<typeof RequiredModelConfigSchema>;

const ModelRoutingCategoryIdSchema = z.string().regex(/^[a-z][a-z0-9_]*$/);

export const ModelRoutingPickSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  effort: ThinkLevelSchema,
}).strict();
export type ModelRoutingPick = z.infer<typeof ModelRoutingPickSchema>;

export const ModelRoutingRowSchema = z.object({
  id: ModelRoutingCategoryIdSchema,
  definition: z.string().trim().min(1),
  examples: z.array(z.string().trim().min(1)).min(1),
  claude: ModelRoutingPickSchema,
  chatgpt: ModelRoutingPickSchema,
  pool: z.enum(["either", "prefer_claude", "prefer_chatgpt"]),
}).strict();
export type ModelRoutingRow = z.infer<typeof ModelRoutingRowSchema>;

export const ModelRoutingConfigSchema = z.object({
  mode: z.enum(["off", "shadow", "enforce"]).default("off"),
  version: z.string().default("unversioned"),
  classifier: RequiredModelConfigSchema.strict().default({ provider: "openai", model: "gpt-6-luna" }),
  thresholds: z.object({
    score: z.number().positive().max(1).default(0.8),
    pace: z.number().finite().positive().default(1.15),
  }).default({}),
  budgets: z.object({
    predicateMs: z.number().int().positive().default(2000),
    categoryMs: z.number().int().positive().default(4000),
  }).default({}),
  maxRetries: z.number().int().min(0).max(2).default(1),
  floor: z.array(ModelRoutingCategoryIdSchema).default([
    "customer_support_reply", "office_deliverable", "writing_marketing", "single_tool_call",
  ]),
  table: z.array(ModelRoutingRowSchema).default([]),
}).strict().superRefine((value, ctx) => {
  const ids = new Set<string>();
  for (const [index, row] of value.table.entries()) {
    if (ids.has(row.id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate model routing category "${row.id}"`, path: ["table", index, "id"] });
    }
    ids.add(row.id);
  }
});
export type ModelRoutingConfig = z.infer<typeof ModelRoutingConfigSchema>;

// Discord config
export const DiscordConfigSchema = z.object({
  token: z.string().optional(),
  applicationId: z.string().optional(),

  // Legacy fields (backward compat - treated as single-guild/channel mode)
  guildId: z.string().optional(),
  channelId: z.string().optional(),

  // DM settings
  dm: z
    .object({
      enabled: z.boolean().default(true),
      allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
      groupEnabled: z.boolean().default(false),
      groupChannels: z.array(z.union([z.string(), z.number()])).optional(),
    })
    .optional(),

  // Guild/channel routing & policy
  groupPolicy: z.enum(["open", "disabled", "allowlist"]).default("open"),
  guilds: z
    .record(
      z.string(),
      z.object({
        slug: z.string().optional(),
        requireMention: z.boolean().default(true),
        reactionNotifications: z
          .enum(["off", "own", "all", "allowlist"])
          .default("off"),
        reactionAllowlist: z
          .array(z.union([z.string(), z.number()]))
          .optional(),
        users: z.array(z.union([z.string(), z.number()])).optional(),
        systemPrompt: z.string().optional(),
        channels: z
          .record(
            z.string(),
            z.object({
              enabled: z.boolean().default(true),
              requireMention: z.boolean().optional(),
              // Durable agents, unbound channels: a human reply needs no mention in a
              // thread rooted on the agent's own post or where it was already mentioned.
              threadUnlock: z.boolean().optional(),
              users: z.array(z.union([z.string(), z.number()])).optional(),
              systemPrompt: z.string().optional(),
            })
          )
          .optional(),
      })
    )
    .optional(),

  // Behavior
  historyLimit: z.number().int().min(0).default(20),
  clearHistoryAfterReply: z.boolean().optional().default(true),
  replyToMode: z.enum(["off", "all", "first"]).default("off"),
  mentionPatterns: z.array(z.string()).optional(),
  allowBots: z.union([z.boolean(), z.array(z.string())]).optional(),

  // Yoplai-only: broadcast main-session responses to a Discord channel
  broadcastToChannel: z.string().optional(),

  // Yoplai-only: Discord forum channels this agent subscribes to.
  forumChannels: z.array(z.string().min(1)).optional(),

  // Opt-in tool-call visibility (ALG-292): surface the agent's tool calls as
  // live, batched plain-text notes in the channel/thread during a turn. Off
  // when absent/false. Mirrors the Telegram option (ALG-288).
  showToolCalls: z.boolean().optional(),
  streamReplies: z.boolean().optional(),
  acknowledgeMessages: z.boolean().optional(),
  attachmentsEnabled: z.boolean().optional(),
  ackEmoji: z.string().min(1).optional(),
});
export type DiscordConfig = z.infer<typeof DiscordConfigSchema>;

// Heartbeat config
export const HeartbeatConfigSchema = z.object({
  every: z.string().optional(), // Duration string (e.g., "30m", "1h", "0" to disable)
  prompt: z.string().optional(), // Custom prompt (replaces default)
  ackMaxChars: z.number().int().min(0).optional(), // Default: 300
});
export type HeartbeatConfig = z.infer<typeof HeartbeatConfigSchema>;

export const DreamConfigSchema = z.union([
  z.literal(true),
  z
    .object({
      enabled: z.boolean().optional().default(true),
      provider: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      time: z
        .string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "time must be HH:MM")
        .optional()
        .default("00:00"),
    })
    .superRefine((value, ctx) => {
      if (Boolean(value.provider) !== Boolean(value.model)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "provider and model must be set together",
        });
      }
    }),
]);
export type DreamConfig = z.infer<typeof DreamConfigSchema>;

export const ReflectConfigSchema = z.union([
  z.literal(true),
  z
    .object({
      enabled: z.boolean().optional().default(true),
      cadence: z.number().int().positive().optional(),
      provider: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      timeoutMs: z.number().positive().optional(),
    })
    .superRefine((value, ctx) => {
      if (Boolean(value.provider) !== Boolean(value.model)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "provider and model must be set together",
        });
      }
    }),
]);
export type ReflectConfig = z.infer<typeof ReflectConfigSchema>;

export const DreamGatewayConfigSchema = z.object({
  prompt: z.string().min(1).optional(),
  timeoutMs: z.number().positive().optional(),
  coldStartHours: z.number().positive().optional(),
});
export type DreamGatewayConfig = z.infer<typeof DreamGatewayConfigSchema>;

// SDK types
export const SdkIdSchema = z.string().regex(/^[a-z0-9-]+$/).superRefine((id, ctx) => {
  if (id === "openclaw" || id === "claude") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${id} SDK was removed, use pi` });
  }
});
export type SdkId = z.infer<typeof SdkIdSchema>;

export function isPiSdk(id?: SdkId): id is "pi" | undefined {
  return id === undefined || id === "pi";
}

// Agent auth config
export const AgentAuthConfigSchema = z.object({
  mode: z.enum(["oauth", "api_key", "proxy"]).optional(),
  profileId: z.string().optional(), // e.g. "anthropic:default"
});
export type AgentAuthConfig = z.infer<typeof AgentAuthConfigSchema>;

export const ExtensionBaseConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
  })
  .passthrough();
export type ExtensionBaseConfig = z.infer<typeof ExtensionBaseConfigSchema>;

export const SandboxMountSchema = z.object({
  host: z.string(),
  container: z.string(),
  readonly: z.boolean().optional().default(true),
});
export type SandboxMount = z.infer<typeof SandboxMountSchema>;

export const AgentSandboxConfigSchema = z
  .object({
    enabled: z.boolean().optional().default(false),
    durable: z.boolean().optional().default(false),
    image: z.string().optional().default("yoplai-agent:latest"),
    network: z.string().optional(),
    memory: z.string().optional().default("2g"),
    cpus: z.number().optional().default(1),
    timeout: z.number().optional(),
    idleTimeout: z.number().optional().default(300),
    maxRunTime: z.number().optional(),
    workspaceWritable: z.boolean().optional().default(false),
    env: z.record(z.string(), z.string()).optional(),
    mounts: z.array(SandboxMountSchema).optional(),
  })
  .transform((value) => ({
    ...value,
    maxRunTime: value.maxRunTime ?? value.timeout ?? 1800,
  }));
export type AgentSandboxConfig = z.infer<typeof AgentSandboxConfigSchema>;

export const WebhookConfigSchema = z.object({
  prompt: z.string(),
  credentialMode: z.enum(["owner", "team"]).default("team"),
  enabled: z.boolean().default(true),
  ownerUserId: z.string().min(1).optional(),
  langfuseTracing: z.boolean().default(true),
  signingSecret: z.string().optional(),
  verification: z
    .object({
      location: z.enum(["header", "payload"]),
      fieldName: z.string(),
    })
    .optional(),
  maxPayloadSize: z.number().int().positive().default(1048576),
  /** Set when an agent created the webhook; cleared when a person turns it on or off. */
  pendingApproval: z.boolean().optional(),
});
export type WebhookConfig = z.infer<typeof WebhookConfigSchema>;

/** A webhook as the settings API and the webhooks.* tools return it. Never carries a signing secret value. */
export type WebhookSettings = {
  name: string;
  credentialMode: "owner" | "team";
  enabled: boolean;
  pendingApproval: boolean;
  url?: string;
  ownerUserId?: string;
  ownerDisplayName?: string;
  /** Editable fields: only for a requester who may change the webhook. */
  prompt?: string;
  langfuseTracing?: boolean;
  maxPayloadSize?: number;
  verification?: { location: "header" | "payload"; fieldName: string } | null;
  hasSigningSecret?: boolean;
};

export type WebhookAdminActor = { kind: "user" | "tool"; userId?: string; multiUser: boolean; canManageTeam: boolean };

export type WebhookAdminRequest =
  | { action: "list" }
  | { action: "create"; input: unknown }
  | { action: "update"; name: string; patch: unknown }
  | { action: "delete"; name: string }
  | { action: "rotate"; name: string };

export const SystemFileEntrySchema = z.union([
  z.string(),
  z.object({
    path: z.string(),
    required: z.boolean().optional(),
  }),
]);
export type SystemFileEntry = z.infer<typeof SystemFileEntrySchema>;

export const AgentLoopConfigSchema = z.object({
  maxAgentTurns: z.number().int().positive().optional(),
  maxHops: z.number().int().nonnegative().optional(),
});
export type AgentLoopConfig = z.infer<typeof AgentLoopConfigSchema>;

export const ToolDeferralConfigSchema = z.object({
  enabled: z.boolean().optional(),
  alwaysOnTools: z.array(z.string()).optional(),
  alwaysOnExtensions: z.array(z.string()).optional(),
});
export type ToolDeferralConfig = z.infer<typeof ToolDeferralConfigSchema>;

export const CodemodeLimitsSchema = z.object({
  maxToolCalls: z.number().int().positive().optional(),
  maxConcurrentToolCalls: z.number().int().positive().optional(),
});
export type CodemodeLimits = z.infer<typeof CodemodeLimitsSchema>;

// Agent config
const AgentConfigBaseSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  language: z.enum(["en", "fr"]).default("en"),
  avatar: z.string().optional(), // emoji or image URL
  // Legacy roles were ignored. Keep invalid values loadable and public text literal.
  role: z.string().optional().catch(undefined).transform((role) =>
    /^\$(?:env|secret):/.test(role?.trimStart() ?? "") ? undefined : role
  ),
  workspace: z.string(),
  workspaceDir: z.string().optional(),
  system_files: z.array(SystemFileEntrySchema).optional(),
  sdk: SdkIdSchema.optional(), // default "pi"
  model: AgentModelConfigSchema.optional(),
  fallback_model: RequiredModelConfigSchema.optional(),
  openclaw: z.never({ message: "openclaw SDK was removed, use pi" }).optional(),
  auth: AgentAuthConfigSchema.optional(), // OAuth/API key auth config
  legacyChannelExtensions: z.array(z.enum(["discord", "slack", "telegram", "irc", "mattermost"])).optional(),
  reasoning: ThinkLevelSchema.optional(),
  thinkLevel: ThinkLevelSchema.optional(),
  queueMode: z.enum(["steer", "queue", "interrupt"]).optional(),
  agentLoop: AgentLoopConfigSchema.optional(),
  // Transient provider-error retry, shared by host and sandboxed Pi runs.
  retryMaxAttempts: z.number().int().positive().optional(),
  retryBaseDelay: z.number().positive().optional(),
  heartbeat: HeartbeatConfigSchema.optional(), // Periodic heartbeat config
  dream: DreamConfigSchema.optional(),
  reflect: ReflectConfigSchema.optional(),
  webhooks: z.record(z.string(), WebhookConfigSchema).optional(),
  introMessage: z.string().optional(), // Custom intro for /new (default: "New conversation started.")
  // A bare extension key is null in YAML; it means an empty block (on).
  extensions: z
    .preprocess(
      (value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).map(([id, config]) => [id, config === null ? {} : config]))
          : value,
      z.record(z.string(), ExtensionBaseConfigSchema)
    )
    .optional(),
  skills: z.object({ disabled: z.array(z.string()) }).optional(),
  globalSkills: z.boolean().optional(), // Include ~/.agents/skills/ (default: false)
  codemode: z.boolean().optional(),
  codemodeLimits: CodemodeLimitsSchema.optional(),
  toolDeferral: ToolDeferralConfigSchema.optional(),
  modelRouting: z.object({
    enabled: z.boolean(),
    categories: z.array(ModelRoutingCategoryIdSchema).optional(),
  }).strict().optional(),
  onecliToken: z.string().optional(), // Per-agent OneCLI proxy token
  sandbox: AgentSandboxConfigSchema.optional(),
});
function resolveAgentModel<T extends { sdk?: SdkId; model?: AgentModelConfig }>(
  value: T,
  ctx: z.RefinementCtx
): T & { model: AgentModelConfig } {
  if (value.model) return { ...value, model: value.model };
  if (value.sdk && !isPiSdk(value.sdk)) {
    return { ...value, model: { provider: value.sdk, model: "default" } };
  }
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: "model is required", path: ["model"] });
  return z.NEVER;
}

export const AgentConfigSchema = AgentConfigBaseSchema.transform(
  (value, ctx): Omit<typeof value, "model" | "language"> & {
    model: AgentModelConfig;
    language?: "en" | "fr";
  } => resolveAgentModel(value, ctx)
);
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

type AgentQueueConfig = Pick<AgentConfig, "queueMode">;
type QueueMode = NonNullable<AgentConfig["queueMode"]>;

export function resolveQueueMode(agent: AgentQueueConfig, options: { durable: false }): Exclude<QueueMode, "steer">;
export function resolveQueueMode(agent: AgentQueueConfig, options: { durable: boolean }): QueueMode;
export function resolveQueueMode({ queueMode }: AgentQueueConfig, { durable }: { durable: boolean }): QueueMode {
  if (durable) return queueMode ?? "steer";
  return queueMode === "interrupt" ? "interrupt" : "queue";
}

const LegacyAgentChannelsSchema = z.object({
  discord: DiscordConfigSchema.optional(),
  slack: z.lazy(() => SlackAgentConfigSchema).optional(),
  telegram: z.lazy(() => TelegramAgentConfigSchema).optional(),
  irc: z.lazy(() => IrcAgentConfigSchema).optional(),
  mattermost: z.lazy(() => MattermostAgentConfigSchema).optional(),
});

const AgentYamlConfigBaseSchema = AgentConfigBaseSchema.omit({
  workspace: true,
  workspaceDir: true,
  legacyChannelExtensions: true,
}).extend(LegacyAgentChannelsSchema.shape);
export const AgentYamlConfigSchema = AgentYamlConfigBaseSchema.transform(resolveAgentModel);
export type AgentYamlConfig = z.infer<typeof AgentYamlConfigSchema>;

// Schedule types
const CronScheduleSchema = z.object({
  cron: z.string().min(1),
  tz: z.string().min(1),
  runAt: z.never().optional(),
  startAt: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), {
      message: "startAt must be a valid ISO 8601 date",
    })
    .optional(),
});
const OnceScheduleSchema = z.object({
  runAt: z.string().datetime({ offset: true }),
  cron: z.never().optional(),
  tz: z.never().optional(),
  startAt: z.never().optional(),
});
export const ScheduleSchema = z.union([CronScheduleSchema, OnceScheduleSchema]);
export type Schedule = z.infer<typeof ScheduleSchema>;

// A job's behavior is determined by which payload fields are present (no
// `kind` discriminator, matching Hermes): `message` alone is a plain agent
// job; `script` + `noAgent: true` is script-only (exit code decides success,
// no LLM call); `script` + `message` is a wakeAgent gate (the script runs
// first and its final stdout line decides whether the agent runs).
export const SchedulePayloadSchema = z
  .object({
    message: z.string().optional(),
    sessionId: z.string().optional(),
    script: z.string().optional(),
    noAgent: z.boolean().optional(),
    quietOutput: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    const message = value.message?.trim() ? value.message : undefined;
    const script = value.script?.trim() ? value.script : undefined;
    const reject = (msg: string, path: string) => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: msg, path: [path] });
    };

    if (value.message !== undefined && message === undefined) {
      reject("payload.message must not be empty", "message");
    } else if (value.script !== undefined && script === undefined) {
      reject("payload.script must not be empty", "script");
    } else if (value.noAgent && script === undefined) {
      reject("payload.noAgent requires payload.script", "noAgent");
    } else if (value.noAgent && value.message !== undefined) {
      reject("payload.noAgent rejects payload.message", "noAgent");
    } else if (
      script !== undefined &&
      !value.noAgent &&
      message === undefined
    ) {
      reject(
        "payload.script requires payload.message unless noAgent is true",
        "script"
      );
    } else if (script === undefined && message === undefined) {
      reject(
        "payload.message is required when payload.script is absent",
        "message"
      );
    } else if (value.quietOutput && script === undefined) {
      reject("payload.quietOutput requires payload.script", "quietOutput");
    } else if (
      script !== undefined &&
      (script.startsWith("/") || script.split("/").includes(".."))
    ) {
      reject(
        "payload.script must be a relative path contained in the agent root",
        "script"
      );
    }
  });
export type SchedulePayload = z.infer<typeof SchedulePayloadSchema>;

// One runtime delivery destination for a completed job result. `target` names
// the extension whose delivery sink pushes the text (e.g. "slack"); exactly one
// of `channel` | `user` addresses the destination within that extension.
export const DeliverTargetSchema = z
  .object({
    target: z.string(),
    channel: z.string().optional(),
    user: z.string().optional(),
  })
  .superRefine((value, ctx) => {
    const reject = (msg: string, path: string) => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: msg, path: [path] });
    };

    if (!value.target.trim()) {
      reject("deliver.target must not be empty", "target");
    } else if (value.channel !== undefined && !value.channel.trim()) {
      reject("deliver.channel must not be empty when supplied", "channel");
    } else if (value.user !== undefined && !value.user.trim()) {
      reject("deliver.user must not be empty when supplied", "user");
    } else if ((value.channel !== undefined) === (value.user !== undefined)) {
      reject("deliver requires exactly one of channel or user", "target");
    }
  });
export type DeliverTarget = z.infer<typeof DeliverTargetSchema>;

export const ScheduleJobFileSchema = z.object({
  id: z.string(),
  name: z.string(),
  ownerUserId: z.string().min(1).optional(),
  createdByUserId: z.string().min(1).optional(),
  credentialMode: z.enum(["owner", "team"]).optional(),
  credentialRefusals: z.number().int().nonnegative().optional(),
  pausedReason: z.object({
    kind: z.literal("credentials"),
    integration: z.string(),
    connectPath: z.string().optional(),
    at: z.string().datetime(),
  }).optional(),
  enabled: z.boolean().optional().default(true),
  schedule: ScheduleSchema,
  model: RequiredModelConfigSchema.optional(),
  reasoning: ThinkLevelSchema.optional(),
  payload: SchedulePayloadSchema,
  /** The job uses the device tools on the device of the user. */
  requiresDevice: z.boolean().optional(),
  deliver: z.array(DeliverTargetSchema).optional(),
  createdAt: z.string().optional(),
  timeoutMs: z.number().positive().optional(),
});
export type ScheduleJobFile = z.infer<typeof ScheduleJobFileSchema>;

// Schedule job
export const ScheduleJobSchema = ScheduleJobFileSchema.extend({
  agentId: z.string(),
});
export type ScheduleJob = z.infer<typeof ScheduleJobSchema>;

export type ScheduleAlert = {
  agentId: string;
  jobId: string;
  jobName: string;
  mode: "owner" | "team";
  pausedReason: NonNullable<ScheduleJob["pausedReason"]>;
};

export type ScheduleRun = {
  id: string;
  jobId: string;
  agentId: string;
  sessionId?: string;
  firedAt: string;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "ok" | "error" | "interrupted";
  runKind: "woke_agent" | "silent_tick" | "script_only";
  exitCode?: number;
  gateOutput?: string;
  error?: string;
  /** Machine-readable reason of an error. `device_offline` means the device was not connected. */
  errorCode?: string;
  outputPath?: string;
  prompt: string;
  /** null selects shared storage; private runs retain their original owner. */
  storageOwnerId: string | null;
  /** Whether this run reused an explicitly selected session. */
  pinnedSession?: boolean;
};

export type ScheduleRunTrace = {
  run: ScheduleRun;
  messages: FullHistoryMessage[];
};

// UI bind mode
export const UiBindModeSchema = z.enum(["loopback", "lan", "tailnet"]);
export type UiBindMode = z.infer<typeof UiBindModeSchema>;

// UI tailscale config
export const UiTailscaleConfigSchema = z.object({
  mode: z.enum(["off", "serve"]).optional(),
  resetOnExit: z.boolean().optional(),
});
export type UiTailscaleConfig = z.infer<typeof UiTailscaleConfigSchema>;

// UI config
export const UiConfigSchema = z.object({
  enabled: z.boolean().optional(),
  port: z.number().optional(),
  bind: UiBindModeSchema.optional(),
  tailscale: UiTailscaleConfigSchema.optional(),
});
export type UiConfig = z.infer<typeof UiConfigSchema>;

// Gateway server bind mode (reuses UiBindMode)
export type GatewayBindMode = UiBindMode;

// Gateway server config
export const GatewayServerConfigSchema = z.object({
  host: z.string().optional(), // Explicit host (overrides bind)
  port: z.number().optional(),
  bind: UiBindModeSchema.optional(), // loopback | lan | tailnet
});
export type GatewayServerConfig = z.infer<typeof GatewayServerConfigSchema>;

// OAuth (per-agent connect framework). BYO = operator supplies their own
// OAuth client id/secret per provider. `$env:` refs are resolved by the host.
export const OAuthProviderClientConfigSchema = z.object({
  clientId: z.string(),
  clientSecret: z.string(),
  /** Account subdomain for providers with per-tenant URLs (e.g. Zendesk "acme"). */
  subdomain: z.string().optional(),
});
export type OAuthProviderClientConfig = z.infer<
  typeof OAuthProviderClientConfigSchema
>;

export const OAuthConfigSchema = z.object({
  /**
   * Public base URL of the gateway used to build the redirect URI, e.g.
   * "http://localhost:4000". The callback route is
   * `<redirectBaseUrl>/api/oauth/<provider>/callback`.
   */
  redirectBaseUrl: z.string().optional(),
  /** BYO client credentials keyed by provider id (e.g. "google"). */
  providers: z
    .record(z.string(), OAuthProviderClientConfigSchema)
    .optional()
    .default({}),
  /**
   * Secret used to encrypt stored OAuth tokens (access + refresh) at rest, so a
   * leaked token file / DB row cannot be replayed against the provider. A
   * `$env:` ref (resolved by the host) or a literal; supply 32+ bytes of
   * entropy (e.g. `openssl rand -base64 32`). When unset, tokens are stored in
   * plaintext and the gateway logs a warning at startup.
   */
  encryptionKey: z.string().optional(),
});
export type OAuthConfig = z.infer<typeof OAuthConfigSchema>;

// Sessions config
export const SessionsConfigSchema = z.object({
  idleMinutes: z.number().int().min(1).default(360),
});
export type SessionsConfig = z.infer<typeof SessionsConfigSchema>;

// Taskboard config
export const TaskboardConfigSchema = z.object({
  todosPath: z.string().optional(),
  projectsPath: z.string().optional(),
});
export type TaskboardConfig = z.infer<typeof TaskboardConfigSchema>;

// Projects config
export const ProjectsConfigSchema = z.object({
  root: z.string().optional(),
  worktrees: z.string().optional(),
});
export type ProjectsConfig = z.infer<typeof ProjectsConfigSchema>;

export const SecretRefSchema = z.string();
export type SecretRef = z.infer<typeof SecretRefSchema>;

export const MultiUserGoogleOAuthConfigSchema = z.object({
  clientId: SecretRefSchema.min(1),
  clientSecret: SecretRefSchema.min(1),
});
export type MultiUserGoogleOAuthConfig = z.infer<
  typeof MultiUserGoogleOAuthConfigSchema
>;

export const MultiUserOAuthConfigSchema = z.object({
  google: MultiUserGoogleOAuthConfigSchema,
});
export type MultiUserOAuthConfig = z.infer<typeof MultiUserOAuthConfigSchema>;

const MultiUserConfigBaseSchema = z.object({
  allowedDomains: z.array(z.string().min(1)).optional(),
  /** Approve new users on sign-up. Default true; false = pending admin approval. */
  autoApprove: z.boolean().optional(),
});

export const MultiUserEmailAndPasswordConfigSchema = z.object({
  enabled: z.boolean(),
});

export const MultiUserConfigSchema = z
  .discriminatedUnion("enabled", [
    MultiUserConfigBaseSchema.extend({
      enabled: z.literal(false),
      oauth: MultiUserOAuthConfigSchema.optional(),
      emailAndPassword: MultiUserEmailAndPasswordConfigSchema.optional(),
      sessionSecret: SecretRefSchema.optional(),
    }),
    MultiUserConfigBaseSchema.extend({
      enabled: z.literal(true),
      oauth: MultiUserOAuthConfigSchema.optional(),
      emailAndPassword: MultiUserEmailAndPasswordConfigSchema.optional(),
      sessionSecret: SecretRefSchema.min(1),
    }),
  ])
  .superRefine((config, ctx) => {
    if (
      config.enabled &&
      !config.oauth?.google &&
      !config.emailAndPassword?.enabled
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "multiUser requires at least one auth method: oauth.google or emailAndPassword.enabled",
      });
    }
  });
export type MultiUserConfig = z.infer<typeof MultiUserConfigSchema>;

export const OnecliCaConfigSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("file"), path: z.string().min(1) }),
  z.object({ source: z.literal("system") }),
]);
export type OnecliCaConfig = z.infer<typeof OnecliCaConfigSchema>;

export const OnecliSandboxConfigSchema = z.object({
  network: z.string().min(1).optional(),
  url: z.string().url().optional(),
});
export type OnecliSandboxConfig = z.infer<typeof OnecliSandboxConfigSchema>;

export const OnecliConfigSchema = z.object({
  enabled: z.boolean().optional().default(false),
  mode: z.literal("proxy").default("proxy"),
  dashboardUrl: z.string().url().optional(),
  gatewayUrl: z.string().url(),
  ca: OnecliCaConfigSchema.optional(),
  sandbox: OnecliSandboxConfigSchema.optional(),
});
export type OnecliConfig = z.infer<typeof OnecliConfigSchema>;

export const DiscordExtensionChannelConfigSchema = z.object({
  agent: z.string(),
  requireMention: z.boolean().optional(),
  threadUnlock: z.boolean().optional(),
});
export type DiscordExtensionChannelConfig = z.infer<
  typeof DiscordExtensionChannelConfigSchema
>;

export const DiscordExtensionDmConfigSchema = z.object({
  enabled: z.boolean().optional(),
  agent: z.string(),
});
export type DiscordExtensionDmConfig = z.infer<
  typeof DiscordExtensionDmConfigSchema
>;

export const DiscordExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  token: SecretRefSchema,
  channels: z
    .record(z.string(), DiscordExtensionChannelConfigSchema)
    .optional(),
  dm: DiscordExtensionDmConfigSchema.optional(),
  historyLimit: z.number().int().min(0).optional(),
  replyToMode: z.enum(["off", "all", "first"]).optional(),
  applicationId: z.string().optional(),
  guilds: DiscordConfigSchema.shape.guilds.optional(),
  groupPolicy: DiscordConfigSchema.shape.groupPolicy.optional(),
  mentionPatterns: z.array(z.string()).optional(),
  allowBots: z.union([z.boolean(), z.array(z.string())]).optional(),
  broadcastToChannel: z.string().optional(),
  clearHistoryAfterReply: z.boolean().optional(),

  // Opt-in tool-call visibility (ALG-292): surface the agent's tool calls as
  // live, batched plain-text notes in the channel/thread during a turn. Off
  // when absent/false. Mirrors the Telegram option (ALG-288).
  showToolCalls: z.boolean().optional(),
  streamReplies: z.boolean().optional(),
  acknowledgeMessages: z.boolean().optional(),
  attachmentsEnabled: z.boolean().optional(),
  ackEmoji: z.string().min(1).optional(),
});
export type DiscordExtensionConfig = z.infer<
  typeof DiscordExtensionConfigSchema
>;
export type DiscordComponentConfig = DiscordExtensionConfig;

export const IrcChannelConfigSchema = z.object({
  agent: z.string().min(1),
  mode: z
    .enum(["mention-only", "reply-all"])
    .optional()
    .default("mention-only"),
});
export type IrcChannelConfig = z.infer<typeof IrcChannelConfigSchema>;

export const IrcExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).optional().default(6697),
  tls: z.boolean().optional().default(true),
  nick: z.string().min(1),
  username: z.string().min(1).optional(),
  password: SecretRefSchema.optional(),
  nickservPassword: SecretRefSchema.optional(),
  channels: z.record(z.string().min(1), IrcChannelConfigSchema).default({}),
  dm: z
    .object({
      enabled: z.boolean().optional(),
      agent: z.string().min(1).optional(),
      allowFrom: z.array(z.string()).optional(),
      debounceMs: z.number().int().min(0).optional(),
    })
    .optional(),
  debounceMs: z.number().int().min(0).optional(),
  historyLimit: z.number().int().min(0).optional().default(20),
  maxA2ATurns: z.number().int().min(0).optional().default(4),
  humanNicks: z.array(z.string()).optional().default([]),
});
export type IrcExtensionConfig = z.infer<typeof IrcExtensionConfigSchema>;

export const IrcAgentConfigSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).optional().default(6697),
  tls: z.boolean().optional().default(true),
  nick: z.string().min(1),
  username: z.string().min(1).optional(),
  password: SecretRefSchema.optional(),
  nickservPassword: SecretRefSchema.optional(),
  channels: z
    .record(
      z.string().min(1),
      IrcChannelConfigSchema.omit({ agent: true }).strict()
    )
    .default({}),
  dm: z
    .object({
      enabled: z.boolean().optional(),
      allowFrom: z.array(z.string()).optional(),
      debounceMs: z.number().int().min(0).optional(),
    })
    .strict()
    .optional(),
  debounceMs: z.number().int().min(0).optional(),
  historyLimit: z.number().int().min(0).optional().default(20),
  maxA2ATurns: z.number().int().min(0).optional().default(4),
  humanNicks: z.array(z.string()).optional().default([]),
});
export type IrcAgentConfig = z.infer<typeof IrcAgentConfigSchema>;

export const ThreaditExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  baseUrl: z.string().min(1).optional(),
  pollIntervalMs: z.number().int().min(1000).optional(),
  turnTimeoutMinutes: z.number().min(1).optional(),
  /** "detailed" (default) adds checkpoints and tool targets; "safe" posts fixed tool labels only. */
  activity: z.enum(["safe", "detailed"]).optional(),
});
export type ThreaditExtensionConfig = z.infer<
  typeof ThreaditExtensionConfigSchema
>;

export const ThreaditAgentConfigSchema = ThreaditExtensionConfigSchema.extend({
  /** Optional: an agent can enable Threadit before it has an account. */
  token: SecretRefSchema.pipe(z.string().min(1)).optional(),
});
export type ThreaditAgentConfig = z.infer<typeof ThreaditAgentConfigSchema>;

export const SlackExtensionChannelConfigSchema = z.object({
  agent: z.string(),
  requireMention: z.boolean().optional(),
  threadUnlock: z.boolean().optional(),
  threadPolicy: z.enum(["always", "never", "follow"]).optional(),
  users: z.array(z.union([z.string(), z.number()])).optional(),
  reactionNotifications: z
    .enum(["off", "own", "all", "allowlist"])
    .optional()
    .default("off"),
  reactionAllowlist: z.array(z.union([z.string(), z.number()])).optional(),
});
export type SlackExtensionChannelConfig = z.input<
  typeof SlackExtensionChannelConfigSchema
>;
export type SlackComponentChannelConfig = SlackExtensionChannelConfig;

export const SlackExtensionDmConfigSchema = z.object({
  enabled: z.boolean().optional(),
  agent: z.string().optional(),
  allowFrom: z.array(z.string()).optional(),
  threadPolicy: z.enum(["always", "never", "follow"]).optional(),
  // Lets users outside allowFrom reply in the thread of a proactive DM the
  // agent sent (and react to it), up to maxReplies replies per message.
  proactiveReplies: z
    .object({
      enabled: z.boolean().optional(),
      maxReplies: z.number().int().min(1).optional(),
    })
    .optional(),
  reactionNotifications: z.enum(["off", "own", "all", "allowlist"]).optional(),
  reactionAllowlist: z.array(z.union([z.string(), z.number()])).optional(),
});
export type SlackExtensionDmConfig = z.infer<
  typeof SlackExtensionDmConfigSchema
>;
export type SlackComponentDmConfig = SlackExtensionDmConfig;

export const SlackExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  token: SecretRefSchema,
  appToken: SecretRefSchema,
  channels: z.record(z.string(), SlackExtensionChannelConfigSchema).optional(),
  dm: SlackExtensionDmConfigSchema.optional(),
  historyLimit: z.number().int().min(0).optional(),
  clearHistoryAfterReply: z.boolean().optional(),
  mentionPatterns: z.array(z.string()).optional(),
  threadUnlock: z.boolean().optional(),
  broadcastToChannel: z.string().optional(),
  applicationId: z.string().optional(),
  showThinking: z.boolean().optional(),
  deleteThinkingOnComplete: z.boolean().optional(),
});
export type SlackExtensionConfig = z.input<typeof SlackExtensionConfigSchema>;
export type SlackComponentConfig = SlackExtensionConfig;

export const SlackAgentConfigSchema = z.object({
  token: SecretRefSchema,
  appToken: SecretRefSchema,
  channels: z
    .record(z.string(), SlackExtensionChannelConfigSchema.omit({ agent: true }))
    .optional(),
  dm: SlackExtensionDmConfigSchema.optional(),
  historyLimit: z.number().int().min(0).optional(),
  clearHistoryAfterReply: z.boolean().optional(),
  mentionPatterns: z.array(z.string()).optional(),
  threadUnlock: z.boolean().optional(),
  broadcastToChannel: z.string().optional(),
  applicationId: z.string().optional(),
  showThinking: z.boolean().optional(),
  deleteThinkingOnComplete: z.boolean().optional(),
});
export type SlackAgentConfig = z.input<typeof SlackAgentConfigSchema>;

// Telegram allowlist entries mirror the discord/slack convention: each entry is
// a user/chat id (numeric or string) or a username, matched case-insensitively.
const TelegramAllowlistSchema = z.array(z.union([z.string(), z.number()]));

// Telegram extension config. `allowedUsers`/`allowedChats` gate who may talk to
// the bot, mirroring the discord/slack allow-list shape (an array of ids or
// usernames). An empty/omitted list means "no one is allowed" so enforcement
// fails closed, matching discord's allowlist policy.
export const TelegramExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  token: SecretRefSchema,
  allowedUsers: TelegramAllowlistSchema.optional(),
  allowedChats: TelegramAllowlistSchema.optional(),
  // Opt-in tool-call visibility: when true, concise one-line notes about the
  // agent's tool calls/actions are surfaced in the chat as the turn progresses
  // (for auditability). OFF by default so chats stay clean — only the agent's
  // reply is shown. Operators flip this per deployment without code changes.
  showToolCalls: z.boolean().optional(),
});
export type TelegramExtensionConfig = z.infer<
  typeof TelegramExtensionConfigSchema
>;
export type TelegramComponentConfig = TelegramExtensionConfig;

export const TelegramAgentConfigSchema = z.object({
  token: SecretRefSchema,
  allowedUsers: TelegramAllowlistSchema.optional(),
  allowedChats: TelegramAllowlistSchema.optional(),
  // Per-agent opt-in tool-call visibility; see TelegramExtensionConfigSchema.
  // OFF by default.
  showToolCalls: z.boolean().optional(),
});
export type TelegramAgentConfig = z.infer<typeof TelegramAgentConfigSchema>;

// Mattermost. Channels are an allowlist keyed by channel ID: posts in any other
// channel are ignored. Allowlist entries elsewhere are user IDs or usernames.
// Either a literal http(s) URL or an `$env:NAME` ref (resolved by the host
// after validation, like `token`).
const MattermostUrlSchema = z.union([
  z.string().regex(/^\$env:[A-Za-z_][A-Za-z0-9_]*$/),
  z
    .string()
    .url()
    .refine((value) => /^https?:\/\//i.test(value), {
      message: "Mattermost url must start with http:// or https://",
    }),
]);

export const MattermostExtensionChannelConfigSchema = z.object({
  agent: z.string().min(1),
  requireMention: z.boolean().optional(),
  // Human replies need no mention in threads the bot has answered in or whose
  // root it authored (job deliveries, send_message, notify). Off by default.
  threadUnlock: z.boolean().optional(),
  users: z.array(z.string()).optional(),
});
export type MattermostExtensionChannelConfig = z.infer<
  typeof MattermostExtensionChannelConfigSchema
>;

export const MattermostExtensionDmConfigSchema = z.object({
  enabled: z.boolean().optional(),
  agent: z.string().min(1).optional(),
  allowFrom: z.array(z.string()).optional(),
});
export type MattermostExtensionDmConfig = z.infer<
  typeof MattermostExtensionDmConfigSchema
>;

const MattermostBehaviorConfigShape = {
  // React to each accepted post with 👀, then ✅ or ❌ when the turn ends.
  acknowledgeMessages: z.boolean().optional(),
  // Download files attached to inbound posts and hand them to the agent.
  attachmentsEnabled: z.boolean().optional(),
  // Answer other bots (all, or only these user IDs). Bots must still mention.
  allowBots: z.union([z.boolean(), z.array(z.string())]).optional(),
};

export const MattermostExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  url: MattermostUrlSchema,
  token: SecretRefSchema,
  channels: z
    .record(z.string(), MattermostExtensionChannelConfigSchema)
    .optional(),
  dm: MattermostExtensionDmConfigSchema.optional(),
  ...MattermostBehaviorConfigShape,
});
export type MattermostExtensionConfig = z.infer<
  typeof MattermostExtensionConfigSchema
>;
export type MattermostComponentConfig = MattermostExtensionConfig;

export const MattermostAgentConfigSchema = z.object({
  url: MattermostUrlSchema,
  token: SecretRefSchema,
  channels: z
    .record(
      z.string(),
      MattermostExtensionChannelConfigSchema.omit({ agent: true })
    )
    .optional(),
  dm: MattermostExtensionDmConfigSchema.omit({ agent: true }).optional(),
  ...MattermostBehaviorConfigShape,
});
export type MattermostAgentConfig = z.infer<typeof MattermostAgentConfigSchema>;

export const NotificationChannelConfigSchema = z.object({
  discord: z.string().min(1).optional(),
  slack: z.string().min(1).optional(),
  mattermost: z.string().min(1).optional(),
});
export type NotificationChannelConfig = z.infer<
  typeof NotificationChannelConfigSchema
>;

export const NotificationsConfigSchema = z.object({
  channels: z.record(z.string(), NotificationChannelConfigSchema).optional(),
  adminChannel: z.string().min(1).optional(),
});
export type NotificationsConfig = z.infer<typeof NotificationsConfigSchema>;

export const SchedulerExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  jobTimeoutMs: z.number().positive().optional(),
});
export type SchedulerExtensionConfig = z.infer<
  typeof SchedulerExtensionConfigSchema
>;

export const HeartbeatExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
});
export type HeartbeatExtensionConfig = z.infer<
  typeof HeartbeatExtensionConfigSchema
>;

export const OrchestratorSourceSchema = z.enum(["manual", "orchestrator"]);
export type OrchestratorSource = z.infer<typeof OrchestratorSourceSchema>;

export const ProjectsOrchestratorStatusConfigSchema = z.object({
  profile: z.string(),
  max_concurrent: z.number().int().nonnegative().default(1),
});

export const ProjectsOrchestratorShapingStatusConfigSchema =
  ProjectsOrchestratorStatusConfigSchema.extend({
    stall_threshold_ms: z.number().int().nonnegative().optional(),
  });
export type ProjectsOrchestratorStatusConfig = z.infer<
  typeof ProjectsOrchestratorStatusConfigSchema
>;
export type ProjectsOrchestratorShapingStatusConfig = z.infer<
  typeof ProjectsOrchestratorShapingStatusConfigSchema
>;

const ProjectsOrchestratorMergerStatusConfigSchema =
  ProjectsOrchestratorStatusConfigSchema.extend({
    max_concurrent: z.number().int().nonnegative().default(2),
  });

export const ProjectsOrchestratorConfigSchema = z.object({
  enabled: z.boolean().optional().default(false),
  poll_interval_ms: z.number().int().positive().optional().default(30_000),
  failure_cooldown_ms: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .default(60_000),
  stall_threshold_ms: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .default(30 * 60_000),
  hitl_channel: z.string().min(1).optional(),
  statuses: z
    .object({
      todo: ProjectsOrchestratorStatusConfigSchema.optional(),
      review: ProjectsOrchestratorStatusConfigSchema.optional(),
      ready_to_merge: ProjectsOrchestratorMergerStatusConfigSchema.optional(),
    })
    .passthrough()
    .optional()
    .default({}),
  shaping_statuses: z
    .record(z.string(), ProjectsOrchestratorShapingStatusConfigSchema)
    .optional()
    .default({}),
  notify_channel: z.string().optional(),
});
export type ProjectsOrchestratorConfig = z.infer<
  typeof ProjectsOrchestratorConfigSchema
>;

export const ProjectsExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  root: z.string().optional(),
  worktreeDir: z.string().optional(),
  orchestrator: ProjectsOrchestratorConfigSchema.optional(),
});
export type ProjectsExtensionConfig = z.infer<
  typeof ProjectsExtensionConfigSchema
>;

export const SubagentRuntimeCliSchema = z.enum(["codex", "claude", "pi", "opencode", "antigravity", "grok"]);
export type SubagentRuntimeCli = z.infer<typeof SubagentRuntimeCliSchema>;

const CliSubagentProfileSchema = z.object({
  runtime: z.literal("cli").optional(),
  name: z.string(),
  description: z.string().optional(),
  cli: SubagentRuntimeCliSchema,
  provider: z.string().optional(),
  model: z.string().optional(),
  reasoning: z.string().optional(),
  reasoningEffort: z.string().optional(),
  thinking: z.string().optional(),
  labelPrefix: z.string().optional(),
  type: z.string().optional(),
  runMode: z.string().optional(),
});
const PiSubagentProfileSchema = z.object({
  runtime: z.literal("pi-sdk"),
  name: z.string().trim().min(1),
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  description: z.string().optional(),
  reasoningEffort: z.string().optional(),
  thinking: z.string().optional(),
  cli: z.never().optional(),
});
export const SubagentRuntimeProfileSchema = z.union([PiSubagentProfileSchema, CliSubagentProfileSchema]);
export type CliSubagentProfile = z.infer<typeof CliSubagentProfileSchema>;
export type SubagentRuntimeProfile = z.infer<
  typeof SubagentRuntimeProfileSchema
>;

export const SubagentsExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  builtinModels: z.boolean().optional(),
  maxActiveRuns: z.number().int().positive().optional(),
  profiles: z.array(SubagentRuntimeProfileSchema).optional().default([]),
});
export type SubagentsExtensionConfig = z.infer<
  typeof SubagentsExtensionConfigSchema
>;

export const OrchestratorExtensionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  projects: z.array(z.string()).optional().default([]),
  projectsRoot: z.string().optional(),
  concurrency: z
    .object({
      global: z.number().int().positive().optional(),
    })
    .optional()
    .default({}),
  validation: z
    .object({
      strict: z.boolean().optional().default(true),
    })
    .optional()
    .default({ strict: true }),
  notifyChannel: z.string().optional(),
  linear: z
    .object({
      exposeGraphqlTool: z.boolean().optional(),
    })
    .optional(),
  plane: z
    .object({
      exposeApiTool: z.boolean().optional(),
    })
    .optional(),
  webhook: z
    .object({
      enabled: z.boolean().optional(),
      path: z.string().optional(),
      secret: z.string().optional(),
    })
    .optional(),
});
export type OrchestratorExtensionConfig = z.infer<
  typeof OrchestratorExtensionConfigSchema
>;

export const LangfuseExtensionConfigSchema = ExtensionBaseConfigSchema.extend({
  baseUrl: z.string().optional(),
  publicKey: z.string().optional(),
  secretKey: z.string().optional(),
  flushAt: z.number().optional(),
  flushInterval: z.number().optional(),
  debug: z.boolean().optional(),
  env: z.string().optional(),
  environment: z.string().optional(),
});
export type LangfuseExtensionConfig = z.infer<
  typeof LangfuseExtensionConfigSchema
>;

export const ExtensionsConfigSchema = z
  .object({
    discord: DiscordExtensionConfigSchema.optional(),
    irc: IrcExtensionConfigSchema.optional(),
    threadit: ThreaditExtensionConfigSchema.optional(),
    slack: SlackExtensionConfigSchema.optional(),
    telegram: TelegramExtensionConfigSchema.optional(),
    mattermost: MattermostExtensionConfigSchema.optional(),
    scheduler: z
      .object({
        enabled: z.boolean().optional(),
        jobTimeoutMs: z.number().optional(),
      })
      .optional(),
    heartbeat: HeartbeatExtensionConfigSchema.optional(),
    projects: ProjectsExtensionConfigSchema.optional(),
    orchestrator: OrchestratorExtensionConfigSchema.optional(),
    subagents: SubagentsExtensionConfigSchema.optional(),
    langfuse: LangfuseExtensionConfigSchema.optional(),
    multiUser: MultiUserConfigSchema.optional(),
    board: z
      .object({
        enabled: z.boolean().optional(),
        contentRoot: z.string().optional(),
        home: z.boolean().optional(),
      })
      .optional(),
  })
  .passthrough()
  .optional();
export type ExtensionsConfig = z.infer<typeof ExtensionsConfigSchema>;

export const SubagentConfigSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  cli: z.enum(["codex", "claude", "pi"]),
  model: z.string(),
  reasoning: z.string(),
  type: z.enum(["worker", "reviewer", "merger"]),
  runMode: z.enum(["clone", "main", "worktree", "none"]),
});
export type SubagentConfig = z.infer<typeof SubagentConfigSchema>;

export const MountAllowlistSchema = z.object({
  allowedRoots: z.array(z.string()),
  blockedPatterns: z
    .array(z.string())
    .optional()
    .default([".ssh", ".gnupg", ".aws", ".env"]),
});
export type MountAllowlist = z.infer<typeof MountAllowlistSchema>;

export const SandboxNetworkSchema = z.object({
  name: z.string().optional().default("yoplai-agents"),
  internal: z.boolean().optional().default(true),
});
export type SandboxNetwork = z.infer<typeof SandboxNetworkSchema>;

export const GlobalSandboxConfigSchema = z.object({
  sharedDir: z.string().optional(),
  network: SandboxNetworkSchema.optional(),
  mountAllowlist: MountAllowlistSchema.optional(),
  // How sandboxed runs reach the gateway's /internal routes (tool bridge,
  // OAuth renewal). "http" dials host.docker.internal; "socket" bind-mounts a
  // Unix socket serving only /internal, for daemons whose containers cannot
  // reach the host (rootless Docker blocks the host loopback).
  gatewayTransport: z.enum(["http", "socket"]).optional(),
});
export type GlobalSandboxConfig = z.infer<typeof GlobalSandboxConfigSchema>;

export const AgentDiscoveryConfigSchema = z.union([
  z.string(),
  z.array(z.string()),
]);

// Settings shared by the discovery (root) and resolved gateway schemas.
const GatewayCommonFields = {
  agentManagement: z.union([z.boolean(), z.enum(["admin", "anyone", "superadmin"])]).optional(),
  /** Who may use single-user-only (CLI) runtimes on a multi-user gateway. An explicit level, never `true`. */
  cliRuntimes: z.object({ multiUser: z.union([z.literal(false), z.enum(["superadmin", "admin", "anyone"])]).optional() }).strict().optional(),
  /** Subscription quota polling and the nav-rail usage rings. On unless set to false. */
  modelQuota: z.object({
    enabled: z.boolean().default(true),
    /** Rings and bars show the share used (default) or the share left. */
    display: z.enum(["used", "left"]).optional(),
  }).optional(),
  localUser: z.object({ name: z.string().optional(), email: z.string().optional() }).optional(),
  modelRouting: ModelRoutingConfigSchema.optional().default({}),
  apps: z.object({
    origin: z.string().optional(),
    port: z.number().int().min(0).max(65535).optional(),
  }).optional(),
  defaultProjectManager: z.string().optional(),
  sandbox: GlobalSandboxConfigSchema.optional(),
  onecli: OnecliConfigSchema.optional(),
  maintenance: RequiredModelConfigSchema.optional(),
  imageDescription: z
    .object({
      provider: z.string(),
      model: z.string(),
      enabled: z.boolean().default(true),
    })
    .optional(),
  imageGeneration: z
    .object({
      provider: z.string().min(1),
      model: z.string().min(1).optional(),
      enabled: z.boolean().default(true),
    })
    .refine(({ provider, model }) => provider === "openai-codex" || model !== undefined, {
      path: ["model"],
      message: "An image model is required for providers other than openai-codex",
    })
    .optional(),
  oauth: OAuthConfigSchema.optional(),
  extensions: ExtensionsConfigSchema,
  extensionEnvAllowlist: z.array(z.string()).optional(),
  extensionsPath: z.string().optional(),
  extensionCatalog: z.object({ url: z.string().url().optional(), enabled: z.boolean().optional() }).optional(),
  branding: z
    .object({
      name: z.string().optional(),
      logo: z.string().optional(),
      icon: z.string().optional(),
    })
    .optional(),
  enableCronMonitoring: z.boolean().optional(),
  canvas: z
    .object({
      enabled: z.boolean().optional().default(true),
      baseUrl: z.string().url().optional(),
    })
    .optional(),
  sessionHistory: z
    .object({ enabled: z.boolean().optional().default(true) })
    .optional(),
  server: z
    .object({
      host: z.string().optional(),
      port: z.number().optional(),
      baseUrl: z.string().optional(),
    })
    .optional(),
  gateway: GatewayServerConfigSchema.optional(),
  sessions: SessionsConfigSchema.optional().default({}),
  agentLoop: AgentLoopConfigSchema.optional(),
  web: z
    .object({
      baseUrl: z.string().optional(),
    })
    .optional(),
  ui: UiConfigSchema.optional(),
  taskboard: TaskboardConfigSchema.optional(),
  projects: ProjectsConfigSchema.optional(),
  rooms: z.object({ lendAgents: z.boolean().optional() }).optional(),
  subagents: z.array(SubagentConfigSchema).optional(),
  notifications: NotificationsConfigSchema.optional(),
  dream: DreamGatewayConfigSchema.optional(),
  env: z.record(z.string(), z.string()).optional(), // Env vars to set (only if not already set)
};

export const GatewayRootConfigSchema = z.object({
  version: z.literal(3).optional(),
  agents: AgentDiscoveryConfigSchema.optional(),
  ...GatewayCommonFields,
});
// Keep programmatic configs compatible; parsed configs receive routing defaults.
export type GatewayRootConfig = Omit<z.infer<typeof GatewayRootConfigSchema>, "modelRouting"> & {
  modelRouting?: ModelRoutingConfig;
};

// Gateway config
export const GatewayConfigSchema = z.object({
  version: z.number().optional(),
  agents: z.array(AgentConfigSchema),
  ...GatewayCommonFields,
});
export const LegacyGatewayConfigSchema = GatewayConfigSchema.extend({
  agents: z.array(AgentConfigSchema.and(LegacyAgentChannelsSchema)),
});
export type GatewayConfig = Omit<z.infer<typeof GatewayConfigSchema>, "modelRouting"> & {
  modelRouting?: ModelRoutingConfig;
};

export type AgentTraceContext = {
  enabled?: boolean;
  name?: string;
  surface?: string;
  metadata?: Record<string, unknown>;
};

export type RunAgentParams = {
  agentId: string;
  /** Trusted dashboard authority, independent of credential selection. */
  actorUserId?: string;
  actorKind?: "user" | "service" | "local" | "eval";
  /** Trusted requester resolved by the host or messaging transport; absent when unpaired. */
  userId?: string;
  /** Session store owner; undefined follows requester, null selects shared storage. */
  sessionOwnerId?: string | null;
  /** Trusted transport identity, including senders without a paired user. */
  requesterId?: string;
  /** Trusted reply destination supplied by the transport. */
  origin?: RunOrigin;
  message: string;
  attachments?: FileAttachment[];
  sessionId?: string;
  sessionKey?: string;
  thinkLevel?: ThinkLevel;
  model?: RequiredModelConfig;
  context?: AgentContext;
  projectId?: string;
  source?: string;
  /** Slack channel/thread/event identity for follow-up delivery envelopes. */
  slackDelivery?: ContainerDeliveryContext["slack"];
  /** Exclude this run from agent-wide UI streaming status. */
  background?: boolean;
  /** A background run gets the device tools only when this is true. */
  requiresDevice?: boolean;
  /** Turn ID from a guarded desktop send. */
  turnId?: string;
  /** Secret of one chat turn from the local gateway. Only the device tools send it back. */
  deviceTurnToken?: string;
  trace?: AgentTraceContext;
  onEvent?: (event: StreamEvent) => void;
  /** Delivery callback for a turn deferred behind an active requester. */
  onDeferredResult?: (outcome: { result: RunAgentResult } | { error: unknown }) => void | Promise<void>;
  signal?: AbortSignal;
  sender?: { kind: "agent"; agentId: string; hops?: number };
};

export type RunAgentResult = {
  payloads: Array<{ text?: string; mediaUrls?: string[] }>;
  meta: {
    durationMs: number;
    sessionId: string;
    aborted?: boolean;
    queued?: boolean;
    silent?: boolean;
    loopGuard?: "max_agent_turns" | "max_hops";
  };
};

export const DEFAULT_MAIN_KEY = "main";
export const DURABLE_MAIN_SESSION_ID = "durable-main";

const DurableStopStatusSchema = z.enum(["stopped", "already_finished"]);
export type DurableStopResult = { status: z.infer<typeof DurableStopStatusSchema> };

export function targetsDurableMain(enabled: boolean, sessionId: unknown): boolean {
  return enabled && (sessionId === undefined || sessionId === DURABLE_MAIN_SESSION_ID);
}

/** True for the session ids of Durable chats: the Main and private threads. The old client lists them read-only after a rollback. */
export function isDurableChatId(sessionId: unknown): sessionId is string {
  return typeof sessionId === "string" && (sessionId === DURABLE_MAIN_SESSION_ID || sessionId.startsWith("thread:"));
}

export type SessionEntry = {
  sessionId: string;
  updatedAt: number;
  createdAt?: number;
};

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export interface ExtensionLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export type SubagentTemplate = SubagentConfig;
export type HistoryMessage = SimpleHistoryMessage | FullHistoryMessage;

/** Normalized destination a delivery sink resolves onto its own send path. */
export type DeliveryDestination = { channel?: string; user?: string };

export type RunOrigin = { sink: string; destination: DeliveryDestination };

export type ChannelSurface = "slack" | "mattermost" | "discord";

export type ChannelAddress = { surface: ChannelSurface; workspace: string; channelId: string };

export type ChannelVerification = ChannelAddress & {
  agentId: string;
  owner?: string;
  botKey?: string;
  verifyDestination?: boolean;
};
export type ChannelVerifier = (input: ChannelVerification) => boolean | Promise<boolean>;

type ChannelWorkspace = (
  | { surface: "slack"; team: string }
  | { surface: "mattermost"; server: string }
  | { surface: "discord"; guild: string }
);

export type ChannelActor = { id: string; name: string } & ChannelWorkspace;

export type ChannelIngress = { botKey: string; channel: string; thread?: string; replyUnder?: string } & ChannelWorkspace;

export function channelWorkspace(place: ChannelWorkspace): string {
  switch (place.surface) {
    case "slack": return place.team;
    case "mattermost": return place.server;
    case "discord": return place.guild;
  }
}

export type ChannelRoute = RunOrigin & { ingress: ChannelIngress };

export type ChannelOwnerRequest = {
  agentId: string;
  ingress: ChannelIngress;
  actor: ChannelActor;
  /** Recheck the DM with the provider before a stored reply leaves the gateway. */
  verifyDestination?: boolean;
};
export type ChannelPlaceKind = "dm" | "group" | "channel";
export type ChannelPlaceRequest = Omit<ChannelOwnerRequest, "verifyDestination"> & {
  kind: ChannelPlaceKind;
  /** Also require a confirmed absence of a DM pairing. */
  unpaired?: boolean;
  /** Authorize a command by current membership, regardless of mention allowlists. */
  command?: boolean;
};
export type ChannelParticipant = { id: string; owner?: string };
export type ChannelParticipants = (input: {
  agentId: string; ingress: ChannelIngress;
}) => ChannelParticipant[] | Promise<ChannelParticipant[]>;

export type ChannelPlaceVerifier = (input: ChannelPlaceRequest) => boolean | Promise<boolean>;

export type ChannelOwnerResolver = (input: ChannelOwnerRequest) => string | undefined | Promise<string | undefined>;

export type DmChannelInput = Pick<ChannelOwnerRequest, "agentId" | "actor"> & {
  owner: string;
  surface: ChannelSurface;
  requestId: string;
  text: string;
  attachments?: FileAttachment[];
  attachmentPreview?: string;
  threadRoot?: string;
  route: ChannelRoute;
};

export type ChannelMessage = { id: string; timestamp: number };

export type ChannelHistoryRequest = {
  agentId: string;
  kind?: ChannelPlaceKind;
  ingress: ChannelIngress;
  after?: ChannelMessage;
  notBefore: number;
  before: ChannelMessage;
  limit: number;
};
export type ChannelHistoryResult = {
  messages: (ChannelMessage & { author: string; text: string })[];
  more: boolean;
};
export type ChannelHistoryReader = (request: ChannelHistoryRequest) => ChannelHistoryResult | Promise<ChannelHistoryResult>;

export type ChannelMessageInput = Omit<DmChannelInput, "owner"> & {
  owner?: never;
  kind?: ChannelPlaceKind;
  message: ChannelMessage;
  mentioned: boolean;
  externallyShared?: boolean;
};

export type ChannelInput = DmChannelInput | ChannelMessageInput;

export type BackgroundInputScope = { owner: string; team?: never } | { team: true; owner?: never };

export type WebhookInput = BackgroundInputScope & {
  agentId: string;
  name: string;
  requestId: string;
  deliveryId?: string;
  text: string;
};

export type ExtensionInput = {
  agentId: string;
  owner: string;
  label: string;
  target: "main" | { threadId: string };
  requestId: string;
  text: string;
};

export type ExtensionInputResult =
  | { status: "admitted"; duplicate: boolean }
  | { status: "not_durable" };

export type SubagentReportStatus = Extract<SubagentRunStatus, "done" | "error" | "interrupted">;

export type SubagentReportInput = ExtensionInput & {
  runId: string;
  attempt?: string;
  status: SubagentReportStatus;
  error?: string;
  instruction?: string;
  output: string;
};

export type SubagentReportResult = ExtensionInputResult;

export type JobTickInput = BackgroundInputScope & {
  agentId: string;
  jobId: string;
  jobName: string;
  tickTime: number;
  prompt: string;
  signal: AbortSignal;
  onAdmitted?: (tickKey: string) => void;
};

export type JobTickResult = { status: "done"; result: RunAgentResult } | { status: "not_durable" };

export type WebhookAdmission = { status: "admitted"; duplicate: boolean } | { status: "not_durable" };
export type TurnOutcome = "done" | "failed" | "stopped";
/** `settled` is set only when this input started a turn the gateway observes. It never rejects. */
export type ChannelAdmission = { status: "admitted"; duplicate: boolean; settled?: Promise<TurnOutcome> } | { status: "not_durable" | "ignored" };
export type ChannelCommand = (
  | Pick<DmChannelInput, "agentId" | "owner" | "actor" | "route"> & { kind?: never }
  | Pick<ChannelMessageInput, "agentId" | "owner" | "actor" | "route"> & { kind: ChannelPlaceKind }
) & { command: "stop" | "ignored" };
export type ChannelCommandResult = DurableStopResult | { status: "ignored" | "not_durable" };

export type DeliveryFile = Pick<McpAppFile, "fileId" | "filename" | "size" | "title">;

/**
 * Runtime push of a result into a comm channel. Registered by comm
 * extensions under their extension id and called by the host (never by an
 * LLM tool call). Must throw when delivery fails so the caller can record it.
 * Empty text with durable files is an upload-only delivery to the same destination.
 */
export type DeliverySink = (input: {
  agent: AgentConfig;
  destination: DeliveryDestination;
  text: string;
  durable?: { ingress: ChannelIngress; feedUrl?: string; files?: readonly DeliveryFile[] };
  signal?: AbortSignal;
}) => Promise<void | { receipt?: string }>;

export type UserNotifier = (input: {
  agent: AgentConfig;
  userId: string;
  text: string;
}) => Promise<"sent" | "unavailable">;

export type CredentialConnectHints = {
  toolName: string;
  provider?: string;
  displayName?: string;
};

/** Destinations a sink can offer to this agent's requester without a network lookup. */
export type DeliveryOffer = {
  target: string;
  label: string;
  dm?: { user: string; label?: string };
  channel?: boolean;
};

export type DeliveryOfferProvider = (input: {
  agent: AgentConfig;
  userId?: string;
}) => Promise<Omit<DeliveryOffer, "target"> | undefined>;

export interface CredentialKey {
  agentId: string;
  integration: string;
  scope: CredentialScope;
}

export type ResolvedCredential<T> =
  | { connected: true; payload: T; scope: CredentialScope }
  | { connected: false; reason: "not_connected"; connectUrl: string };

export interface ExtensionCredentials {
  get<T>(key: CredentialKey): T | undefined;
  save<T>(key: CredentialKey, payload: T): T;
  delete(key: CredentialKey): void;
  resolve<T>(input: {
    agentId: string;
    integration: string;
    requesterUserId?: string;
    connectUrl: string;
  }): ResolvedCredential<T>;
}

export interface SettingsAuditChange {
  field: string;
  before?: unknown;
  after?: unknown;
  secret?: "set" | "removed";
}

export interface SettingsAuditEntry {
  actorUserId?: string;
  actorEmail?: string;
  impersonatorUserId?: string;
  action: string;
  agentId?: string;
  targetType: string;
  targetId?: string;
  scope?: "team" | "personal";
  changes: SettingsAuditChange[];
}

/** Change to one extension's per-agent config, applied by the host writer. */
export type ExtensionConfigPatch = {
  /** Flip the extension on/off for this agent. */
  enabled?: boolean;
  /**
   * Non-secret config fields to merge into `extensions.<id>`. Values are
   * written verbatim into `agent.yaml`.
   */
  config?: Record<string, unknown>;
  /**
   * Secret fields. Each value is written to the agent's `.env` file and
   * referenced from `agent.yaml` as `$env:NAME` (never plaintext). The env var
   * name is derived from the extension id and field name.
   */
  secrets?: Record<string, string>;
  /**
   * Secret fields to unset: removed from `extensions.<id>`, along with the
   * `.env` value when it is the one the writer manages for that field.
   */
  removeSecrets?: string[];
};

/** A running unit of work an extension reports so `yoplai gateway restart` can refuse. */
export interface ActiveWorkItem {
  kind: "subagent" | "worker";
  id?: string;
  label?: string;
  agentId?: string;
  sessionId?: string;
  startedAt: string;
}

export type SubagentWorkspace = {
  sandboxed: boolean;
  /** Gateway-owned resolver for the current conversation's container environment. */
  environment?: () => Promise<unknown>;
};

export type SubagentToolScope = {
  list(): Promise<readonly Pick<ExtensionAgentTool, "name" | "description" | "parameters" | "outputSchema">[]>;
  execute(name: string, args: unknown, call: { toolCallId: string; signal: AbortSignal }): Promise<unknown>;
};

export type SubagentCallCapabilities = SubagentWorkspace & {
  parentTools?: (mode: "sync" | "async") => SubagentToolScope | undefined;
};

export type PreparePiSubagent = (model: {
  agentId: string;
  provider: string;
  model: string;
  reasoningEffort?: string;
  signal?: AbortSignal;
  workspace?: SubagentWorkspace;
  parentTools?: SubagentToolScope;
}) => Promise<(attempt: {
  cwd: string;
  sessionFile: string;
  prompt: string;
  signal: AbortSignal;
  onEvent(event: Record<string, unknown>): void;
}) => Promise<{ status: "done" | "error"; error?: string }>>;

export interface SubagentModelInfo {
  provider: string;
  model: string;
  name: string;
  contextWindow: number;
  image: boolean;
  reasoning: boolean;
  free: boolean;
  tier?: "fast" | "strong" | "fast,strong";
}

export interface ExtensionContext {
  /** List picker-eligible models with configured credentials. Bound to subagents only. */
  listPiSubagentModels?(input: { agentId: string }): Promise<SubagentModelInfo[]>;
  /** Resolve a model before committing a run. Bound to subagents only. */
  preparePiSubagent?: PreparePiSubagent;
  /** Host support for browser pages and captured sandboxed frame views. */
  pageRoutePrefix?: string;
  supportsFrameViews?: boolean;
  /** Re-check current account eligibility and agent authorization for a page token. */
  canUserAccessAgent?(userId: string, agentId: string): Promise<boolean>;
  /**
   * Replace the list of running work this extension owns. Call whenever a
   * child starts or exits; pass an empty list when nothing runs.
   */
  setActiveWork?(extensionId: string, items: ActiveWorkItem[]): void;
  /** Run a workspace script with the agent's configured isolation. */
  runAgentScript?(input: import("./node/script.js").RunScriptInput & { agentId: string }): Promise<import("./node/script.js").RunScriptResult>;
  /** Mint an agent-scoped bearer token for tools; revoke when work settles. */
  mintToolToken?(input: {
    agentId: string;
    userId?: string;
    sessionId: string;
    runId: string;
  }): { token: string; gatewayUrl: string; socketPath?: string; revoke(): void };
  /**
   * Write an agent's per-agent extension config (secrets go to the agent
   * `.env`), then reload the gateway config. An extension can only write its
   * own config.
   */
  updateAgentExtensionConfig?(
    agentId: string,
    extensionId: string,
    patch: ExtensionConfigPatch
  ): Promise<void>;
  /**
   * Set/remove variables in an agent's `.env` and signal the env change so
   * the agent's sandbox containers restart. A bound extension can only touch
   * names starting with its upper-cased id plus `_` (`MCP_` for `mcp`).
   */
  updateAgentEnv?(
    agentId: string,
    patch: { set?: Record<string, string>; remove?: string[] }
  ): Promise<void>;
  /**
   * Manage an agent's webhooks with the same rules as the Webhooks settings
   * API, acting as an agent tool for `actor.userId`: a created webhook is off
   * and waits for a person to approve it. Bound to the `webhooks` extension only.
   */
  manageAgentWebhooks?(
    agentId: string,
    actor: { userId?: string },
    request: WebhookAdminRequest
  ): Promise<unknown>;
  audit?: { record(entry: SettingsAuditEntry): void };
  credentialConnect?: import("./credential-connect.js").CredentialConnectHost;
  // Host-owned encrypted credentials, available to external extensions.
  credentials?: ExtensionCredentials;
  // Config
  getConfig(): GatewayConfig;
  getDataDir(): string;
  reloadConfig(): void | Promise<void>;
  notifyAgentListChanged?(): void;

  // Agent access
  getAgentOwner?(id: string): string | undefined;
  getAgent(id: string): AgentConfig | undefined;
  getAgents(): AgentConfig[];
  isAgentActive(id: string): boolean;

  // Agent runtime state
  isAgentStreaming(agentId: string): boolean;
  /** Streaming run details for the selected session storage owner. */
  getActiveRun?(
    agentId: string,
    sessionId: string,
    sessionOwnerId?: string | null
  ): Promise<{ startedAt: number; taskTitle?: string } | undefined>;
  /**
   * Silently stop the mapped session's active run and wait boundedly for it to
   * end. Returns false if idle or unknown; never creates a session or pauses a task.
   */
  abortRun?(
    agentId: string,
    sessionKey: string,
    sessionOwnerId?: string | null
  ): Promise<boolean>;
  resolveWorkspaceDir(agent: AgentConfig): string;

  // Agent execution
  runAgent(params: RunAgentParams): Promise<RunAgentResult>;
  getSubagentTemplates(): SubagentTemplate[];

  // Session management
  resolveSessionId(
    agentId: string,
    sessionKey: string,
    userId?: string
  ): Promise<SessionEntry | undefined>;
  getSessionEntry(
    agentId: string,
    sessionKey: string,
    userId?: string
  ): Promise<SessionEntry | undefined>;
  clearSessionEntry(
    agentId: string,
    sessionKey: string,
    userId?: string
  ): Promise<SessionEntry | undefined>;
  restoreSessionUpdatedAt(
    agentId: string,
    sessionKey: string,
    timestamp: number
  ): void;
  deleteSession(agentId: string, sessionId: string): void;
  hasSession(agentId: string, sessionId: string, userId?: string): Promise<boolean>;
  resetSession(agentId: string, sessionId: string, userId?: string): Promise<void>;
  ensureSession(agentId: string, sessionKey: string, userId?: string): Promise<SessionEntry>;
  invalidateHistoryCache(
    agentId: string,
    sessionId: string,
    userId?: string
  ): Promise<void>;
  getSessionHistory(
    agentId: string,
    sessionId: string
  ): Promise<HistoryMessage[]>;
  /** Trusted history and buffered live turn; null explicitly selects shared storage. */
  getFullSessionHistory?(
    agentId: string,
    sessionId: string,
    storageOwnerId: string | null
  ): Promise<{
    messages: FullHistoryMessage[];
    liveTurn?: { prompt: string | null; messages: FullHistoryMessage[] };
  }>;

  // Media
  saveMediaFile?(
    data: Uint8Array | ArrayBuffer,
    mimeType: string,
    filename?: string
  ): Promise<FileAttachment>;
  readMediaFile?(fileId: string): Promise<{
    data: Uint8Array;
    filename: string;
    mimeType: string;
    size: number;
  }>;

  // Delivery sinks (host-owned registry; comm extensions register in `start`
  // and unregister in `stop` with the returned function)
  registerDeliverySink(id: string, sink: DeliverySink, offer?: DeliveryOfferProvider): () => void;
  getDeliverySink(id: string): DeliverySink | undefined;
  registerChannelOwnerResolver?(surface: ChannelSurface, resolver: ChannelOwnerResolver): () => void;
  registerChannelParticipants?(surface: ChannelSurface, lookup: ChannelParticipants): () => void;
  registerChannelPlaceVerifier?(surface: ChannelSurface, verifier: ChannelPlaceVerifier): () => void;
  registerChannelVerifier?(surface: ChannelSurface, verifier: ChannelVerifier): () => void;
  registerChannelHistoryReader?(surface: ChannelSurface, reader: ChannelHistoryReader): () => void;
  isChannelBound?(address: ChannelAddress): boolean;
  submitChannelInput?(input: ChannelInput): Promise<ChannelAdmission>;
  submitChannelCommand?(input: ChannelCommand): Promise<ChannelCommandResult>;
  /** Admit a webhook into its owner's Durable child when eligible. */
  submitWebhookInput?(input: WebhookInput): Promise<WebhookAdmission>;
  /** Admit a finished subagent's result into its owner's Durable conversation. */
  submitSubagentReport?(input: SubagentReportInput): Promise<SubagentReportResult>;
  /** Admit an extension message into its owner's Durable Main or private thread. */
  submitExtensionInput?(input: ExtensionInput): Promise<ExtensionInputResult>;
  /** Run one scheduled tick in its owner's Durable child when eligible. */
  runJobTick?(input: JobTickInput): Promise<JobTickResult>;
  registerUserNotifier(id: string, notifier: UserNotifier): () => void;
  getUserNotifiers(): Map<string, UserNotifier>;
  resolveConnectPath?(agentId: string, hints: CredentialConnectHints): Promise<string | undefined>;
  getDeliveryOffers?(agent: AgentConfig, requester: { userId?: string }): Promise<DeliveryOffer[]>;
  /** True when the device relay of the user is connected. No user ID means the user `local`. */
  isDeviceOnline?(userId?: string): boolean;

  // Events
  subscribe(event: string, handler: (payload: unknown) => void): () => void;
  emit(event: string, payload: unknown): void;

  // Logging
  logger: ExtensionLogger;
}

export type ExtensionAgentToolContext = {
  agent: AgentConfig;
  config: GatewayConfig;
  env?: Record<string, string>;
  sessionId?: string;
  /** Trusted execution correlation, supplied by the gateway adapter. */
  toolCallId?: string;
  userId?: string;
  actorUserId?: string;
  actorKind?: "user" | "service" | "local" | "eval";
  sessionOwnerId?: string | null;
  requesterId?: string;
  origin?: RunOrigin;
  signal?: AbortSignal;
  /** Runtime provenance for the native subagent call. */
  subagent?: SubagentCallCapabilities;
  /** Who started the run. Absent when the host does not know. */
  run?: ExtensionRunInfo;
  /** Host-owned writable folder for this requester and conversation. */
  conversationFiles?: { hostPath: string; runtimePath: string };
  /** Filesystem access within a Durable conversation container. */
  sandboxFiles?: {
    read(path: string, maxBytes: number): Promise<Uint8Array>;
    write(path: string, bytes: Uint8Array): Promise<void>;
  };
  emitProgress?: (event: {
    label: string;
    current?: number;
    total?: number;
    taskId?: string;
  }) => void;
};

export const ToolNamespaceSchema = z.object({
  name: z.string(),
  displayName: z.string().optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
});
export type ToolNamespace = z.infer<typeof ToolNamespaceSchema>;

export type McpToolMetadata = {
  server: string;
  tool: string;
  ui?: { resourceUri: string; visibility: ("model" | "app")[] };
};

export type McpAppsContext = { agentId: string; userId?: string; signal?: AbortSignal };
export type McpResourceContent = {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, unknown>;
};

export type ExtensionAgentTool = {
  name: string;
  description: string;
  /** Always declare this tool directly on the host Pi adapter. */
  core?: boolean;
  namespace?: ToolNamespace;
  parameters: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  mcp?: McpToolMetadata;
  execute(
    args: unknown,
    context: ExtensionAgentToolContext
  ): unknown | Promise<unknown>;
};

/**
 * Resolves an extension's declared OAuth requirement into a fresh access token
 * (or a structured not-connected signal). The host injects this into the
 * extension hook context; extensions never touch the token store directly.
 */
export type OAuthTokenResolver = (
  agent: AgentConfig,
  requirement: import("./oauth/types.js").OAuthRequirement,
  userId?: string
) => Promise<import("./oauth/types.js").ResolvedOAuth>;

/** Who started the run. Absent when the host does not know (such hooks must act as for a non-human run). */
export type ExtensionRunInfo = {
  source?: string;
  /** Set by the Durable host when the current run includes an input that no person typed (an extension input or a subagent report). */
  nonHumanInput?: boolean;
  sender?: { kind: string };
  background?: boolean;
  /** A scheduled job that needs the device tools of the user sets this. */
  requiresDevice?: boolean;
  /** Secret of one chat turn from the local gateway. Only the device tools send it back. */
  deviceTurnToken?: string;
  /** Trusted Durable Main or private-thread report destination. */
  reportConversationRef?: string;
  sessionId?: string;
};

export type ExtensionHookContext = {
  config: GatewayConfig;
  run?: ExtensionRunInfo;
  /** Set when the host looks up a tool that the model already called, not when it offers tools. */
  execution?: boolean;
  env?: Record<string, string>;
  userId?: string;
  actorUserId?: string;
  actorKind?: "user" | "service" | "local" | "eval";
  sessionOwnerId?: string | null;
  requesterId?: string;
  resolveOAuth?: OAuthTokenResolver;
};

/** Context for commands and reply reviewers, resolved before a model turn starts. */
export type ExtensionTurnContext = ExtensionHookContext & {
  workspaceDir: string;
  sessionId: string;
};

export type ExtensionChatCommand = {
  /** Exact message text, matched after trimming the incoming message. */
  command: string;
  run(context: ExtensionTurnContext & { agent: AgentConfig }): string | Promise<string>;
};

export type ExtensionReplyReviewVerdict =
  | { ok: true }
  | { ok: false; rewriteHint: string };

/** Creating a reviewer must be side-effect free; only begin/end own per-turn state. */
export type ExtensionReplyReviewer = {
  nudge?: string;
  begin(): void;
  review(draft: string): ExtensionReplyReviewVerdict | Promise<ExtensionReplyReviewVerdict>;
  done?(verdict: ExtensionReplyReviewVerdict, info: { rewritten: boolean }): void | Promise<void>;
  end(): void;
};

/**
 * Self-registered, agent-keyed config route (the "bespoke route" tier of the
 * config-surface contract). An extension that owns a custom config UI declares
 * a route template containing the `:agentId` param — mirroring the existing
 * `:projectId` param pattern — and the hub redirects there when the extension
 * is enabled for an agent, instead of rendering a generic auto-form.
 *
 * `path` is a client route template (e.g. `"/agents/:agentId/extensions/mcp"`).
 * It MUST include the literal `:agentId` token; the hub substitutes the real
 * agent id to produce the concrete redirect target. This is the low-friction
 * escape hatch: an extension self-registers one field and gets a bespoke
 * config surface with no other wiring.
 */
export type AgentConfigRoute = {
  path: string;
};

/**
 * Substitute the concrete agent id into an agent-keyed config route template.
 * Returns `undefined` when no route is declared. Throws if the template is
 * missing the required `:agentId` token, so a malformed self-registration is a
 * loud contract error rather than a silent broken link.
 */
export function resolveAgentConfigRoute(
  route: AgentConfigRoute | undefined,
  agentId: string
): string | undefined {
  if (!route) return undefined;
  if (!route.path.includes(":agentId")) {
    throw new Error(
      `Extension configRoute "${route.path}" must include the ":agentId" param`
    );
  }
  return route.path.replace(/:agentId/g, encodeURIComponent(agentId));
}

export interface Extension {
  id: string;
  displayName: string;
  description: string;
  dependencies: string[];
  configSchema: z.ZodTypeAny;
  routePrefixes: string[];
  /**
   * Optional config metadata for admin config surfaces (e.g. the Edit-Agent
   * extension hub). `configJsonSchema` is the JSON-schema rendering of the
   * extension's real config shape (populated by `defineToolExtension` from its
   * Zod `configSchema`); `requiredSecrets` names the fields a UI must mask.
   * `advancedConfigFields` names fields a UI should collapse by default.
   * Both are optional: extensions that have not yet migrated simply omit them,
   * and the catalog marks their tier accordingly.
   */
  configJsonSchema?: Record<string, unknown>;
  requiredSecrets?: string[];
  advancedConfigFields?: string[];
  /** Only agent-owned settings and credentials are editable and used for tools. */
  teamOnly?: boolean;
  /** Fields hidden from the config form when the agent uses OAuth. */
  oauthHiddenFields?: string[];
  /**
   * Optional self-registered, agent-keyed config route. When present, the hub
   * treats this extension as the `bespoke-route` tier: enabling it redirects to
   * this route (with `:agentId` resolved) instead of rendering an auto-form.
   * The escape hatch for custom config UI (e.g. a file-based config editor).
   */
  configRoute?: AgentConfigRoute;
  /**
   * Internal/factory extension: hidden from the agent-edit UI, still
   * enable-able via agent.yaml.
   */
  factory?: boolean;
  /** OAuth requirement exposed for discovery and the post-enable connect link. */
  oauth?: import("./oauth/types.js").OAuthRequirement | ((config: import("./tool-extension.js").ResolvedToolExtensionConfig) => import("./oauth/types.js").OAuthRequirement | undefined);
  /** OAuth provider descriptors this extension ships; registered by the gateway at load. */
  oauthProviders?: import("./oauth/types.js").OAuthProviderDescriptor[];
  validateConfig(raw: unknown): ValidationResult;
  registerRoutes(app: Hono): void;
  /** Browser routes mounted by the host at /x/<extension id>. */
  registerPageRoutes?(app: Hono): void;
  /** POST patterns relative to the page prefix; extension-issued tokens replace cookies. */
  tokenAuthenticatedRoutes?: Array<{ method: "POST"; path: string }>;
  start(ctx: ExtensionContext): Promise<void>;
  stop(): Promise<void>;
  /** Called after each config reload, for every loaded extension. */
  onConfigReload?(): void | Promise<void>;
  capabilities(): string[];
  /** Called while loading extensions, before start. */
  getRuntimes?(): import("./extensions/runtime.js").AgentRuntime[];
  getSystemPromptContributions?(
    agent: AgentConfig,
    context?: ExtensionHookContext
  ): string | string[] | undefined | Promise<string | string[] | undefined>;
  getAgentTools?(
    agent: AgentConfig,
    context?: ExtensionHookContext
  ): ExtensionAgentTool[] | Promise<ExtensionAgentTool[]>;
  getChatCommands?(
    agent: AgentConfig,
    context: ExtensionTurnContext
  ): ExtensionChatCommand[] | Promise<ExtensionChatCommand[]>;
  /** Prevent native steering so every follow-up has its own review lifecycle. */
  reviewsReplies?(agent: AgentConfig, run?: { sessionId?: string }): boolean;
  getReplyReviewer?(
    agent: AgentConfig,
    context: ExtensionTurnContext
  ): ExtensionReplyReviewer | undefined | Promise<ExtensionReplyReviewer | undefined>;
  /**
   * Build descriptive tools with an empty config, for capability discovery.
   * This must never resolve secrets, OAuth, or start the extension.
   */
  getDiscoveryTools?(): ExtensionAgentTool[] | Promise<ExtensionAgentTool[]>;
  mcpApps?: {
    readResource(ctx: McpAppsContext, server: string, uri: string): Promise<{ contents: McpResourceContent[] }>;
    callTool(ctx: McpAppsContext, server: string, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  validateAgentConfigs?(config: GatewayConfig): ValidationResult;
  missingAgentSettings?(agent: AgentConfig, config: GatewayConfig, env: Record<string, string>): string[];
  /** Validate this extension's config for one agent before it is enabled. */
  validateAgentConfig?(
    agent: AgentConfig,
    config: GatewayConfig,
    env?: Record<string, string>
  ): ValidationResult;
}

const isZodSchema = (value: unknown): value is z.ZodTypeAny =>
  typeof value === "object" &&
  value !== null &&
  "safeParse" in value &&
  typeof value.safeParse === "function";

export const ZodSchemaSchema = z.custom<z.ZodTypeAny>(isZodSchema, {
  message: "Expected Zod schema",
});

export const ExtensionDefinitionSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  description: z.string(),
  dependencies: z.array(z.string()),
  configSchema: ZodSchemaSchema,
  routePrefixes: z.array(z.string()),
  configJsonSchema: z.record(z.string(), z.unknown()).optional(),
  requiredSecrets: z.array(z.string()).optional(),
  advancedConfigFields: z.array(z.string()).optional(),
  oauthHiddenFields: z.array(z.string()).optional(),
  configRoute: z
    .object({
      path: z.string().refine((value) => value.includes(":agentId"), {
        message: 'configRoute.path must include the ":agentId" param',
      }),
    })
    .optional(),
  factory: z.boolean().optional(),
  oauth: z.union([
    z.object({ provider: z.string(), scopes: z.array(z.string()).optional() }),
    z.function(),
  ]).optional(),
  oauthProviders: z
    .array(
      z
        .object({
          id: z.string(),
          displayName: z.string(),
          authorizeUrl: z.string(),
          tokenUrl: z.string(),
          defaultScopes: z.array(z.string()),
          tokenAuth: z.enum(["body", "basic"]).optional(),
          tokenRequestFormat: z.enum(["form", "json"]).optional(),
        })
        .passthrough()
    )
    .optional(),
  validateConfig: z
    .function()
    .args(z.unknown())
    .returns(z.object({ valid: z.boolean(), errors: z.array(z.string()) })),
  registerRoutes: z.function().args(z.unknown()).returns(z.void()),
  registerPageRoutes: z.function().args(z.unknown()).returns(z.void()).optional(),
  tokenAuthenticatedRoutes: z.array(z.object({ method: z.literal("POST"), path: z.string().startsWith("/") })).optional(),
  start: z.function().args(z.unknown()).returns(z.promise(z.void())),
  stop: z.function().args().returns(z.promise(z.void())),
  capabilities: z.function().args().returns(z.array(z.string())),
  getRuntimes: z.function().optional(),
  getSystemPromptContributions: z.function().optional(),
  getAgentTools: z.function().optional(),
  getChatCommands: z.function().optional(),
  reviewsReplies: z.function().optional(),
  getReplyReviewer: z.function().optional(),
  getDiscoveryTools: z.function().optional(),
  validateAgentConfigs: z.function().optional(),
  validateAgentConfig: z.function().optional(),
  missingAgentSettings: z.function().optional(),
  teamOnly: z.boolean().optional(),
});

// API payloads
export const SendMessageRequestSchema = z.object({
  clientSendId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  turnId: z.string().uuid().optional(),
  deviceTurnToken: z.string().max(200).optional(),
  projectId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).optional(),
  message: z.string(),
  sessionId: z.string().optional(), // explicit session ID (bypasses sessionKey resolution)
  sessionKey: z.string().optional(), // logical key (resolved to sessionId with idle timeout)
  thinkLevel: ThinkLevelSchema.optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

export const AgentStatusSchema = z.object({
  id: z.string(),
  name: z.string(),
  isStreaming: z.boolean(),
  lastActivity: z.number().optional(),
});
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

const CapabilitiesUserSchema = z.object({
  id: z.string(),
  name: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  role: z
    .union([z.string(), z.array(z.string())])
    .nullable()
    .optional(),
});

export const DesktopSetupStateSchema = z.object({
  version: z.literal(1).default(1),
  wizardExited: z.boolean().default(false),
  exitedAt: z.string().nullable().default(null),
  skipped: z.array(z.string()).default([]),
  firstChat: z.object({ agentId: z.string(), sessionId: z.string(), turnId: z.string() }).nullable().default(null),
  completed: z.boolean().default(false),
  completedAt: z.string().nullable().default(null),
});
export type DesktopSetupState = z.infer<typeof DesktopSetupStateSchema>;

export const CapabilitiesResponseSchema = z.object({
  version: z.number(),
  apps: z.object({ available: z.boolean() }).optional(),
  desktopSetup: z.boolean().optional(),
  extensions: z.record(z.string(), z.boolean()),
  agents: z.array(z.string()),
  multiUser: z.boolean(),
  /** True only for a superadmin on a multi-user gateway that allows CLI runtimes: shows the Local CLIs page. */
  localClis: z.boolean().optional(),
  authMethods: z
    .object({ google: z.boolean(), emailAndPassword: z.boolean() })
    .optional(),
  enableCronMonitoring: z.boolean().optional(),
  /** The remote dashboard embed contract. A gateway without it cannot serve remote viewers. */
  dashboardEmbed: z
    .object({
      version: z.number(),
      assetVersion: z.string(),
      policyVersion: z.number(),
      enabled: z.boolean(),
    })
    .optional(),
  /** Present only on a multi-user gateway whose browser-link handlers and recovery service are ready. */
  gatewayLink: z.object({ version: z.literal(1), method: z.literal("loopback-pkce") }).optional(),
  /** Present on a local gateway. `available` is true only when the browser link can reach this gateway at `127.0.0.1`. */
  relayLink: z.object({ available: z.boolean() }).optional(),
  home: z.string().optional(),
  user: CapabilitiesUserSchema.optional(),
  branding: z
    .object({
      name: z.string().optional(),
      logo: z.string().optional(),
      icon: z.string().optional(),
    })
    .optional(),
});
export type CapabilitiesResponse = z.infer<typeof CapabilitiesResponseSchema>;

// Gateway link (remote side): a local gateway links to a multi-user remote through a loopback redirect with PKCE.
/** The one callback path that a link request may name. The host is always the literal `127.0.0.1`. */
export const GATEWAY_LINK_CALLBACK_PATH = "/api/relay/link/callback";
/** Lifetime of a link key, in seconds (90 days). */
export const GATEWAY_LINK_KEY_TTL_SECONDS = 7_776_000;

const base64UrlValue = (length: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${length}}$`));

export const GatewayLinkRequestInputSchema = z.object({
  /** S256 code challenge: base64url of the SHA-256 digest of the verifier. */
  challenge: base64UrlValue(43),
  state: base64UrlValue(43),
  callbackUri: z.string().min(1).max(100),
  deviceLabel: z.string().min(1).max(64),
  replaceLinkId: z.string().min(1).max(64).optional(),
}).strict();
export type GatewayLinkRequestInput = z.infer<typeof GatewayLinkRequestInputSchema>;

export const GatewayLinkRequestCreatedSchema = z.object({
  requestId: z.string(),
  expiresAt: z.string(),
});
export type GatewayLinkRequestCreated = z.infer<typeof GatewayLinkRequestCreatedSchema>;

export const GatewayLinkTokenInputSchema = z.object({
  code: z.string().min(1).max(128),
  verifier: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  callbackUri: z.string().min(1).max(100),
}).strict();
export type GatewayLinkTokenInput = z.infer<typeof GatewayLinkTokenInputSchema>;

export const GatewayLinkStatusSchema = z.enum(["active", "expired", "revoked", "blocked", "issuing"]);
export type GatewayLinkStatus = z.infer<typeof GatewayLinkStatusSchema>;

export const GatewayLinkSummarySchema = z.object({
  id: z.string(),
  deviceLabel: z.string(),
  status: GatewayLinkStatusSchema,
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});
export type GatewayLinkSummary = z.infer<typeof GatewayLinkSummarySchema>;

export const GatewayLinkTokenResponseSchema = z.object({
  /** The plaintext key. The remote returns it once and never again. */
  key: z.string(),
  link: GatewayLinkSummarySchema.extend({ account: z.object({ email: z.string().nullable(), name: z.string().nullable() }) }),
});
export type GatewayLinkTokenResponse = z.infer<typeof GatewayLinkTokenResponseSchema>;

export const GatewayLinkConsentViewSchema = z.object({
  requestId: z.string(),
  status: z.enum(["pending", "approved", "denied", "expired", "used"]),
  deviceLabel: z.string(),
  expiresAt: z.string(),
  account: z.object({ email: z.string().nullable(), name: z.string().nullable() }),
  /** The link that this approval replaces, when the request names one that the signed-in account owns. */
  replaces: z.object({ id: z.string(), deviceLabel: z.string() }).nullable(),
  /** True when the request names a link that another account owns, or that does not exist. Approval is not possible. */
  replaceConflict: z.boolean(),
  /**
   * Other links of this account with the same device label that still work or are blocked. When a first exchange loses
   * its answer, the account holds a key that nobody has. This list lets the page tell the user to revoke it first.
   */
  sameDeviceLinks: z.array(GatewayLinkSummarySchema),
  /** A nonce bound to this request and the signed-in session. The page sends it back with approve or deny. */
  nonce: z.string(),
});
export type GatewayLinkConsentView = z.infer<typeof GatewayLinkConsentViewSchema>;

export const GatewayLinkConsentActionSchema = z.object({
  requestId: z.string().min(1).max(64),
  nonce: z.string().min(1).max(128),
}).strict();
export type GatewayLinkConsentAction = z.infer<typeof GatewayLinkConsentActionSchema>;

export const GatewayLinkRedirectSchema = z.object({ redirectUrl: z.string() });
export type GatewayLinkRedirect = z.infer<typeof GatewayLinkRedirectSchema>;

export const GatewayLinkRevokeInputSchema = z.object({ linkId: z.string().min(1).max(64).optional() }).strict();
export type GatewayLinkRevokeInput = z.infer<typeof GatewayLinkRevokeInputSchema>;

// Projects API types
export const ProjectStatusSchema = z
  .string()
  .regex(
    /^(triage|shaping|active|ready_to_merge|done|cancelled|shaping:[a-z][a-z0-9_-]*)$/
  );
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const AreaSchema = z.object({
  id: z.string(),
  title: z.string(),
  color: z.string(),
  icon: z.string().optional(),
  description: z.string().optional(),
  repo: z.string().optional(),
  order: z.number().optional(),
});
export type Area = z.infer<typeof AreaSchema>;

export const TaskSchema = z.object({
  title: z.string(),
  description: z.string().optional(),
  status: z.enum(["todo", "in_progress", "done"]).default("todo"),
  checked: z.boolean(),
  agentId: z.string().optional(),
  order: z.number(),
});
export type Task = z.infer<typeof TaskSchema>;

export const CreateProjectRequestSchema = z.object({
  title: z.string(),
  pitch: z.string().optional(),
  status: ProjectStatusSchema.optional(),
  area: z.string().optional(),
  repo: z.union([z.string(), z.literal("")]).optional(),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const UpdateProjectRequestSchema = z.object({
  title: z.string().optional(),
  status: ProjectStatusSchema.optional(),
  agent: z.string().optional(),
  readme: z.string().optional(),
  specs: z.string().optional(),
  docs: z.record(z.string()).optional(),
  repo: z.union([z.string(), z.literal("")]).optional(),
  area: z.union([z.string(), z.literal("")]).optional(),
  sessionKeys: z.record(z.string()).nullable().optional(),
});
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequestSchema>;

export const ProjectCommentRequestSchema = z.object({
  author: z.string(),
  message: z.string(),
});
export type ProjectCommentRequest = z.infer<typeof ProjectCommentRequestSchema>;

export const UpdateProjectCommentRequestSchema = z.object({
  body: z.string(),
});
export type UpdateProjectCommentRequest = z.infer<
  typeof UpdateProjectCommentRequestSchema
>;

export const StartPromptRoleSchema = z.enum([
  "coordinator",
  "worker",
  "reviewer",
  "legacy",
]);
export type StartPromptRole = z.infer<typeof StartPromptRoleSchema>;

export const CliRunModeSchema = z.enum([
  "main-run",
  "worktree",
  "clone",
  "none",
]);
export type CliRunMode = z.infer<typeof CliRunModeSchema>;

export const StartProjectRunRequestSchema = z.object({
  customPrompt: z.string().optional(),
  runAgent: z.string().optional(),
  promptRole: StartPromptRoleSchema.optional(),
  includeDefaultPrompt: z.boolean().optional(),
  includeRoleInstructions: z.boolean().optional(),
  includePostRun: z.boolean().optional(),
  subagentTemplate: z.string().optional(),
  runMode: z.string().optional(),
  baseBranch: z.string().optional(),
  slug: z.string().optional(),
  name: z.string().optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  thinking: z.string().optional(),
});
export type StartProjectRunRequest = z.infer<
  typeof StartProjectRunRequestSchema
>;

export type SubagentGlobalListItem = {
  projectId?: string;
  sliceId?: string;
  slug: string;
  type?: "subagent";
  cli?: string;
  name?: string;
  model?: string;
  reasoningEffort?: string;
  thinking?: string;
  runMode?: string;
  baseBranch?: string;
  worktreePath?: string;
  source?: OrchestratorSource;
  status: "running" | "replied" | "error" | "idle";
  lastActive?: string;
  runStartedAt?: string;
  finishedAt?: string;
};

export const SubagentRunStatusSchema = z.enum([
  "starting",
  "running",
  "done",
  "error",
  "interrupted",
]);
export type SubagentRunStatus = z.infer<typeof SubagentRunStatusSchema>;

export type SubagentParent = {
  type: string;
  id: string;
};

export type SubagentProgressUpdate = {
  at: string;
  text: string;
  kind: "text" | "tool";
};

export type SubagentRun = {
  id: string;
  label: string;
  parent?: SubagentParent;
  projectId?: string;
  sliceId?: string;
  cli?: SubagentRuntimeCli;
  runtime?: "pi-sdk";
  provider?: string;
  owner?: string;
  agentId?: string;
  mode?: "sync" | "async";
  sessionId?: string;
  toolCallId?: string;
  cwd: string;
  prompt: string;
  model?: string;
  profile?: string;
  reasoningEffort?: string;
  status: SubagentRunStatus;
  pid?: number;
  cliSessionId?: string;
  startedAt: string;
  lastActiveAt?: string;
  latestOutput?: string;
  output?: string;
  updates?: SubagentProgressUpdate[];
  finishedAt?: string;
  exitCode?: number;
  lastError?: string;
  archived?: boolean;
};

export type SubagentLogEvent = {
  ts?: string;
  type: string;
  text?: string;
  tool?: { name?: string; id?: string };
  diff?: { path?: string; summary?: string };
  parentToolUseId?: string;
};

export const CreateScheduleRequestSchema = z.object({
  name: z.string(),
  agentId: z.string().optional(),
  credentialMode: z.enum(["owner", "team"]).optional(),
  schedule: ScheduleSchema,
  model: RequiredModelConfigSchema.optional(),
  payload: SchedulePayloadSchema,
  requiresDevice: z.boolean().optional(),
  deliver: z.array(DeliverTargetSchema).optional(),
  timeoutMs: z.number().positive().optional(),
});
export type CreateScheduleRequest = z.infer<typeof CreateScheduleRequestSchema>;

export const UpdateScheduleRequestSchema = z.object({
  name: z.string().optional(),
  credentialMode: z.enum(["owner", "team"]).optional(),
  enabled: z.boolean().optional(),
  schedule: ScheduleSchema.optional(),
  model: RequiredModelConfigSchema.optional(),
  payload: SchedulePayloadSchema.optional(),
  requiresDevice: z.boolean().optional(),
  deliver: z.array(DeliverTargetSchema).optional(),
  timeoutMs: z.number().positive().optional(),
});
export type UpdateScheduleRequest = z.infer<typeof UpdateScheduleRequestSchema>;

// Image attachment for multimodal messages (base64 - legacy)
export type ImageAttachment = {
  /** Base64-encoded image data (without data: prefix) */
  data: string;
  /** MIME type (image/jpeg, image/png, image/gif, image/webp) */
  mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
};

export const FileAttachmentSchema = z.object({
  path: z.string(),
  mimeType: z.string(),
  filename: z.string().optional(),
  size: z.number().optional(),
});

// File attachment (file path - preferred)
export type FileAttachment = z.infer<typeof FileAttachmentSchema>;

export const FileOutputEventSchema = z.object({
  type: z.literal("file_output"),
  fileId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
});
export type FileOutputEvent = z.infer<typeof FileOutputEventSchema>;

export const McpAppViewSchema = z.object({
  server: z.string(),
  tool: z.string(),
  resourceUri: z.string(),
});
export const ExtensionFrameViewSchema = z.object({
  url: z.string().max(2048),
  title: z.string().min(1).max(200),
  key: z.string().min(1).max(200),
});
export type ExtensionFrameView = z.infer<typeof ExtensionFrameViewSchema>;
/** Extension frames may navigate only within that extension's host-owned pages. */
export function isExtensionPageUrl(value: string, extensionId: string): boolean {
  const prefix = `/x/${encodeURIComponent(extensionId)}`;
  if ((!value.startsWith(`${prefix}/`) && value !== prefix) || /\\|%2f|%5c/i.test(value)) return false;
  try {
    const url = new URL(value, "https://extension.invalid");
    return url.origin === "https://extension.invalid" && (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`));
  } catch {
    return false;
  }
}
export type McpAppView = z.infer<typeof McpAppViewSchema>;
export const McpAppFileSchema = z.object({
  fileId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
  title: z.string().max(200).optional(),
});
export type McpAppFile = z.infer<typeof McpAppFileSchema>;
export const McpAppViewReferenceSchema = McpAppViewSchema.extend({
  recordId: z.string(),
  file: McpAppFileSchema.optional(),
  key: z.string().optional(),
  title: z.string().max(200).optional(),
});
export type McpAppViewReference = z.infer<typeof McpAppViewReferenceSchema>;

const InTurnModeSchema = z.enum(["steer", "queue", "interrupt"]);
export type InTurnMode = z.infer<typeof InTurnModeSchema>;
export type StoredInTurnMode = Exclude<InTurnMode, "queue">;

export const StreamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("admitted"), inTurn: InTurnModeSchema.optional() }),
  z.object({ type: z.literal("text"), data: z.string() }),
  z.object({ type: z.literal("thinking"), data: z.string() }),
  z.object({
    type: z.literal("tool_call"),
    id: z.string(),
    parentToolCallId: z.string().optional(),
    name: z.string(),
    arguments: z.unknown(),
    view: McpAppViewSchema.optional(),
  }),
  z.object({
    type: z.literal("tool_result"),
    id: z.string(),
    parentToolCallId: z.string().optional(),
    name: z.string(),
    content: z.string(),
    isError: z.boolean(),
    details: z.object({ diff: z.string().optional() }).optional(),
    view: McpAppViewReferenceSchema.optional(),
  }),
  z.object({ type: z.literal("tool_start"), toolName: z.string() }),
  z.object({
    type: z.literal("tool_end"),
    toolName: z.string(),
    isError: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("progress"),
    label: z.string(),
    current: z.number().optional(),
    total: z.number().optional(),
    taskId: z.string().optional(),
  }),
  z.object({
    type: z.literal("done"),
    meta: z
      .object({
        durationMs: z.number(),
        aborted: z.boolean().optional(),
        queued: z.boolean().optional(),
        stopStatus: DurableStopStatusSchema.optional(),
      })
      .optional(),
  }),
  FileOutputEventSchema,
  z.object({
    type: z.literal("error"),
    message: z.string(),
    code: z.string().optional(),
    kind: RunFailureKindSchema.optional(),
    userMessage: z.string().optional(),
  }),
]);
export type StreamEvent = z.infer<typeof StreamEventSchema>;

// WebSocket protocol types
export type WsSendMessage = {
  projectId?: string;
  type: "send";
  clientSendId?: string;
  agentId: string;
  turnId?: string;
  sessionId?: string; // explicit session ID (bypasses sessionKey resolution)
  sessionKey?: string; // logical key (resolved to sessionId with idle timeout)
  message: string;
  attachments?: FileAttachment[]; // file attachments (paths from /api/media/upload)
  thinkLevel?: ThinkLevel; // per-request think level override
};

export type WsSubscribeMessage = {
  type: "subscribe";
  agentId: string;
  sessionKey: string;
  sessionId?: string;
};

export type WsUnsubscribeMessage = {
  type: "unsubscribe";
};

export type WsSubscribeStatusMessage = {
  type: "subscribeStatus";
};

export type WsUnsubscribeStatusMessage = {
  type: "unsubscribeStatus";
};

export type WsClientMessage =
  | { type: "subscribeFeed"; agentId: string; limit?: number }
  | { type: "subscribeRoomFeed"; roomId: string; threadId?: string; limit?: number }
  | { type: "unsubscribeFeed" }
  | WsSendMessage
  | WsSubscribeMessage
  | WsUnsubscribeMessage
  | WsSubscribeStatusMessage
  | WsUnsubscribeStatusMessage
  | WsDeviceApprovalAnswer;

// Server messages include stream events plus subscription-specific events
export type WsHistoryUpdatedEvent = {
  type: "history_updated";
  agentId: string;
  sessionId: string;
};

export type WsTurnExistsEvent = { type: "turn_exists" };

export type WsSessionResetEvent = {
  type: "session_reset";
  sessionId: string;
};

export type WebCompletion = {
  id: string;
  endedAt: number;
};

export type WsStatusEvent = {
  type: "status";
  agentId: string;
  /** Agent-wide aggregate status (streaming if any session is streaming). */
  status: "streaming" | "idle";
  /** The specific session whose streaming state changed. */
  sessionId?: string;
  /** Streaming status of that specific session. */
  sessionStatus?: "streaming" | "idle";
  completion?: WebCompletion;
};

export type WsFileChangedEvent = {
  type: "file_changed";
  projectId: string;
  file: string;
};

export type WsAgentChangedEvent = {
  type: "agent_changed";
  projectId: string;
};

export type WsSubagentChangedEvent = {
  type: "subagent_changed";
  owner?: string;
  agentId?: string;
  runId: string;
  parent?: SubagentParent;
  status: SubagentRunStatus;
};

export type WsActiveTurnSnapshot = {
  type: "active_turn";
  agentId: string;
  sessionId: string;
  runId?: string;
  userText: string | null;
  userTimestamp: number;
  startedAt: number;
  thinking: string;
  text: string;
  toolCalls: Array<{
    id: string;
    parentToolCallId?: string;
    name: string;
    arguments: unknown;
    status: "running" | "done" | "error";
    view?: McpAppView;
  }>;
  toolResults?: Array<{
    id: string;
    parentToolCallId?: string;
    name: string;
    content: string;
    isError: boolean;
    details?: { diff?: string };
    view?: McpAppViewReference;
  }>;
};

type FeedMessage = { id: string; text: string; timestamp: number };

export type FeedDelivery = { surface: ChannelSurface; state: "pending" | "sent" | "uncertain" };

export type TurnPlan = {
  steps: { id: string; text: string; status: "pending" | "in_progress" | "completed" | "attention"; note?: string }[];
  explanation?: string;
};

export type FeedItem = FeedMessage & (
  | { role: "user"; sender: string; inTurn?: StoredInTurnMode; attachments?: { filename: string; mimeType: string; fileId?: string }[]; surface?: "web" | ChannelSurface | "job" | "webhook"; run?: string; senderId?: string; mentions?: RoomMention[] }
  | { role: "assistant"; toolCallCount: number; reply?: string; stopped?: true; sender?: string; deliveries?: FeedDelivery[]; plan?: TurnPlan; replyTo?: string[] }
  | { role: "failure"; kind: RunFailureKind }
  | { role: "seam"; reason: "manual" | "threshold" | "overflow"; carried: { firstKept: string; indexed: number } }
  // In Main, `text` contains only the outcome. `threadId` means the caller can reopen the thread.
  // Use `closeKey` to match repeated closes. Older gateways can omit it.
  | { role: "event"; kind: "thread-closed"; title: string; closeKey?: string; threadId?: string; surface?: "web" | ChannelSurface; group?: boolean }
  | { role: "event"; kind: "background"; name: string; surface: "job" | "webhook"; status: "done" | "unanswered" | "aborted"; run: string }
  | { role: "event"; kind: "subagent"; label: string; run: string; attempt?: string; status: SubagentReportStatus; error?: string; instruction?: string }
);

export type AgentMemory = {
  topics: {
    id: string;
    kind: "open" | "decision" | "digest";
    title: string;
    note: string;
    refs: (FeedMessage & { role: "user" | "assistant"; sender?: string })[];
    updatedAt: number | null;
    threadId?: string;
  }[];
  plan: { goals: string[]; nextSteps: string[]; updatedAt: number | null };
  gauge: { inputTokens: number; ceilingTokens: number | null };
};

export type FeedToolCall = {
  id: string;
  name: string;
  arguments?: unknown;
  parentToolCallId?: string;
  status: "running" | "done" | "error";
  isError: boolean;
  view?: McpAppViewReference;
  result?: { text: string; diff?: string; view?: McpAppViewReference };
};

export type FeedPart =
  | { type: "thinking"; thinking: string }
  | { type: "text"; text: string; timestamp: number }
  | { type: "tool"; call: FeedToolCall };

export type FeedDetail = FeedMessage & { reasoning: string[]; toolCalls: FeedToolCall[]; parts?: FeedPart[] };
export type FeedHit = Pick<FeedMessage, "id" | "timestamp"> & { role: "user" | "assistant"; snippet: string };
export type FeedLive = Pick<FeedDetail, "text" | "reasoning" | "toolCalls"> & { runId?: string; plan?: TurnPlan; /** Thinking, text and calls in the order they happened. */ parts?: FeedPart[] };

export type RoomRunStatus = { agentId: string; messageId: string; runId: string; startedBy: { id: string; name: string } };
export type RoomMention = { agentId: string; state: "received" | "working" | "replied" | "ended"; replyId?: string };
export type RoomRunTrace = {
  runId: string;
  items: (FeedDetail & { role: "assistant"; toolCallCount: number })[];
  live: FeedLive;
};

export type FeedWindow = {
  items: FeedItem[];
  hasBefore: boolean;
  hasAfter: boolean;
  live: FeedLive | null;
  roomRuns?: RoomRunStatus[];
  roomQueued?: { agentId: string; messageId: string }[];
};

type FeedFrame = Pick<FeedWindow, "hasBefore" | "live" | "roomRuns" | "roomQueued"> & { seq: number; revokedCloseKeys?: string[] };
export type WsFeedMessage<Scope = { agentId: string }> = Scope & (
  | (FeedFrame & { type: "feed_snapshot"; items: FeedItem[] })
  | (FeedFrame & { type: "feed_delta"; upsert: FeedItem[]; dropBefore?: string })
  | { type: "feed_end"; reason: "forbidden" | "unavailable" }
);

/** A room thread frame carries both IDs, so a late frame of one feed never updates or ends another feed of the same room. */
export type WsRoomFeedMessage = WsFeedMessage<{ roomId: string; threadId?: string }>;

export type WsServerMessage =
  | WsFeedMessage
  | WsRoomFeedMessage
  | StreamEvent
  | WsHistoryUpdatedEvent
  | WsSessionResetEvent
  | WsTurnExistsEvent
  | WsStatusEvent
  | { type: "agent_activity"; agentId: string }
  | WsFileChangedEvent
  | WsAgentChangedEvent
  | WsSubagentChangedEvent
  | WsActiveTurnSnapshot
  | WsDeviceApprovalRequest
  | WsDeviceApprovalResolved;

// History types

/** Simple history message (text only) */
export type SimpleHistoryMessage = {
  role: "user" | "assistant";
  content: string;
  files?: FileBlock[];
  timestamp: number;
  meta?: ModelMeta;
};

/** Content block types for full history */
export type ThinkingBlock = {
  type: "thinking";
  thinking: string;
  /** Epoch ms when first thinking chunk arrived */
  startedAt?: number;
  /** Epoch ms of last thinking chunk */
  endedAt?: number;
};

export type TextBlock = {
  type: "text";
  text: string;
};

export type ToolCallBlock = {
  type: "toolCall";
  id: string;
  parentToolCallId?: string;
  name: string;
  arguments: unknown;
  view?: McpAppView;
};

export type FileBlock = {
  type: "file";
  fileId: string;
  filename: string;
  mimeType: string;
  size: number;
  direction: "inbound" | "outbound";
};

export type ContentBlock =
  | ThinkingBlock
  | TextBlock
  | ToolCallBlock
  | FileBlock;

/** Model usage info */
export const ModelUsageSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number().optional(),
  cacheWrite: z.number().optional(),
  totalTokens: z.number(),
  cost: z
    .object({
      input: z.number(),
      output: z.number(),
      total: z.number(),
    })
    .optional(),
});
export type ModelUsage = z.infer<typeof ModelUsageSchema>;

export type ContextEstimate = {
  usedTokens: number;
  maxTokens: number;
  pct: number;
  basis: string;
  available: boolean;
  reason?: string;
};

/** Model metadata for assistant messages */
export type ModelMeta = {
  api?: string;
  provider?: string;
  model?: string;
  usage?: ModelUsage;
  stopReason?: string;
  failure?: { kind: RunFailureKind };
};

/** Full history message with all content blocks */
export type FullHistoryMessage =
  | {
      role: "system";
      content: ContentBlock[];
      timestamp: number;
      context?: AgentContext;
      compaction?: { id: string; coveredThrough: number; retainedFrom?: number };
    }
  | {
      role: "user";
      content: ContentBlock[];
      timestamp: number;
    }
  | {
      role: "assistant";
      content: ContentBlock[];
      timestamp: number;
      meta?: ModelMeta;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      parentToolCallId?: string;
      toolName: string;
      content: ContentBlock[];
      isError: boolean;
      details?: { diff?: string };
      view?: McpAppViewReference;
      timestamp: number;
    };

export type HistoryViewMode = "simple" | "full";

// Discord context types for runAgent()
export type ChannelConversationType =
  | "direct_message"
  | "group_direct_message"
  | "channel_message"
  | "thread_reply";

export type ChannelContextMetadata = {
  channel: "discord" | "slack" | "telegram" | "irc" | "mattermost";
  place: string;
  conversationType: ChannelConversationType;
  sender: string;
  conversationId?: string;
};

export type DiscordContextBlock =
  | {
      type: "metadata";
      channel: "discord";
      place: string;
      conversationType: ChannelConversationType;
      sender: string;
    }
  | { type: "channel_topic"; topic: string }
  | { type: "channel_name"; name: string }
  | { type: "thread_name"; name: string }
  | {
      type: "thread_starter";
      author: string;
      content: string;
      timestamp: number;
    }
  | {
      type: "history";
      messages: Array<{ author: string; content: string; timestamp: number }>;
    }
  | {
      type: "reaction";
      emoji: string;
      user: string;
      messageId: string;
      action: "add" | "remove";
    };

export type DiscordContext = {
  kind: "discord";
  blocks: DiscordContextBlock[];
};

export type SlackContextBlock =
  | {
      type: "metadata";
      channel: "slack";
      place: string;
      conversationType: ChannelConversationType;
      sender: string;
      conversationId?: string;
    }
  | { type: "channel_topic"; topic: string }
  | { type: "channel_name"; name: string }
  | { type: "thread_name"; name: string }
  | {
      type: "thread_starter";
      author: string;
      content: string;
      timestamp: number;
    }
  | { type: "proactive_dm_notes"; notes: string[] }
  | { type: "sender_identity"; unpaired: true }
  | {
      type: "history";
      messages: Array<{ author: string; content: string; timestamp: number }>;
    }
  | {
      type: "reaction";
      emoji: string;
      user: string;
      messageId: string;
      action: "add" | "remove";
    };

export type SlackContext = {
  kind: "slack";
  blocks: SlackContextBlock[];
};

export type TelegramContextBlock =
  | {
      type: "metadata";
      channel: "telegram";
      place: string;
      conversationType: ChannelConversationType;
      sender: string;
    }
  | {
      type: "history";
      messages: Array<{ author: string; content: string; timestamp: number }>;
    };

export type TelegramContext = {
  kind: "telegram";
  blocks: TelegramContextBlock[];
};

export type IrcContext = {
  kind: "irc";
  blocks: Array<
    | {
        type: "metadata";
        channel: "irc";
        place: string;
        conversationType: ChannelConversationType;
        sender: string;
      }
    | {
        type: "history";
        messages: Array<{ author: string; content: string; timestamp: number }>;
      }
  >;
};

export type MattermostContextBlock =
  | {
      type: "metadata";
      channel: "mattermost";
      place: string;
      conversationType: ChannelConversationType;
      sender: string;
      conversationId?: string;
    }
  | { type: "channel_topic"; topic: string }
  | { type: "channel_name"; name: string }
  | {
      type: "thread_starter";
      author: string;
      content: string;
      timestamp: number;
    }
  | {
      type: "history";
      messages: Array<{ author: string; content: string; timestamp: number }>;
    };

export type MattermostContext = {
  kind: "mattermost";
  blocks: MattermostContextBlock[];
};

export type UserContext = {
  kind: "web";
  name?: string;
};

export type AgentContext = (
  | DiscordContext
  | SlackContext
  | TelegramContext
  | IrcContext
  | MattermostContext
  | UserContext
) & { project?: { id?: string; instructions: string; filesPath?: string; files?: string; references?: string; notes?: string; sessionHistory?: boolean } };

const ContextHistoryBlockSchema = z.object({
  type: z.literal("history"),
  messages: z.array(
    z.object({
      author: z.string(),
      content: z.string(),
      timestamp: z.number(),
    })
  ),
});

const ContextMetadataBlockSchema = z.object({
  type: z.literal("metadata"),
  channel: z.enum(["discord", "slack", "telegram", "irc", "mattermost"]),
  place: z.string(),
  conversationType: z.enum([
    "direct_message",
    "group_direct_message",
    "channel_message",
    "thread_reply",
  ]),
  sender: z.string(),
  conversationId: z.string().optional(),
});

const RichContextBlockSchema = z.union([
  ContextMetadataBlockSchema,
  ContextHistoryBlockSchema,
  z.object({ type: z.literal("channel_topic"), topic: z.string() }),
  z.object({ type: z.literal("channel_name"), name: z.string() }),
  z.object({ type: z.literal("thread_name"), name: z.string() }),
  z.object({
    type: z.literal("thread_starter"),
    author: z.string(),
    content: z.string(),
    timestamp: z.number(),
  }),
  z.object({
    type: z.literal("proactive_dm_notes"),
    notes: z.array(z.string()),
  }),
  z.object({ type: z.literal("sender_identity"), unpaired: z.literal(true) }),
  z.object({
    type: z.literal("reaction"),
    emoji: z.string(),
    user: z.string(),
    messageId: z.string(),
    action: z.enum(["add", "remove"]),
  }),
]);

export const AgentContextSchema: z.ZodType<AgentContext> = z.discriminatedUnion(
  "kind",
  [
    z.object({
      kind: z.literal("discord"),
      blocks: z.array(RichContextBlockSchema),
    }),
    z.object({
      kind: z.literal("slack"),
      blocks: z.array(RichContextBlockSchema),
    }),
    z.object({
      kind: z.literal("telegram"),
      blocks: z.array(
        z.union([ContextMetadataBlockSchema, ContextHistoryBlockSchema])
      ),
    }),
    z.object({
      kind: z.literal("irc"),
      blocks: z.array(
        z.union([ContextMetadataBlockSchema, ContextHistoryBlockSchema])
      ),
    }),
    z.object({
      kind: z.literal("mattermost"),
      blocks: z.array(RichContextBlockSchema),
    }),
    z.object({ kind: z.literal("web"), name: z.string().optional() }),
  ]
).and(z.object({ project: z.object({ id: z.string().optional(), instructions: z.string(), filesPath: z.string().optional(), files: z.string().optional(), references: z.string().optional(), notes: z.string().optional() }).optional() })) as z.ZodType<AgentContext>;

export const HistoryEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("system_prompt"),
    text: z.string(),
    timestamp: z.number(),
  }),
  z.object({
    type: z.literal("user"),
    text: z.string(),
    attachments: z.array(FileAttachmentSchema).optional(),
    timestamp: z.number(),
  }),
  z.object({
    type: z.literal("assistant_text"),
    text: z.string(),
    timestamp: z.number(),
  }),
  z.object({
    type: z.literal("assistant_thinking"),
    text: z.string(),
    timestamp: z.number(),
  }),
  z.object({
    type: z.literal("assistant_file"),
    fileId: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
    direction: z.enum(["inbound", "outbound"]),
    timestamp: z.number(),
  }),
  z.object({
    type: z.literal("tool_call"),
    id: z.string(),
    parentToolCallId: z.string().optional(),
    name: z.string(),
    args: z.unknown(),
    timestamp: z.number(),
    view: McpAppViewSchema.optional(),
  }),
  z.object({
    type: z.literal("tool_result"),
    id: z.string(),
    parentToolCallId: z.string().optional(),
    name: z.string(),
    content: z.string(),
    isError: z.boolean(),
    details: z.object({ diff: z.string().optional() }).optional(),
    timestamp: z.number(),
    view: McpAppViewReferenceSchema.optional(),
  }),
  z.object({ type: z.literal("turn_end"), timestamp: z.number() }),
  z.object({
    type: z.literal("meta"),
    provider: z.string().optional(),
    model: z.string().optional(),
    api: z.string().optional(),
    usage: ModelUsageSchema.optional(),
    stopReason: z.string().optional(),
    failure: z.object({ kind: RunFailureKindSchema }).optional(),
    timestamp: z.number(),
  }),
  z.object({
    type: z.literal("system_context"),
    context: AgentContextSchema,
    rendered: z.string(),
    timestamp: z.number(),
  }),
]);
export type HistoryEvent = z.infer<typeof HistoryEventSchema>;

export const ContainerFileOutputRequestSchema = z.object({
  type: z.literal("file_output"),
  path: z.string(),
  title: z.string().max(200).optional(),
  filename: z.string().optional(),
  mimeType: z.string().optional(),
  size: z.number().optional(),
});
export type ContainerFileOutputRequest = z.infer<
  typeof ContainerFileOutputRequestSchema
>;

export const ContainerRunnerProtocolEventSchema = z.discriminatedUnion("type", [
  ...HistoryEventSchema.options,
  ContainerFileOutputRequestSchema,
  z.object({
    type: z.literal("quota"),
    provider: z.literal("anthropic"),
    windows: z.array(QuotaWindowSchema),
    observedAt: z.number().finite().nonnegative(),
  }).strict(),
  z.object({
    type: z.literal("retry"),
    attempt: z.number().int().positive(),
    delaySeconds: z.number().nonnegative(),
    message: z.string(),
  }),
]);
export type ContainerRunnerProtocolEvent = z.infer<
  typeof ContainerRunnerProtocolEventSchema
>;

export const ContainerExtensionToolSchema = z.object({
  extensionId: z.string(),
  extensionDescription: z.string().optional(),
  name: z.string(),
  canonicalName: z.string().optional(),
  description: z.string(),
  namespace: ToolNamespaceSchema.optional(),
  parameters: z.record(z.unknown()),
  outputSchema: z.record(z.unknown()).optional(),
});
export type ContainerExtensionTool = z.infer<
  typeof ContainerExtensionToolSchema
>;

export const ContainerSystemFileSchema = z.object({
  path: z.string(),
  content: z.string(),
});
export type ContainerSystemFile = z.infer<typeof ContainerSystemFileSchema>;

export const ContainerInputSchema = z.object({
  agentId: z.string(),
  codemode: z.boolean().optional(),
  codemodeLimits: CodemodeLimitsSchema.optional(),
  toolDeferral: ToolDeferralConfigSchema.required().optional(),
  sessionId: z.string(),
  // Optional for back-compat with containers launched before per-run IPC
  // namespaces existed.
  runId: z.string().optional(),
  userId: z.string().optional(),
  actorUserId: z.string().optional(),
  actorKind: z.enum(["user", "service", "local", "eval"]).optional(),
  message: z.string(),
  attachments: z.array(FileAttachmentSchema).optional(),
  imageInputSupported: z.boolean().optional(),
  workspaceDir: z.string(),
  managedSkillsDir: z.string().optional(),
  disabledWorkspaceSkills: z.array(z.string()).optional(),
  sessionDir: z.string(),
  ipcDir: z.string(),
  gatewayUrl: z.string(),
  // When set, gateway calls go through this Unix socket instead of the
  // network; gatewayUrl then only supplies the path.
  gatewaySocketPath: z.string().optional(),
  agentToken: z.string(),
  // Gateway-clock deadline, shared by retries and queued follow-ups.
  turnDeadlineAt: z.number().finite().optional(),
  thinkLevel: ThinkLevelSchema.optional(),
  context: AgentContextSchema.optional(),
  systemFiles: z.array(ContainerSystemFileSchema).optional(),
  extensionSystemPrompts: z.array(z.string()).optional(),
  extensionTools: z.array(ContainerExtensionToolSchema).optional(),
  retry: z
    .object({
      maxAttempts: z.number().int().positive(),
      baseDelaySeconds: z.number().positive(),
    })
    .optional(),
  onecli: z
    .object({
      enabled: z.boolean(),
      url: z.string(),
      caPath: z.string().optional(),
    })
    .optional(),
  oauthTokens: z
    .record(
      z.string(),
      z.object({ accessToken: z.string(), expiresAt: z.number() })
    )
    .optional(),
  sdkConfig: z.object({
    sdk: SdkIdSchema,
    model: AgentModelConfigSchema,
    fallbackModel: RequiredModelConfigSchema.optional(),
  }),
});
export type ContainerInput = z.infer<typeof ContainerInputSchema>;

// Queued follow-up message written into a run's IPC namespace. The identity
// fields let the container reject anything that was not addressed to it.
export const ContainerDeliveryEnvelopeSchema = z.object({
  message: z.string(),
  timestamp: z.number(),
  agentId: z.string(),
  sessionId: z.string(),
  runId: z.string(),
  source: z.string().optional(),
  slack: z
    .object({
      channel: z.string().optional(),
      threadTs: z.string().optional(),
      eventId: z.string().optional(),
    })
    .optional(),
});
export type ContainerDeliveryEnvelope = z.infer<
  typeof ContainerDeliveryEnvelopeSchema
>;

export type ContainerDeliveryContext = Pick<
  ContainerDeliveryEnvelope,
  "source" | "slack"
>;

export const ContainerOutputSchema = z.object({
  text: z.string(),
  aborted: z.boolean().optional(),
  history: z.array(HistoryEventSchema).optional(),
  error: z.string().optional(),
});
export type ContainerOutput = z.infer<typeof ContainerOutputSchema>;

// Heartbeat event payload (for event emission)
export const HeartbeatStatusSchema = z.enum([
  "sent",
  "ok-empty",
  "ok-token",
  "skipped",
  "failed",
]);
export type HeartbeatStatus = z.infer<typeof HeartbeatStatusSchema>;

export type HeartbeatEventPayload = {
  ts: number;
  agentId: string;
  status: HeartbeatStatus;
  to?: string; // Discord channel ID
  preview?: string; // First 200 chars of alert
  alertText?: string; // Full alert text (for delivery)
  durationMs?: number;
  reason?: string; // Why it skipped/failed
};

// Taskboard types
export type TodoItem = {
  id: string;
  title: string;
  status: "todo";
  created?: string;
  due?: string;
  path: string;
};

export type ProjectItem = {
  id: string;
  title: string;
  status: "todo" | "doing";
  created?: string;
  due?: string;
  project?: string;
  path: string;
  companions: string[];
};

export type TaskboardResponse = {
  todos: {
    todo: TodoItem[];
    doing: TodoItem[];
  };
  projects: {
    todo: ProjectItem[];
    doing: ProjectItem[];
  };
};

export type TaskboardItemResponse = {
  id: string;
  title: string;
  content: string;
  frontmatter: Record<string, unknown>;
  companions: string[];
};

// Attachment upload types
export type UploadedAttachment = {
  originalName: string;
  savedName: string;
  path: string;
  isImage: boolean;
};

export const UploadAttachmentResponseSchema = z.array(
  z.object({
    originalName: z.string(),
    savedName: z.string(),
    path: z.string(),
    isImage: z.boolean(),
  })
);
export type UploadAttachmentResponse = z.infer<
  typeof UploadAttachmentResponseSchema
>;
