import type { ExtensionAgentTool, SubagentToolScope } from "@yoplai/shared";

type Descriptor = Pick<ExtensionAgentTool, "name" | "description" | "parameters" | "outputSchema"> & {
  extensionId: string;
  canonicalName: string;
};

export function createSubagentToolScope<T extends Descriptor>(
  inventory: () => readonly T[] | Promise<readonly T[]>,
  dispatch: (tool: T, args: unknown, call: Parameters<SubagentToolScope["execute"]>[2]) => Promise<unknown>,
  background = false,
): SubagentToolScope {
  let snapshot: Promise<readonly T[]> | undefined;
  const list = () => snapshot ??= Promise.resolve(inventory()).then((tools) => tools.filter(({ extensionId, canonicalName }) =>
    extensionId !== "subagents" && extensionId !== "taskLifecycle" &&
    canonicalName !== "subagent" && !(background && extensionId === "deviceTools")));
  return {
    list,
    async execute(name, args, call) {
      call.signal.throwIfAborted();
      const tool = (await list()).find((candidate) => candidate.name === name);
      if (!tool) throw new Error("Tool is no longer available.");
      return dispatch(tool, args, call);
    },
  };
}
