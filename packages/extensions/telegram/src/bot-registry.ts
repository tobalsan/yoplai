import { createChannelBotRegistry } from "@mage/shared";
import type { TelegramBot } from "./bot.js";

export const {
  clearActiveBots,
  getActiveBot,
  getActiveBots,
  getComponentBot,
  registerActiveBot,
  registerComponentBot,
} = createChannelBotRegistry<TelegramBot>();
