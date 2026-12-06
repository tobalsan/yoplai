import { readAgentChannelConfig } from "./config.js";
import { durableChannelCommandReply, getSurfaceLinkService, parseDurableChannelCommand, registerSurfaceIdentityProvider } from "@yoplai/shared";
import type {
  AgentConfig,
  ChannelOwnerResolver,
  ChannelHistoryReader,
  ChannelPlaceVerifier,
  ChannelParticipants,
  ChannelVerifier,
  MattermostComponentConfig,
} from "@yoplai/shared";
import {
  MattermostRestClient,
  MattermostApiError,
  type FetchLike,
  type MattermostPost,
} from "./client.js";
import { readChannelHistory, verifyChannel } from "./channel-access.js";
import { getMattermostContext } from "./context.js";
import {
  handleMattermostPost,
  isBotPost,
  mentionsBot,
  processPost,
  stripBotMention,
  type BotIdentity,
  type InboundPost,
  type MattermostRoute,
  type MattermostTurnDeps,
} from "./handlers/message.js";
import { withThreadBindings } from "./thread-session-bindings.js";
import { trackDurableTurn } from "./utils/status-reaction.js";
import { RecentIds } from "./utils/dedupe.js";
import { matchesUserAllowlist } from "./utils/allowlist.js";
import {
  MattermostSocket,
  type MattermostSocketEvent,
  type SocketFactory,
} from "./websocket.js";

export type MattermostBot = {
  /** "mattermost" for the shared bot, the agent ID for a per-agent bot. */
  agentId: string;
  rest: MattermostRestClient;
  /** Known once started. */
  identity: () => BotIdentity | undefined;
  resolveDmOwner: ChannelOwnerResolver;
  verifyChannel: ChannelVerifier;
  verifyPlace: ChannelPlaceVerifier;
  participants: ChannelParticipants;
  readChannelHistory: ChannelHistoryReader;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  /** Feed one WebSocket event (exposed for tests). */
  handleEvent: (event: MattermostSocketEvent) => Promise<void>;
};

type RouteSettings = Pick<
  MattermostRoute,
  "acknowledgeMessages" | "attachmentsEnabled" | "allowBots"
>;

/** Resolves the route of a post, or null when the bot must ignore it. */
type RouteResolver = (
  post: MattermostPost,
  channelType: string
) => MattermostRoute | null;

export type CreateBotOptions = {
  fetch?: FetchLike;
  createSocket?: SocketFactory;
  /** Longest gap re-read over REST after a reconnect without resume. */
  maxCatchUpMs?: number;
};

const DEFAULT_MAX_CATCH_UP_MS = 10 * 60 * 1000;

function settingsFrom(
  config: Pick<
    MattermostComponentConfig,
    "acknowledgeMessages" | "attachmentsEnabled" | "allowBots"
  >
): RouteSettings {
  return {
    acknowledgeMessages: config.acknowledgeMessages !== false,
    attachmentsEnabled: config.attachmentsEnabled !== false,
    allowBots: config.allowBots ?? false,
  };
}

function parseJson<T>(value: unknown): T | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

/** Unpack a `posted` event; anything else (or a malformed one) gives null. */
export function toInboundPost(
  event: MattermostSocketEvent
): InboundPost | null {
  if (event.event !== "posted" || !event.data) return null;
  const post = parseJson<MattermostPost>(event.data.post);
  if (!post?.id || !post.channel_id) return null;
  return {
    post,
    channelType: String(event.data.channel_type ?? ""),
    channelDisplayName:
      typeof event.data.channel_display_name === "string"
        ? event.data.channel_display_name
        : undefined,
    senderName:
      typeof event.data.sender_name === "string"
        ? event.data.sender_name
        : undefined,
    mentions: parseJson<string[]>(event.data.mentions) ?? [],
    externallyShared: event.data.channel_shared === true || !!post.remote_id,
  };
}

