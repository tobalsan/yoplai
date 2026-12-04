const listeners = new Set<(workspaceDir: string) => void>();

export function onAgentEnvChanged(listener: (workspaceDir: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function emitAgentEnvChanged(workspaceDir: string): void {
  for (const listener of listeners) listener(workspaceDir);
}
