const RAW_TEXT_MIME_TYPES = new Set([
  "application/json",
  "text/csv",
  "text/html",
  "text/markdown",
  "text/plain",
]);

export function isRawTextMimeType(mimeType: string): boolean {
  return RAW_TEXT_MIME_TYPES.has(mimeType);
}
