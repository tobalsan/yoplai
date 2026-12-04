export const IMAGE_DIMENSIONS_REJECTION =
  "400 invalid_request_error: An image in this conversation is too large for the model provider (image_dimensions_too_large). Try sending a smaller image.";

const reasons = new Map([
  ["image_dimensions_too_large", IMAGE_DIMENSIONS_REJECTION],
]);

// SDK errors carry a leading status or a transport label with the status in parentheses.
const statusPrefix = /^(?:(?:Validation error: )?400(?:\s+|:\s*|$)|[\w.-]+(?: [\w.-]+)* error \(400\):\s*)/;

export function reportedProviderStatus(
  status: number | undefined,
  diagnostics: readonly { type: string; details?: { status?: unknown } }[] | undefined,
): number | undefined {
  // Bedrock can report a rejected HTTP response only on the final assistant error.
  const reported = diagnostics?.find(({ type }) => type === "bedrock_response_failure")?.details?.status;
  return typeof reported === "number" ? reported : status;
}

function readErrorBody(message: string) {
  const body = message.replace(statusPrefix, "").trimStart();
  if (!body.startsWith("{")) return;
  try {
    return JSON.parse(body) as { error_code?: unknown; error?: { code?: unknown }; code?: unknown };
  } catch {
    // Some providers report bad requests as unstructured text.
  }
}

export function isProviderBadRequest(status: number | undefined, message: string): boolean {
  // Gemini can report the status in the JSON body without a separate status prefix.
  return status === 400 || statusPrefix.test(message) || readErrorBody(message)?.error?.code === 400;
}

export function badRequestReason(message: string): string {
  if (message === IMAGE_DIMENSIONS_REJECTION) return message;
  // Some SDKs flatten the nested error object when building their message.
  const body = readErrorBody(message);
  const code = body?.error_code ?? body?.error?.code ?? body?.code;
  return (typeof code === "string" ? reasons.get(code) : undefined) ?? "400 invalid_request_error.";
}
