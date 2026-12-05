import type { AgentRuntime, RuntimeStatus } from "@yoplai/shared";

export async function probeStatus(runtime: AgentRuntime): Promise<RuntimeStatus | null> {
  if (!runtime.status) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runtime.status(),
      new Promise<null>((resolve) => { timer = setTimeout(resolve, 8000, null); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
