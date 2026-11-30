import { createChannelBotRegistry, type ChannelHistoryReader, type ChannelIngress, type ChannelVerifier, type ChannelPlaceVerifier, type ChannelParticipants, type ChannelOwnerResolver } from "@yoplai/shared";
import type { MattermostBot } from "./bot.js";

export const {
  clearActiveBots,
  getActiveBot,
  getActiveBots,
  getComponentBot,
  registerActiveBot,
  registerComponentBot,
} = createChannelBotRegistry<MattermostBot>();

export function getMattermostIngressBot(agentId: string, ingress: ChannelIngress) {
  if (ingress.surface !== "mattermost") return;
  const bot = ingress.botKey === "component" ? getComponentBot()
    : ingress.botKey === "agent:" + agentId ? getActiveBot(agentId) : undefined;
  if (bot?.rest.baseUrl === ingress.server) return bot;
}

export const resolveMattermostDmOwner: ChannelOwnerResolver = (input) =>
  getMattermostIngressBot(input.agentId, input.ingress)?.resolveDmOwner(input);

export const verifyMattermostChannel: ChannelVerifier = async (input) => {
  const bots = input.botKey
    ? [input.botKey === "component" ? getComponentBot() : getActiveBot(input.agentId)]
    : [getActiveBot(input.agentId), getComponentBot()];
  for (const bot of bots) {
    if (await Promise.resolve(bot?.verifyChannel(input)).catch(() => false)) return true;
  }
  return false;
};

export const verifyMattermostPlace: ChannelPlaceVerifier = (input) =>
  getMattermostIngressBot(input.agentId, input.ingress)?.verifyPlace(input) ?? false;

export const listMattermostParticipants: ChannelParticipants = (input) => {
  const bot = getMattermostIngressBot(input.agentId, input.ingress);
  if (!bot) throw new Error("Mattermost group bot is unavailable");
  return bot.participants(input);
};

export const readMattermostChannelHistory: ChannelHistoryReader = (input) =>
  getMattermostIngressBot(input.agentId, input.ingress)?.readChannelHistory(input) ?? { messages: [], more: false };
