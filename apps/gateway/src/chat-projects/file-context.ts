import type { ChatProjectFile } from "./store.js";

export const PROJECT_FILES_CONTEXT_BUDGET = 12_000;
export const PROJECT_FILE_INLINE_LIMIT = 4_000;

export function formatProjectFiles(
  projectFiles: ChatProjectFile[],
  omitted = "Additional files omitted from context; inspect the project files directory.",
) {
  const entries = projectFiles.map((file) => file.name + " (" + file.id + ", " + file.size + " bytes)");
  let files = entries.join("\n");
  const note = "\n" + omitted;
  let remaining = PROJECT_FILES_CONTEXT_BUDGET - Buffer.byteLength(files, "utf8");
  if (remaining < 0) {
    files = "";
    for (const entry of entries) {
      const next = files + (files ? "\n" : "") + entry;
      if (Buffer.byteLength(next + note, "utf8") > PROJECT_FILES_CONTEXT_BUDGET) break;
      files = next;
    }
    files += note;
  } else {
    projectFiles.forEach((file, index) => {
      const details = [file.text && file.text.length <= PROJECT_FILE_INLINE_LIMIT ? file.text : "",
        file.extractionError ?? "", file.extractionNote ?? ""].filter(Boolean).join("\n");
      const size = Buffer.byteLength("\n" + details, "utf8");
      if (details && size <= remaining) {
        entries[index] += "\n" + details;
        remaining -= size;
      }
    });
    files = entries.join("\n");
  }
  return files;
}
