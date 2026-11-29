import path from "node:path";
import { ExtractionError, extractTextDetails } from "../media/extract.js";
import { logWarn } from "../logging.js";
import { MAX_PROJECT_FILE_TEXT_CHARS, type ChatProjectFile, type ChatProjectStore } from "./store.js";

export async function extractProjectFile(
  store: ChatProjectStore,
  projectId: string,
  file: ChatProjectFile
): Promise<ChatProjectFile> {
  let extracted: ChatProjectFile;
  try {
    const { text, note } = await extractTextDetails(path.join(store.filesDirectory(projectId), file.id), file.mimeType);
    extracted = { ...file, ...(text ? { text: text.slice(0, MAX_PROJECT_FILE_TEXT_CHARS) } : {}), ...(note ? { extractionNote: note } : {}) };
    await store.updateFileExtraction(projectId, extracted);
  } catch (error) {
    const original = error instanceof ExtractionError && error.cause !== undefined ? error.cause : error;
    logWarn("Project file text extraction failed", {
      projectId, fileId: file.id, name: file.name, message: original instanceof Error ? original.message : String(original),
    });
    extracted = { ...file, extractionError: error instanceof ExtractionError ? error.message : "Text extraction failed" };
    await store.updateFileExtraction(projectId, extracted);
  }
  return extracted;
}
