import { getMcpAppView } from "../mcp-apps/capture.js";
import { createPiExtensionTools, piReservedToolNames } from "../sdk/pi/adapter.js";
import type { SdkRunParams } from "../sdk/types.js";
import type { RuntimeTool } from "./server.js";

export async function legacyRuntimeTools(params: SdkRunParams) {
  const { tools, mcpViews, invisibleToolNames } = await createPiExtensionTools(params.agent, piReservedToolNames(), params, { dropAbortedProgress: true });
  return {
    tools: tools.map((tool): RuntimeTool => ({
      name: tool.name, description: tool.description, inputSchema: tool.parameters,
      view: mcpViews.get(tool.name), hidden: invisibleToolNames.has(tool.name),
      async call(args, id, signal) {
        const { content, details, isError } = await tool.execute(id, args, signal);
        const refused = details !== null && typeof details === "object" && "isError" in details && details.isError === true;
        return { content, isError: isError === true || refused };
      },
    })),
    resultView: (id: string) => getMcpAppView(params, id),
  };
}
