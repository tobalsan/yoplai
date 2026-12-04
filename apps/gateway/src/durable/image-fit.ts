import { createHash } from "node:crypto";
import type { Context, ImageContent } from "@earendil-works/pi-ai-durable";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { logWarn } from "../logging.js";

const MAX_CACHED_IMAGES = 256;
const fittedImages = new Map<string, Promise<ImageContent | null | undefined>>();

async function resizeBlock(image: ImageContent, resize: typeof resizeImage): Promise<ImageContent | null | undefined> {
  try {
    const fitted = await resize(Buffer.from(image.data, "base64"), image.mimeType);
    if (fitted) {
      return fitted.wasResized ? { type: "image", data: fitted.data, mimeType: fitted.mimeType } : undefined;
    }
  } catch {
    // A resizer failure leaves the original available to the provider.
  }
  logWarn("Could not fit a Durable transcript image");
  return null;
}

async function fitImage(image: ImageContent, resize: typeof resizeImage): Promise<ImageContent> {
  const key = createHash("sha256").update(image.mimeType).update("\0").update(image.data).digest("hex");
  let fitted = fittedImages.get(key);
  if (!fitted) {
    fitted = resizeBlock(image, resize);
    fittedImages.set(key, fitted);
    if (fittedImages.size > MAX_CACHED_IMAGES) {
      const oldest = fittedImages.keys().next().value;
      if (oldest !== undefined) fittedImages.delete(oldest);
    }
  }
  const result = await fitted;
  if (result === null && fittedImages.get(key) === fitted) fittedImages.delete(key);
  return result ? { ...result } : image;
}

export async function fitTranscriptImages(transcript: Context, resize = resizeImage): Promise<Context> {
  const messages: Context["messages"] = [];
  let changed = false;
  for (const message of transcript.messages) {
    if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) {
      messages.push(message);
      continue;
    }
    const content: typeof message.content = [];
    let messageChanged = false;
    for (const block of message.content) {
      const fitted = block.type === "image" ? await fitImage(block, resize) : block;
      messageChanged ||= fitted !== block;
      content.push(fitted);
    }
    changed ||= messageChanged;
    messages.push(messageChanged ? { ...message, content } : message);
  }
  return changed ? { ...transcript, messages } : transcript;
}
