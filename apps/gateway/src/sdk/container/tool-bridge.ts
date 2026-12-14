import { claimAgentToolName, type ContainerExtensionTool, type GatewayConfig, type McpAppView } from "@yoplai/shared";
import { getExtensionSystemPromptContributions } from "../../extensions/prompts.js";
import { getExtensionAgentTools } from "../../extensions/tools.js";
import type { SdkRunParams } from "../types.js";
import { projectTools } from "../../chat-projects/tools.js";
import { skillSaveTool } from "../../skills/tools.js";
import { instructionTools } from "../../instructions/tools.js";
import { generateImageTool } from "../../media/generate-tool.js";
import { yoplaiFileView } from "../../mcp-apps/capture.js";

export class ContainerToolBridge {
  extensionTools: NonNullable<import("./tokens.js").ContainerTokenContext["legacyExtensionTools"]> = [];
  readonly mcpViews = new Map<string, McpAppView>();

  async buildSystemPrompts(
    params: SdkRunParams,
    config: GatewayConfig
  ): Promise<string[]> {
    return getExtensionSystemPromptContributions(
      params.agent,
      config,
      params.extensionRuntime,
      params.userId,
      params
    );
  }

  async buildTools(
    params: SdkRunParams,
    config: GatewayConfig,
    includeDescribeImage = false
  ): Promise<ContainerExtensionTool[]> {
    const tools = await getExtensionAgentTools(
      params.agent,
      config,
      params.extensionRuntime,
      params.userId,
      params
    );
    // Match the runner's Pi inventory, including its send_file reservation.
    const usedToolNames = new Set(["read", "bash", "edit", "write", "tool_search", "codemode"]);
    const sendFileName = claimAgentToolName("send_file", usedToolNames);
    this.mcpViews.clear();
    this.mcpViews.set(sendFileName, yoplaiFileView);
    const launchTools = tools.map(({ extensionId, extensionDescription, name, description, namespace, parameters, outputSchema }) => ({
      extensionId, extensionDescription, name, description, namespace, parameters, outputSchema, canonicalName: name,
    }));
    this.extensionTools = tools.map((tool, index) => {
      const name = claimAgentToolName(tool.name, usedToolNames);
      if (tool.mcp?.ui?.resourceUri) this.mcpViews.set(name, {
        server: tool.mcp.server, tool: tool.mcp.tool, resourceUri: tool.mcp.ui.resourceUri,
      });
      return { ...launchTools[index], name };
    });
    const gatewayTools: ContainerExtensionTool[] = [{
      extensionId: "gateway",
      name: "extract_document",
      description: "Extract normalized text from a PDF under /workspace, /workspace/data, or /workspace/uploads.",
      parameters: { type: "object", properties: { path: { type: "string", description: "Absolute container path to a PDF" } }, required: ["path"] },
    }];
    gatewayTools.push(skillSaveTool, ...instructionTools);
    if (includeDescribeImage) gatewayTools.push({
      extensionId: "gateway", name: "describe_image", description: "Describe an image under /workspace, optionally answering a specific question.",
      parameters: { type: "object", properties: { path: { type: "string", description: "Absolute container image path" }, question: { type: "string" } }, required: ["path"] },
    });
    if (config.imageGeneration?.enabled === true) gatewayTools.push(generateImageTool);
    if (params.context?.project?.id) gatewayTools.push(...projectTools);
    return [...launchTools, ...gatewayTools];
  }
}
