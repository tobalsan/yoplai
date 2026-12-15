import type { JsonValue } from "@earendil-works/chord/json";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { claimAgentToolName } from "@mage/shared";

type Descriptor = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
};

export type ToolImage = { type: "image"; data: string; mimeType: string };

// Existing feed rows and linked gateways use this tool result kind.
const IMAGES_KIND = "yoplai.tool-images";

/**
 * A tool result the model sees as text plus images. Images go to `output` only: never into `details`.
 * Plain JSON, so it survives a linked-room hop to the gateway that runs the agent.
 */
export function toolResultWithImages(text: string, images: readonly ToolImage[]) {
  return { kind: IMAGES_KIND, text, images };
}

function imageResult(value: unknown): { text: string; images: ToolImage[] } | undefined {
  if (!value || typeof value !== "object") return;
  const { kind, text, images } = value as { kind?: unknown; text?: unknown; images?: unknown };
  if (kind !== IMAGES_KIND || typeof text !== "string" || !Array.isArray(images)) return;
  const valid = images.every((image) => image && image.type === "image" && typeof image.data === "string" && typeof image.mimeType === "string");
  return valid ? { text, images: images.map(({ data, mimeType }) => ({ type: "image", data, mimeType })) } : undefined;
}

export function claimToolDescriptor<T extends Descriptor>(descriptor: T, used: Set<string>) {
  return {
    ...descriptor,
    name: claimAgentToolName(descriptor.name, used),
    canonicalName: descriptor.name,
  };
}

export function gatewayToolResult(result: unknown, outputSchema?: Record<string, unknown>) {
  const withImages = imageResult(result);
  if (withImages) {
    return { output: [{ type: "text" as const, text: withImages.text }, ...withImages.images], details: withImages.text, isError: false };
  }
  const details = JSON.parse(JSON.stringify(result ?? null)) as JsonValue;
  const isError = Boolean(result && typeof result === "object" && "isError" in result && result.isError === true);
  return {
    output: [{ type: "text" as const, text: typeof result === "string" ? result : JSON.stringify(details) }],
    details, isError, ...(outputSchema && !isError ? { structuredOutput: details } : {}),
  };
}

export function defineGatewayTool(
  { name, description, parameters, outputSchema, deferred }: Descriptor & { deferred: boolean },
  execute: (args: unknown, api: ToolExecutionApi, context: Context) => Promise<unknown>,
) {
  return defineTool({
    name, description, parameters, structuredOutputSchema: outputSchema,
    deferred: deferred ? true : undefined,
    async execute(args, api, context) {
      return gatewayToolResult(await execute(args, api, context), outputSchema);
    },
  });
}
