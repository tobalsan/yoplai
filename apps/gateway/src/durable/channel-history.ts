import type { ChannelHistoryRequest, ChannelHistoryResult, ChannelMessageInput, ChannelMessage } from "@yoplai/shared";
import type { GatewayExtensionContext } from "../extensions/context.js";

export async function readChannelHistory(
  channels: GatewayExtensionContext, input: ChannelMessageInput, notBefore: number, after?: ChannelMessage,
) {
  const { agentId, kind, message: before, route: { ingress } } = input;
  if ((!after && !ingress.thread) || (after && before.timestamp <= after.timestamp)) return;
  return channels.readChannelHistory({ agentId, kind, ingress, after, notBefore, before, limit: 50 });
}

export function channelHistoryContext(
  history: ChannelHistoryResult | undefined, { notBefore, before, after }: Pick<ChannelHistoryRequest, "notBefore" | "before" | "after">,
) {
  if (!history || (after && before.timestamp <= after.timestamp)) return;
  const rows = history.messages.filter(({ id, timestamp }) => id !== before.id && id !== after?.id &&
    timestamp >= notBefore && timestamp < before.timestamp && (!after || timestamp > after.timestamp));
  const lines = rows.sort((a, b) => a.timestamp - b.timestamp).slice(0, 50).map(({ author, text }) =>
    `${author.replace(/[\r\n]/g, " ")}: ${text}`,
  );
  if (history.more || rows.length > 50) lines.push("(more messages omitted)");
  return lines.length ? "Missed channel messages\n" + lines.join("\n") : undefined;
}
