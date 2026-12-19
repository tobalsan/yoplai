import type { ExtensionAgentTool, ExtensionAgentToolContext, ExtensionContext, WebhookAdminRequest } from "@mage/shared";

// Sources where a person types the message that starts the turn.
const HUMAN_SOURCES = new Set(["web", "telegram", "discord", "slack", "mattermost", "irc"]);

/** Only a person's chat turn may change webhooks: not a webhook, job, heartbeat, agent, compaction, extension input or subagent report. */
function refusal(context: ExtensionAgentToolContext): string | undefined {
  const run = context.run;
  const human =
    HUMAN_SOURCES.has(run?.source ?? "") &&
    run?.sender?.kind !== "agent" &&
    !run?.background &&
    !run?.nonHumanInput &&
    !context.sessionId?.startsWith("compact:");
  if (!human) return "Webhooks can only be changed in a chat turn a person started. Ask the user to do it on the agent's Webhooks page.";
  if (context.config.extensions?.multiUser?.enabled === true && !context.userId) {
    return "Webhooks can only be changed by a signed-in user.";
  }
  return undefined;
}

const verificationSchema = {
  type: ["object", "null"],
  properties: {
    location: { type: "string", enum: ["header", "payload"] },
    fieldName: { type: "string" },
  },
  required: ["location", "fieldName"],
  additionalProperties: false,
  description:
    "Setup check: a request carrying this header or payload field gets the setup answer (Notion, Zendesk) and does not start a run. null clears it.",
};

const SIGNING_SECRET_HELP =
  "Optional HMAC signing secret from the sending service. When set, deliveries require a valid GitHub, Notion or Zendesk signature " +
  "(recognised by the webhook name or the signature header). It is stored on the gateway and never shown again. " +
  "The arguments of this call are recorded in the conversation: suggest the user sets the secret on the agent's Webhooks page instead.";

function fields(multiUser: boolean, create: boolean): Record<string, unknown> {
  return {
    name: {
      type: "string",
      description: create
        ? "Webhook name: letters, digits, - and _ (up to 64). It becomes part of the URL and can't be changed later."
        : "Name of the webhook to change.",
    },
    prompt: {
      type: "string",
      description: "What the agent does with each call. $WEBHOOK_PAYLOAD inserts the request body. Or a path to a .md or .txt file in the agent workspace.",
    },
    ...(multiUser ? {
      credentialMode: {
        type: "string",
        enum: ["owner", "team"],
        description: "team (default): uses the team's connections and requires agent management permission. owner: uses the requester's personal connections and only they can change it.",
      },
    } : {}),
    langfuseTracing: { type: "boolean", description: "Trace runs in Langfuse (default true)." },
    maxPayloadSize: { type: "integer", minimum: 1, description: "Largest accepted request body in bytes (default 1048576)." },
    verification: verificationSchema,
    signingSecret: { type: "string", description: create ? SIGNING_SECRET_HELP : `${SIGNING_SECRET_HELP} An empty string removes it.` },
  };
}

const APPROVAL_NOTE =
  "The webhook is saved off and waiting for approval. Ask a user to review it and turn it on on the agent's Webhooks page; until then its URL answers 404.";

export function webhookAgentTools(getHost: () => ExtensionContext | undefined, multiUser: boolean): ExtensionAgentTool[] {
  async function run(context: ExtensionAgentToolContext, request: WebhookAdminRequest, shape: (result: unknown) => Record<string, unknown>) {
    const refused = refusal(context);
    if (refused) return { ok: false, error: refused };
    const manage = getHost()?.manageAgentWebhooks;
    if (!manage) return { ok: false, error: "Webhooks are not available on this gateway." };
    try {
      const { reportConversationRef: conversation, source } = context.run ?? {};
      return { ok: true, ...shape(await manage(context.agent.id, { userId: context.userId, conversation, source }, request)) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const nameOnly = {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
    additionalProperties: false,
  };
  const nameOf = (args: unknown) => String((args as { name?: unknown } | null)?.name ?? "");
  const withoutName = (args: unknown) =>
    Object.fromEntries(Object.entries((args ?? {}) as Record<string, unknown>).filter(([key]) => key !== "name"));
  return [
    {
      name: "webhooks.list",
      description: "List this agent's webhooks. Full URLs and settings are shown only for your own or Team webhooks you may manage. Signing secrets are never returned.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: (_args, context) => run(context, { action: "list" }, (webhooks) => ({ webhooks })),
    },
    {
      name: "webhooks.create",
      description:
        "Create a webhook for this agent: a private URL whose every call starts a run with the prompt. " +
        "It is saved off and waits for a person to turn it on on the agent's Webhooks page; no tool can turn it on. " +
        "The result has the full URL (URL secret included) to give to the user or the sending service.",
      parameters: { type: "object", properties: fields(multiUser, true), required: ["name", "prompt"], additionalProperties: false },
      execute: (args, context) => run(context, { action: "create", input: args }, (webhook) => ({ webhook, note: APPROVAL_NOTE })),
    },
    {
      name: "webhooks.update",
      description: "Change a webhook's prompt, credentials, tracing, size limit, setup check or signing secret. Only a person can turn a webhook on or off.",
      parameters: { type: "object", properties: fields(multiUser, false), required: ["name"], additionalProperties: false },
      execute: (args, context) => run(context, { action: "update", name: nameOf(args), patch: withoutName(args) }, (webhook) => ({ webhook })),
    },
    {
      name: "webhooks.delete",
      description: "Delete a webhook. Calls to its URL fail from now on. This can't be undone.",
      parameters: nameOnly,
      execute: (args, context) => run(context, { action: "delete", name: nameOf(args) }, () => ({})),
    },
    {
      name: "webhooks.rotate_secret",
      description: "Regenerate a webhook's URL. The old URL stops working at once; the result has the new URL to paste into the sending service.",
      parameters: nameOnly,
      execute: (args, context) => run(context, { action: "rotate", name: nameOf(args) }, (webhook) => ({ webhook })),
    },
  ];
}
