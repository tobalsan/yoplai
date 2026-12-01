export function roomMentionTokens(text: string, agentIds: readonly string[]): { agentId: string; index: number }[] {
  const mentions = [];
  for (const match of text.matchAll(/(?<!\w)@([A-Za-z0-9_-]+)/g)) {
    const token = match[1];
    const candidates = agentIds.filter((id) => id.toLowerCase() === token.toLowerCase());
    const agentId = candidates.includes(token) ? token : candidates.length === 1 ? candidates[0] : undefined;
    if (agentId !== undefined) mentions.push({ agentId, index: match.index });
  }
  return mentions;
}

export function roomMentions(text: string, agentIds: readonly string[]): string[] {
  return [...new Set(roomMentionTokens(text, agentIds).map(({ agentId }) => agentId))];
}
