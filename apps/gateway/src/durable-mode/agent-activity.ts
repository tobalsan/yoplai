import { Hono, type Context } from "hono";
import { z } from "zod";
import { getAgent } from "../config/index.js";
import { addGatewaySuffix, isSupportedRemoteAgentId } from "../relay/agent-id.js";
import { fetchRemoteJson } from "../relay/remote.js";
import { getLinkedGateways, isTrustedRequest } from "../relay/state.js";
import type { DurableWeb } from "../durable/web.js";
import { agentFocusSchema, agentFocusState } from "./agent-focus-store.js";
import { agentReadSchema, agentReadState, agentSeenAt } from "./agent-read-store.js";
import { durableAgentEligible, durableModeEnabledFor, durableModeFor } from "./resolve.js";

const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);

const activitySchema = z.object({
  running: z.boolean(),
  lastResponseAt: timestamp,
  excerpt: z.string(),
  workingThread: z.string().optional(),
  threadReply: z.object({ thread: z.string(), text: z.string(), at: timestamp }).optional(),
  lastMessageAt: timestamp.optional(),
  ownExcerpt: z.literal(true).optional(),
});

async function remoteActivity() {
  const linked = await Promise.all(getLinkedGateways().map(async (gateway) => ({
    name: gateway.name,
    body: await fetchRemoteJson<{ agents?: Record<string, unknown> }>(gateway, "/api/me/agent-activity?local=1"),
  })));
  const entries: [string, z.infer<typeof activitySchema>][] = [];
  for (const { name, body } of linked) {
    for (const [id, entry] of Object.entries(body?.agents ?? {})) {
      if (!isSupportedRemoteAgentId(id)) continue;
      const qualified = addGatewaySuffix(id, name);
      if (getAgent(qualified)) continue;
      const parsed = activitySchema.safeParse(entry);
      if (parsed.success) entries.push([qualified, parsed.data]);
    }
  }
  return entries;
}

export function createAgentActivityRoutes(deps: {
  dataDir: string;
  getUserId(c: Context): Promise<string | undefined>;
  isMultiUser(): boolean;
  getVisibleAgentIds(c: Context): Promise<string[]>;
}): Hono {
  const routes = new Hono();
  routes.get("/me/agent-activity", async (c) => {
    const userId = await deps.getUserId(c);
    if (deps.isMultiUser() && (!userId || userId === "local")) return c.json({ error: "Unauthorized" }, 401);
    if (!await durableModeEnabledFor(userId)) return c.json({ agents: {} });
    const read = await agentReadState(deps.dataDir, userId);
    const web = (c.env as { durableWeb: DurableWeb }).durableWeb;
    const local = (await deps.getVisibleAgentIds(c)).map(getAgent).filter(durableAgentEligible);
    const trusted = isTrustedRequest(c.req.header("origin"), c.req.header("x-forwarded-for"));
    const [entries, remote] = await Promise.all([
      Promise.all(local.map(async (agent) => [agent.id, await web.activity(agent, userId ?? "local")] as const)),
      trusted && c.req.query("local") !== "1" ? remoteActivity() : [],
    ]);
    const agents = Object.fromEntries([...entries, ...remote].flatMap(([id, activity]) => activity ? [[id, {
      ...activity,
      unread: !activity.running && activity.lastResponseAt > agentSeenAt(read, id),
    }]] : []));
    return c.json({ agents });
  });
  routes.put("/me/agent-read", async (c) => {
    const userId = await deps.getUserId(c);
    if (deps.isMultiUser() && (!userId || userId === "local")) return c.json({ error: "Unauthorized" }, 401);
    const body = agentReadSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "agentId and seenAt are required" }, 400);
    await agentReadState(deps.dataDir, userId, body.data);
    return c.json({ ok: true });
  });
  routes.on(["GET", "PUT"], "/me/agent-focus", async (c) => {
    const userId = await deps.getUserId(c);
    if (deps.isMultiUser() && (!userId || userId === "local")) return c.json({ error: "Unauthorized" }, 401);

    const saving = c.req.method === "PUT";
    const focus = saving ? agentFocusSchema.safeParse(await c.req.json().catch(() => null)).data : undefined;
    const agentId = saving ? focus?.agentId : c.req.query("agentId");
    if (!agentId) return c.json({ error: saving ? "agentId and thread are required" : "agentId is required" }, 400);

    const agent = getAgent(agentId);
    if (!agent || !await durableModeFor(userId, agent) || !(await deps.getVisibleAgentIds(c)).includes(agentId)) {
      return c.json({ error: "Agent not found" }, 404);
    }
    if (focus) {
      await agentFocusState(deps.dataDir, userId, focus);
      return c.json({ ok: true });
    }

    const web = (c.env as { durableWeb: DurableWeb }).durableWeb;
    const read = await agentReadState(deps.dataDir, userId);
    const replies = await web.conversationReplies(agent, userId ?? "local");
    if (!replies) return c.json({ error: "Agent not found" }, 404);
    const seenAt = agentSeenAt(read, agentId);
    let newestAt = Math.max(seenAt, replies.main);
    let newestThread: string | null = null;
    for (const [thread, at] of Object.entries(replies.threads)) {
      if (at > newestAt) {
        newestAt = at;
        newestThread = thread;
      }
    }
    if (newestAt > seenAt) return c.json({ thread: newestThread });

    const saved = await agentFocusState(deps.dataDir, userId);
    const thread = Object.hasOwn(saved, agentId) ? saved[agentId].thread : null;
    return c.json({ thread: thread !== null && Object.hasOwn(replies.threads, thread) ? thread : null });
  });
  return routes;
}
