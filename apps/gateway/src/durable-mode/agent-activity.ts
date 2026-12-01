import { Hono, type Context } from "hono";
import { z } from "zod";
import { getAgent } from "../config/index.js";
import { addGatewaySuffix, isSupportedRemoteAgentId } from "../relay/agent-id.js";
import { fetchRemote, fetchRemoteJson } from "../relay/remote.js";
import { getLinkedGateways, isTrustedRequest, resolveRemoteAgent } from "../relay/state.js";
import type { RemoteGateway } from "../relay/store.js";
import type { DurableWeb } from "../durable/web.js";
import { agentFocusSchema, agentFocusState } from "./agent-focus-store.js";
import { agentReadSchema, agentReadState, agentSeenAt } from "./agent-read-store.js";
import { writeLinkedSetting } from "./linked-sync.js";
import { durableAgentEligible, durableModeEnabledFor, durableModeFor } from "./resolve.js";

const agentFocusPath = "/me/agent-focus";
const linkedFocusPath = "/api" + agentFocusPath;
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);

const conversationRepliesSchema = z.object({ main: timestamp, threads: z.record(z.string(), timestamp) });
type ConversationReplies = z.infer<typeof conversationRepliesSchema>;
const linkedFocusSchema = z.object({ thread: z.string().min(1).nullable(), replies: conversationRepliesSchema });

function openSavedThread(replies: ConversationReplies, savedThread: string | null) {
  return savedThread !== null && Object.hasOwn(replies.threads, savedThread) ? savedThread : null;
}

function selectFocus(replies: ConversationReplies, seenAt: number, savedThread: string | null) {
  let newestAt = Math.max(seenAt, replies.main);
  let newestThread: string | null = null;
  for (const [thread, at] of Object.entries(replies.threads)) {
    if (at > newestAt) {
      newestAt = at;
      newestThread = thread;
    }
  }
  return newestAt > seenAt ? newestThread : openSavedThread(replies, savedThread);
}

async function readLinkedFocus(gateway: RemoteGateway, agentId: string) {
  try {
    const query = new URLSearchParams({ agentId, local: "1" });
    const response = await fetchRemote(gateway, linkedFocusPath + "?" + query, { signal: AbortSignal.timeout(1_500) });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    return linkedFocusSchema.safeParse(await response.json()).data;
  } catch {
    return undefined;
  }
}

const activitySchema = z.object({
  running: z.boolean(),
  lastResponseAt: timestamp,
  settledResponseAt: timestamp.optional(),
  replies: z.object({ main: timestamp, threads: z.record(z.string(), timestamp) }).optional(),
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
  async function lastFocus(c: Context, userId: string | undefined) {
    const none = { agentId: null, thread: null };
    if (!await durableModeEnabledFor(userId)) return none;
    const saved = Object.entries(await agentFocusState(deps.dataDir, userId))
      .flatMap(([id, tab]) => tab.at === undefined ? [] : [{ id, thread: tab.thread, at: tab.at }])
      .sort((a, b) => b.at - a.at);
    const web = (c.env as { durableWeb: DurableWeb }).durableWeb;
    const trusted = isTrustedRequest(c.req.header("origin"), c.req.header("x-forwarded-for"));
    let visible: string[] | undefined;
    for (const { id, thread } of saved) {
      const agent = getAgent(id);
      if (agent) {
        visible ??= await deps.getVisibleAgentIds(c);
        if (!visible.includes(id) || !await durableModeFor(userId, agent)) continue;
        const replies = await web.conversationReplies(agent, userId ?? "local");
        if (replies) return { agentId: id, thread: openSavedThread(replies, thread) };
        continue;
      }
      if (!trusted) continue;
      const gateways = getLinkedGateways();
      const remote = resolveRemoteAgent(id, gateways);
      const gateway = gateways.find(({ name }) => name === remote.gateway);
      if (!gateway) continue;
      const linked = await readLinkedFocus(gateway, remote.agentId);
      if (linked) return { agentId: id, thread: openSavedThread(linked.replies, linked.thread) };
    }
    return none;
  }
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
    const agents = Object.fromEntries([...entries, ...remote].flatMap(([id, activity]) => {
      if (!activity) return [];
      const settled = "settledResponseAt" in activity ? activity.settledResponseAt : undefined;
      const readableAt = settled ?? (activity.running ? 0 : activity.lastResponseAt);
      return [[id, { ...activity, unread: readableAt > agentSeenAt(read, id) }]];
    }));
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
  routes.on(["GET", "PUT"], agentFocusPath, async (c) => {
    const userId = await deps.getUserId(c);
    if (deps.isMultiUser() && (!userId || userId === "local")) return c.json({ error: "Unauthorized" }, 401);

    const saving = c.req.method === "PUT";
    const focus = saving ? agentFocusSchema.safeParse(await c.req.json().catch(() => null)).data : undefined;
    const agentId = saving ? focus?.agentId : c.req.query("agentId");
    if (!agentId && !saving) return c.json(await lastFocus(c, userId));
    if (!agentId) return c.json({ error: saving ? "agentId and thread are required" : "agentId is required" }, 400);

    const agent = getAgent(agentId);
    const origin = c.req.header("origin");
    const trusted = isTrustedRequest(origin, c.req.header("x-forwarded-for"));
    if (!agent) {
      const gateways = trusted ? getLinkedGateways() : [];
      const remote = resolveRemoteAgent(agentId, gateways);
      const gateway = gateways.find(({ name }) => name === remote.gateway);
      if (!gateway) return c.json({ error: "Agent not found" }, 404);
      if (!focus) {
        const linked = await readLinkedFocus(gateway, remote.agentId);
        if (!linked) return c.json({ thread: null });
        const read = await agentReadState(deps.dataDir, userId);
        return c.json({ thread: selectFocus(linked.replies, agentSeenAt(read, agentId), linked.thread) });
      }
      try {
        await writeLinkedSetting(gateway, linkedFocusPath, { ...focus, agentId: remote.agentId }, AbortSignal.timeout(3_000));
        await agentFocusState(deps.dataDir, userId, focus);
        return c.json({ ok: true });
      } catch {
        return c.json({ error: "Could not save linked agent focus" }, 502);
      }
    }
    if (!await durableModeFor(userId, agent) || !(await deps.getVisibleAgentIds(c)).includes(agentId)) {
      return c.json({ error: "Agent not found" }, 404);
    }
    if (focus) {
      await agentFocusState(deps.dataDir, userId, focus);
      return c.json({ ok: true });
    }

    const { durableWeb: web, multiUserBearerVerified } = c.env as {
      durableWeb: DurableWeb;
      multiUserBearerVerified?: boolean;
    };
    // A reverse proxy adds the device's address even to an authenticated relay call.
    const linkedBearer = multiUserBearerVerified === true && origin === undefined &&
      c.req.header("sec-fetch-site") === undefined && !c.req.header("cookie");
    const shareReplies = c.req.query("local") === "1" && (trusted || linkedBearer);
    const read = shareReplies ? undefined : await agentReadState(deps.dataDir, userId);
    const replies = await web.conversationReplies(agent, userId ?? "local");
    if (!replies) return c.json({ error: "Agent not found" }, 404);
    const saved = await agentFocusState(deps.dataDir, userId);
    const thread = Object.hasOwn(saved, agentId) ? saved[agentId].thread : null;
    if (!read) return c.json({ thread: openSavedThread(replies, thread), replies });
    return c.json({ thread: selectFocus(replies, agentSeenAt(read, agentId), thread) });
  });
  return routes;
}
