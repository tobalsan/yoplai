import { createChannelBotRegistry, type ChannelHistoryReader, type ChannelIngress, type ChannelVerifier, type ChannelPlaceVerifier, type ChannelParticipants, type ChannelOwnerResolver } from "@yoplai/shared";
import type { SlackBot } from "./bot.js";

export const {
  clearActiveBots,
  getActiveBot,
  getActiveBots,
  getComponentBot,
  registerActiveBot,
  registerComponentBot,
} = createChannelBotRegistry<SlackBot>();

export function getSlackIngressBot(agentId: string, ingress: ChannelIngress) {
  if (ingress.surface !== "slack") return;
  const bot = ingress.botKey === "component" ? getComponentBot()
    : ingress.botKey === "agent:" + agentId ? getActiveBot(agentId) : undefined;
  if (bot?.matchesIngress(ingress)) return bot;
}

export const resolveSlackDmOwner: ChannelOwnerResolver = (input) =>
  getSlackIngressBot(input.agentId, input.ingress)?.resolveDmOwner(input);

export const verifySlackChannel: ChannelVerifier = async (input) => {
  const bots = input.botKey
    ? [input.botKey === "component" ? getComponentBot() : getActiveBot(input.agentId)]
    : [getActiveBot(input.agentId), getComponentBot()];
  for (const bot of bots) {
    if (await Promise.resolve(bot?.verifyChannel(input)).catch(() => false)) return true;
  }
  return false;
};

export const verifySlackPlace: ChannelPlaceVerifier = (input) =>
  getSlackIngressBot(input.agentId, input.ingress)?.verifyPlace(input) ?? false;

export const listSlackParticipants: ChannelParticipants = (input) => {
  const bot = getSlackIngressBot(input.agentId, input.ingress);
  if (!bot) throw new Error("Slack group bot is unavailable");
  return bot.participants(input);
};

export const readSlackChannelHistory: ChannelHistoryReader = (input) =>
  getSlackIngressBot(input.agentId, input.ingress)?.readChannelHistory(input) ?? { messages: [], more: false };
