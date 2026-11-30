import {
  createChannelBotRegistry, type ChannelHistoryReader, type ChannelIngress, type ChannelOwnerResolver,
  type ChannelPlaceVerifier, type ChannelVerifier,
} from "@yoplai/shared";
import type { DiscordBot } from "./bot.js";

export const {
  clearActiveBots,
  getActiveBot,
  getActiveBots,
  getComponentBot,
  registerActiveBot,
  registerComponentBot,
} = createChannelBotRegistry<DiscordBot>();

export function getDiscordIngressBot(agentId: string, ingress: ChannelIngress) {
  if (ingress.surface === "discord" && ingress.botKey === agentId) return getActiveBot(agentId);
}

export const resolveDiscordDmOwner: ChannelOwnerResolver = (input) =>
  getDiscordIngressBot(input.agentId, input.ingress)?.channelAccess?.resolveDmOwner(input);

export const verifyDiscordPlace: ChannelPlaceVerifier = (input) =>
  getDiscordIngressBot(input.agentId, input.ingress)?.channelAccess?.verifyPlace(input) ?? false;

export const verifyDiscordChannel: ChannelVerifier = async (input) => {
  if (input.botKey && input.botKey !== input.agentId) return false;
  return await getActiveBot(input.agentId)?.channelAccess?.verifyChannel(input) ?? false;
};

export const readDiscordHistory: ChannelHistoryReader = (input) =>
  getDiscordIngressBot(input.agentId, input.ingress)?.channelAccess?.readHistory(input) ?? { messages: [], more: false };
