export function roomMentionId(agentId: string): string {
  const suffix = agentId.lastIndexOf("@");
  return suffix > 0 ? agentId.slice(0, suffix) : agentId;
}

export function roomMentionTokens(text: string, agentIds: readonly string[]): { agentId: string; index: number }[] {
  const mentions = [];
  const targets = [...new Set(agentIds)].map((agentId) => ({ agentId, rawId: roomMentionId(agentId) }));
  for (const match of text.matchAll(/(?<!\w)@([A-Za-z0-9_-]+)/g)) {
    const token = match[1];
    const candidates = targets.filter(({ rawId }) => rawId.toLowerCase() === token.toLowerCase());
    const exact = candidates.filter(({ rawId }) => rawId === token);
    const target = exact.length === 1 ? exact[0] : candidates.length === 1 ? candidates[0] : undefined;
    if (target) mentions.push({ agentId: target.agentId, index: match.index });
  }
  return mentions;
}

export function roomMentions(text: string, agentIds: readonly string[]): string[] {
  return [...new Set(roomMentionTokens(text, agentIds).map(({ agentId }) => agentId))];
}