function createBot(params: {
  id: string;
  botKey: string;
  url: string;
  token: string;
  resolveRoute: RouteResolver;
  dmFor: (agentId: string) => { enabled?: boolean; allowFrom?: string[] } | undefined;
  /** Configured channels re-read after a gap. */
  watchedChannels: () => string[];
  options?: CreateBotOptions;
}): MattermostBot {
  const logPrefix = `[mattermost:${params.id}]`;
  const rest = new MattermostRestClient(
    params.url,
    params.token,
    params.options?.fetch
  );
  const seen = new RecentIds();
  // Threads where a mention reached the Durable path; with threadUnlock they need no further mention.
  const mentionedThreads = new Set<string>();
  const channelTypes = new Map<string, string>();
  const userNames = new Map<string, string>();
  let identity: BotIdentity | undefined;
  let socket: MattermostSocket | undefined;
  let stopped = false;
  let unregisterIdentity: (() => void) | undefined;

  // A bound thread needs no mention when threadUnlock is on, or when the agent
  // started it (mattermost.create_thread): replies there are meant for it.
  const threadUnlocked = (
    route: MattermostRoute,
    post: MattermostPost
  ): boolean => {
    if (route.isDm || !post.root_id) return false;
    const binding = withThreadBindings(
      getMattermostContext().getDataDir(),
      (store) => store.getBinding(post.root_id!, route.agent.id)
    );
    if (!binding) return false;
    return route.threadUnlock || binding.source === "agent";
  };

  const rootIsOwnPost = async (
    route: MattermostRoute,
    rootId: string
  ): Promise<boolean> => {
    try {
      const root = await rest.getPost(rootId);
      return root.user_id === identity?.id;
    } catch {
      console.debug(`${route.logPrefix} Could not resolve thread root author`);
      return false;
    }
  };

  /** "<author>: <text>" of a channel thread's first post, for the agent's first turn there. */
  const channelThreadRoot = async (
    route: MattermostRoute,
    post: MattermostPost
  ): Promise<string | undefined> => {
    if (!post.root_id) return undefined;
    try {
      const root = await rest.getPost(post.root_id);
      const text = root.message?.trim();
      if (!text || root.channel_id !== post.channel_id) return undefined;
      let author = root.user_id === identity?.id ? route.agent.name : userNames.get(root.user_id)?.replace(/^@/, "");
      author ??= (await rest.getUser(root.user_id)).username || root.user_id;
      return `${author}: ${text}`;
    } catch {
      console.debug(`${route.logPrefix} Could not resolve thread root`);
      return undefined;
    }
  };

  const handleInbound = async (inbound: InboundPost): Promise<void> => {
    if (!identity) return;
    const { post } = inbound;
    if (post.user_id === identity.id) return;

    const ctx = getMattermostContext();
    const address = { surface: "mattermost", workspace: rest.baseUrl, channelId: post.channel_id } as const;
    const isChannel = inbound.channelType === "O" || inbound.channelType === "P";
    if (!isChannel && ctx.isChannelBound?.(address)) return;
    const route = params.resolveRoute(post, inbound.channelType);
    if (!route) return;
    const kind = isChannel ? "channel" : inbound.channelType === "G" ? "group" : undefined;
    if (route.isDm || kind) channelTypes.set(post.channel_id, inbound.channelType);

    if (!inbound.senderName) {
      const cached = userNames.get(post.user_id);
      if (cached?.startsWith("@")) {
        inbound.senderName = cached;
      } else {
        try {
          const user = await rest.getUser(post.user_id);
          if (user.username) {
            inbound.senderName = `@${user.username}`;
            userNames.set(post.user_id, inbound.senderName);
          }
        } catch {
          console.debug(`${route.logPrefix} Could not resolve sender username`);
        }
      }
    }

    if (inbound.senderName) userNames.set(post.user_id, inbound.senderName);
    if (kind) {
      const { surface, workspace: server, channelId: channel } = address;
      const gate = processPost(inbound, route, identity);
      const bound = ctx.isChannelBound?.(address);
      const externallyShared = inbound.externallyShared || !!post.remote_id;
      const ingress = { surface, server, botKey: params.botKey, channel, ...(post.root_id && { thread: post.root_id }) } as const;
      const input = {
        kind, agentId: route.agent.id, actor: { surface, server, id: post.user_id, name: inbound.senderName?.replace(/^@/, "") || post.user_id },
        route: { sink: surface, destination: { channel }, ingress },
      } as const;
      const command = parseDurableChannelCommand(stripBotMention((post.message ?? "").trim(), identity));
      if (command && ctx.submitChannelCommand && !bound && !externallyShared && !post.type && !isBotPost(post)) {
        if (!seen.claim(post.id)) return;
        try {
          const reply = durableChannelCommandReply(await ctx.submitChannelCommand({ ...input, command }));
          if (reply) {
            await rest.createPost({ channel_id: channel, message: reply, ...(post.root_id && { root_id: post.root_id }) }).catch(() => {
              ctx.logger.warn("Could not acknowledge Durable Mattermost command", { agentId: route.agent.id, channel });
            });
            return;
          }
        } catch (error) {
          seen.release(post.id);
          throw error;
        }
        seen.release(post.id);
      }
      if (gate.text !== "!pair" || isBotPost(post)) {
        if (ctx.submitChannelInput && (gate.shouldReply || gate.reason === "mention_required" || gate.reason === "empty_message")) {
          if (!bound && !seen.claim(post.id)) return;
          try {
            const threadRoot = await channelThreadRoot(route, post);
            const typed = /^![a-z]/i.test(gate.text) || !!command;
            const realMention = mentionsBot(post, inbound.mentions, identity) && !typed;
            const threadKey = post.root_id || post.id;
            const unlocked = !realMention && !typed && !bound && route.threadUnlock && !!post.root_id && !isBotPost(post) &&
              (mentionedThreads.has(threadKey) || (await rootIsOwnPost(route, post.root_id)));
            const result = await ctx.submitChannelInput({
              ...input, surface, text: gate.text, ...(threadRoot && { threadRoot }),
              mentioned: realMention || unlocked,
              message: { id: post.id, timestamp: post.create_at }, requestId: `mm:${server}:${post.id}`, externallyShared,
            });
            if (realMention && !bound && route.threadUnlock && result.status === "admitted") mentionedThreads.add(threadKey);
            if (route.acknowledgeMessages) trackDurableTurn(result, rest, identity.id, post.id);
            if (result.status !== "not_durable") return;
          } catch (error) {
            if (!bound) seen.release(post.id);
            throw error;
          }
          if (!bound) seen.release(post.id);
        }
        if (ctx.isChannelBound?.(address)) return;
      }
      if (route.sharedOnly) return;
    }

    let gate = processPost(inbound, route, identity, {
      threadUnlocked: threadUnlocked(route, post),
    });
    if (
      !gate.shouldReply &&
      gate.reason === "mention_required" &&
      route.threadUnlock &&
      !route.isDm &&
      post.root_id &&
      !isBotPost(post) &&
      !withThreadBindings(getMattermostContext().getDataDir(), (store) =>
        store.getBinding(post.root_id!, route.agent.id)
      ) &&
      (await rootIsOwnPost(route, post.root_id))
    ) {
      gate = processPost(inbound, route, identity, { threadUnlocked: true });
    }
    if (!gate.shouldReply) {
      if (gate.reason !== "author_is_bot" && gate.reason !== "own_post") {
        console.debug(`${route.logPrefix} Ignored: ${gate.reason}`);
      }
      return;
    }
    if (!seen.claim(post.id)) return;
    const deps: MattermostTurnDeps = {
      rest, bot: identity, userNames, botKey: params.botKey, releaseClaim: () => seen.release(post.id),
    };
    await handleMattermostPost(inbound, route, deps, gate.text);
  };

  const handleEvent = async (event: MattermostSocketEvent): Promise<void> => {
    const inbound = toInboundPost(event);
    if (!inbound) return;
    await handleInbound(inbound);
  };

  /**
   * After a reconnect the server could not resume, re-read the watched
   * channels since the drop. Posts already handled are skipped by `seen`; the
   * window is capped so a long outage does not answer stale questions.
   */
  const catchUp = async (disconnectedAt: number): Promise<void> => {
    const maxCatchUp = params.options?.maxCatchUpMs ?? DEFAULT_MAX_CATCH_UP_MS;
    // A few seconds of overlap: posts are deduplicated anyway.
    const since = Math.max(disconnectedAt - 5_000, Date.now() - maxCatchUp);
    const channels = new Set([...params.watchedChannels(), ...channelTypes.keys()]);
    for (const channelId of channels) {
      let posts: MattermostPost[];
      let channelType: string;
      try {
        posts = await rest.getChannelPostsSince(channelId, since);
        if (!posts.length) continue;
        channelType = channelTypes.get(channelId) ?? (getMattermostContext().submitChannelInput
          ? (await rest.getChannel(channelId, AbortSignal.timeout(5_000), { singleAttempt: true })).type
          : "O");
      } catch (err) {
        console.warn(
          `${logPrefix} Catch-up skipped for channel ${channelId}: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
      for (const post of posts) {
        if (post.delete_at || post.create_at < since) continue;
        await handleInbound({ post, channelType, mentions: [] }).catch((err) =>
          console.error(`${logPrefix} Catch-up post failed:`, err)
        );
      }
    }
  };

  const channelRoute = (channel_id: string, agentId: string, type = "O") => {
    const route = params.resolveRoute({ channel_id, id: "", user_id: "", create_at: 0, message: "" }, type);
    return route?.agent.id === agentId ? route : undefined;
  };

  return {
    agentId: params.id,
    rest,
    identity: () => identity,
    async verifyChannel({ workspace, channelId, agentId, owner, botKey }) {
      if (stopped || !identity || (botKey && botKey !== params.botKey) ||
          workspace !== rest.baseUrl || !channelRoute(channelId, agentId)) return false;
      return verifyChannel(rest, channelId, identity.id, owner);
    },
    async verifyPlace({ agentId, ingress, actor, kind, command, unpaired }) {
      if (stopped || !identity || actor.surface !== "mattermost" || ingress.surface !== "mattermost" ||
          actor.server !== rest.baseUrl || ingress.server !== rest.baseUrl || ingress.botKey !== params.botKey ||
          actor.id === identity.id) return false;
      const botId = identity.id;
      const type = kind === "dm" ? "D" : kind === "group" ? "G" : "O";
      const route = channelRoute(ingress.channel, agentId, type);
      if (!route) return false;
      const allowFrom = kind === "dm" ? route.allowFrom : command ? undefined : route.users;
      const checkPairing = kind === "dm" && unpaired;
      const multiUser = checkPairing && getMattermostContext().getConfig().extensions?.multiUser?.enabled === true;
      if (checkPairing && (multiUser ? !getSurfaceLinkService() : allowFrom?.length === 1)) return false;
      const signal = AbortSignal.timeout(5_000);
      try {
        if (allowFrom?.length && !matchesUserAllowlist({ id: actor.id }, allowFrom)) {
          const user = await rest.getUser(actor.id, signal);
          if (user.is_bot || !matchesUserAllowlist(user, allowFrom)) return false;
        }
        const channel = await rest.getChannel(ingress.channel, signal, { singleAttempt: true });
        if (channel.id !== ingress.channel || channel.shared || channel.delete_at ||
            (type === "O" ? channel.type !== "O" && channel.type !== "P" : channel.type !== type)) return false;
        if (kind === "dm") {
          const members = await rest.getChannelMembers(channel.id, signal);
          if (members.length !== 2 || !members.includes(botId) || !members.includes(actor.id)) return false;
          const links = getSurfaceLinkService();
          return !multiUser || (links !== undefined && links.resolve("mattermost", rest.baseUrl, actor.id) === undefined);
        }
        const botMember = await rest.getChannelMember(channel.id, botId, signal);
        if (botMember.channel_id !== channel.id || botMember.user_id !== botId) return false;
        if (!command) return true;
        const actorMember = await rest.getChannelMember(channel.id, actor.id, signal);
        return actorMember.channel_id === channel.id && actorMember.user_id === actor.id;
      } catch (error) {
        if (error instanceof MattermostApiError && (error.status === 403 || error.status === 404)) return false;
        throw error;
      }
    },
    async participants({ agentId, ingress }) {
      if (stopped || !identity) throw new Error("Mattermost group bot is unavailable");
      if (ingress.surface !== "mattermost" || ingress.server !== rest.baseUrl ||
          ingress.botKey !== params.botKey || !channelRoute(ingress.channel, agentId, "G")) return [];
      const signal = AbortSignal.timeout(5_000);
      const channel = await rest.getChannel(ingress.channel, signal, { singleAttempt: true });
      if (channel.id !== ingress.channel || channel.type !== "G" || channel.shared || channel.delete_at) return [];
      const members = await rest.getChannelMembers(channel.id, signal);
      if (!members.includes(identity.id)) return [];
      const links = getSurfaceLinkService();
      const multiUser = getMattermostContext().getConfig().extensions?.multiUser?.enabled === true;
      if (multiUser && !links) throw new Error("Mattermost pairing is unavailable");
      const allowFrom = params.dmFor(agentId)?.allowFrom;
      return Promise.all(members.filter((id) => id !== identity?.id).map(async (id) => {
        if (multiUser) return { id, owner: links?.resolve("mattermost", rest.baseUrl, id) };
        if (allowFrom?.length !== 1) return { id };
        const allowed = matchesUserAllowlist({ id }, allowFrom) || matchesUserAllowlist(await rest.getUser(id, signal), allowFrom);
        return { id, ...(allowed && { owner: "local" }) };
      }));
    },
    async readChannelHistory(request) {
      const { ingress, agentId } = request;
      const route = channelRoute(ingress.channel, agentId, request.kind === "group" ? "G" : "O");
      if (stopped || !identity || !route || ingress.surface !== "mattermost" ||
          ingress.server !== rest.baseUrl || ingress.botKey !== params.botKey) return { messages: [], more: false };
      return readChannelHistory(rest, request, identity.id, route.users, userNames);
    },
    async resolveDmOwner({ agentId, ingress, actor, verifyDestination }) {
      const dm = params.dmFor(agentId);
      if (stopped || !identity || !dm || dm.enabled === false || actor.surface !== "mattermost" ||
          ingress.surface !== "mattermost" || ingress.server !== rest.baseUrl ||
          actor.server !== rest.baseUrl || ingress.botKey !== params.botKey || actor.id === identity.id) return;
      const multiUser = getMattermostContext().getConfig().extensions?.multiUser?.enabled === true;
      if (!multiUser && dm.allowFrom?.length !== 1) return;
      const resolveOwner = () => multiUser ? getSurfaceLinkService()?.resolve("mattermost", rest.baseUrl, actor.id) : "local";
      if (!verifyDestination) {
        if (!dm.allowFrom?.length || matchesUserAllowlist({ id: actor.id, username: actor.name }, dm.allowFrom)) return resolveOwner();
        return;
      }
      const signal = AbortSignal.timeout(4000);
      if (dm.allowFrom?.length && !matchesUserAllowlist(actor, dm.allowFrom)) {
        const user = await rest.getUser(actor.id, signal);
        if (user.is_bot || !matchesUserAllowlist(user, dm.allowFrom)) return;
      }
      const channel = await rest.getChannel(ingress.channel, signal);
      if (channel.id !== ingress.channel || channel.type !== "D") return;
      const [a, b, extra] = channel.name.split("__");
      if (extra !== undefined || !((a === identity.id && b === actor.id) || (b === identity.id && a === actor.id))) return;
      return resolveOwner();
    },
    handleEvent,
    start: async () => {
      stopped = false;
      const me = await rest.getMe();
      if (stopped) return;
      identity = { id: me.id, username: me.username };
      socket = new MattermostSocket({
        baseUrl: rest.baseUrl,
        token: params.token,
        logPrefix,
        createSocket: params.options?.createSocket,
        // Each post runs on its own; the socket loop never waits for a turn.
        onEvent: (event) => {
          void handleEvent(event).catch((err) =>
            console.error(`${logPrefix} Post handling failed:`, err)
          );
        },
        onReconnect: ({ resumed, disconnectedAt }) => {
          if (resumed) return;
          void catchUp(disconnectedAt).catch((err) =>
            console.error(`${logPrefix} Catch-up failed:`, err)
          );
        },
      });
      await socket.start();
      if (stopped) return;
      unregisterIdentity = registerSurfaceIdentityProvider({
        surface: "mattermost",
        scope: rest.baseUrl,
        lookup: async (externalId) => {
          const user = await rest.getUser(externalId, AbortSignal.timeout(5_000));
          return { username: user.username, email: user.email, isAgent: user.is_bot === true };
        },
      });
      console.log(`${logPrefix} Connected as @${me.username}`);
    },
    stop: async () => {
      stopped = true;
      mentionedThreads.clear();
      unregisterIdentity?.();
      unregisterIdentity = undefined;
      socket?.stop();
      socket = undefined;
    },
  };
}

/** One bot shared by several agents: each configured channel names its agent. */
export function createMattermostBot(
  agents: AgentConfig[],
  config: MattermostComponentConfig,
  options?: CreateBotOptions
): MattermostBot | null {
  if (!config.token || !config.url) return null;
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const settings = settingsFrom(config);

  const resolveRoute: RouteResolver = (post, channelType) => {
    const channel = config.channels?.[post.channel_id];
    const sharedOnly = channelType === "G" && !channel;
    if (channelType === "D" || sharedOnly) {
      if (config.dm?.enabled === false || !config.dm?.agent) return null;
      const agent = agentsById.get(config.dm.agent);
      if (!agent) return null;
      return {
        agent,
        isDm: !sharedOnly,
        sharedOnly,
        requireMention: sharedOnly,
        threadUnlock: false,
        ...(sharedOnly ? { users: config.dm.allowFrom } : { allowFrom: config.dm.allowFrom }),
        ...settings,
        logPrefix: `[mattermost:${agent.id}]`,
      };
    }
    if (!channel) return null;
    const agent = agentsById.get(channel.agent);
    if (!agent) return null;
    return {
      agent,
      isDm: false,
      requireMention: channel.requireMention ?? true,
      threadUnlock: channel.threadUnlock === true,
      users: channel.users,
      ...settings,
      logPrefix: `[mattermost:${agent.id}]`,
    };
  };

  return createBot({
    id: "mattermost",
    botKey: "component",
    url: config.url,
    token: config.token,
    resolveRoute,
    dmFor: (agentId) => config.dm?.agent === agentId ? config.dm : undefined,
    watchedChannels: () => Object.keys(config.channels ?? {}),
    options,
  });
}

/** A bot account dedicated to one agent (`extensions.mattermost` in agent.yaml). */
export function createMattermostAgentBot(
  agent: AgentConfig,
  options?: CreateBotOptions
): MattermostBot | null {
  const config = readAgentChannelConfig(agent);
  if (!config?.token || !config.url) return null;
  const settings = settingsFrom(config);

  const resolveRoute: RouteResolver = (post, channelType) => {
    const channel = config.channels?.[post.channel_id];
    const sharedOnly = channelType === "G" && !channel;
    if (channelType === "D" || sharedOnly) {
      // A per-agent bot answers DMs only when `dm` is configured.
      if (!config.dm || config.dm.enabled === false) return null;
      return {
        agent,
        isDm: !sharedOnly,
        sharedOnly,
        requireMention: sharedOnly,
        threadUnlock: false,
        ...(sharedOnly ? { users: config.dm.allowFrom } : { allowFrom: config.dm.allowFrom }),
        ...settings,
        logPrefix: `[mattermost:${agent.id}]`,
      };
    }
    if (!channel) return null;
    return {
      agent,
      isDm: false,
      requireMention: channel.requireMention ?? true,
      threadUnlock: channel.threadUnlock === true,
      users: channel.users,
      ...settings,
      logPrefix: `[mattermost:${agent.id}]`,
    };
  };

  return createBot({
    id: agent.id,
    botKey: "agent:" + agent.id,
    url: config.url,
    token: config.token,
    resolveRoute,
    dmFor: (agentId) => agentId === agent.id ? config.dm : undefined,
    watchedChannels: () => Object.keys(config.channels ?? {}),
    options,
  });
}
