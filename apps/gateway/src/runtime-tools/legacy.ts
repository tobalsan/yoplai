import { createToolDeferralCatalog } from "@yoplai/shared/tool-deferral";
import { getMcpAppView } from "../mcp-apps/capture.js";
import { createPiExtensionTools, piReservedToolNames } from "../sdk/pi/adapter.js";
import type { SdkRunParams } from "../sdk/types.js";
import type { RuntimeTool } from "./server.js";

export async function legacyRuntimeTools(params: SdkRunParams) {
  const { tools, descriptors, mcpViews, invisibleToolNames } = await createPiExtensionTools(params.agent, piReservedToolNames(), params, { dropAbortedProgress: true });
  const { tools: metadata } = createToolDeferralCatalog(descriptors);
  const extensionIds = new Map(descriptors.map(({ name, extensionId }) => [name, extensionId]));
  return {
    tools: tools.map((tool): RuntimeTool => {
      const meta = metadata.get(tool.name);
      return {
        name: tool.name, description: tool.description, inputSchema: tool.parameters,
        deferred: meta?.exposure === "deferred",
        group: meta?.namespace?.aliases?.[0] ?? extensionIds.get(tool.name),
        aliases: meta?.namespace && [meta.namespace.name, ...meta.namespace.aliases ?? []],
        view: mcpViews.get(tool.name), hidden: invisibleToolNames.has(tool.name),
        async call(args, id, signal) {
          const { content, details, isError } = await tool.execute(id, args, signal);
          const refused = details !== null && typeof details === "object" && "isError" in details && details.isError === true;
          return { content, isError: isError === true || refused };
        },
      };
    }),
    resultView: (id: string) => getMcpAppView(params, id),
  };
}
