import { Hono, type Context } from "hono";
import { z } from "zod";
import { getAgent } from "../config/index.js";
import { addGatewaySuffix, isSupportedRemoteAgentId } from "../relay/agent-id.js";
import { fetchRemoteJson } from "../relay/remote.js";
import { getLinkedGateways, isTrustedRequest } from "../relay/state.js";
import type { DurableWeb } from "../durable/web.js";
import { agentReadSchema, agentReadState } from "./agent-read-store.js";
import { durableAgentEligible, durableModeEnabledFor } from "./resolve.js";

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
      unread: !activity.running && activity.lastResponseAt > Math.max(Object.hasOwn(read.seenAt, id) ? read.seenAt[id] : 0, read.baselineAt),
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
  return routes;
}
