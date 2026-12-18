import { createHash } from "node:crypto";
import type { Context, ImageContent } from "@earendil-works/pi-ai-durable";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { detectImageMimeType } from "@mage/shared/media-types";
import { logWarn } from "../logging.js";

const MAX_CACHED_IMAGES = 256;
type FitResult = { image?: ImageContent; retry?: boolean };
const fittedImages = new Map<string, Promise<FitResult>>();

async function resizeBlock(image: ImageContent, resize: typeof resizeImage): Promise<FitResult> {
  const bytes = Buffer.from(image.data, "base64");
  const mimeType = detectImageMimeType(bytes) ?? image.mimeType;
  const corrected = mimeType === image.mimeType ? undefined : { ...image, mimeType };
  try {
    const fitted = await resize(bytes, mimeType);
    if (fitted) {
      return {
        image: fitted.wasResized
          ? { type: "image", data: fitted.data, mimeType: fitted.mimeType }
          : corrected,
      };
    }
  } catch {
    // A resizer failure leaves the original bytes available to the provider.
  }
  logWarn("Could not fit a Durable transcript image");
  return { image: corrected, retry: true };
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
  if (result.retry && fittedImages.get(key) === fitted) fittedImages.delete(key);
  return result.image ? { ...result.image } : image;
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
