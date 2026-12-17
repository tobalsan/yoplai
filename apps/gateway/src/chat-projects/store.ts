import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getUserSessionsPath } from "@mage/extension-multi-user/isolation";
import { isRawTextMimeType } from "../media/text-types.js";

import { MAX_UPLOAD_SIZE_BYTES } from "../media/upload.js";

export const MAX_PROJECT_FILE_TEXT_CHARS = 250_000;

export type ChatProjectFile = { id: string; name: string; mimeType: string; size: number; createdAt: number; text?: string; extractionError?: string; extractionNote?: string; sha256?: string; sourceName?: string };

export type ChatProjectReference = { id: string; title: string; description: string; path: string; createdAt: number };

export type ChatProject = {
  id: string;
  name: string;
  instructions?: string;
  createdAt: number;
  updatedAt: number;
};

export function isSafeChatProjectId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,100}$/.test(id);
}

const fileMutations = new Map<string, Promise<void>>();

export class ChatProjectStore {
  private readonly root: string;

  constructor(dataDir: string, userId?: string) {
    if (userId !== undefined && !isSafeChatProjectId(userId)) {
      throw new Error("Invalid user id");
    }
    this.root = path.join(path.dirname(getUserSessionsPath(userId, dataDir)), "chat-projects");
  }

  private file(id: string): string {
    if (!isSafeChatProjectId(id)) throw new Error("Invalid project id");
    return path.join(this.root, id, "project.json");
  }

  async list(): Promise<ChatProject[]> {
    let ids: string[];
    try {
      ids = await fs.readdir(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const projects = await Promise.all(ids.filter(isSafeChatProjectId).map((id) => this.get(id)));
    return projects.filter((project): project is ChatProject => project !== null)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  exists(id: string): boolean {
    return existsSync(this.file(id));
  }

  async get(id: string): Promise<ChatProject | null> {
    const file = this.file(id);
    try {
      return JSON.parse(await fs.readFile(file, "utf8")) as ChatProject;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async write(project: ChatProject): Promise<void> {
    const file = this.file(project.id);
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(project, null, 2), "utf8");
    await fs.rename(tmp, file);
  }

  async create(name: string): Promise<ChatProject> {
    name = this.validateName(name);
    const now = Date.now();
    const project = { id: crypto.randomUUID(), name, createdAt: now, updatedAt: now };
    await fs.mkdir(this.root, { recursive: true });
    await fs.mkdir(path.dirname(this.file(project.id)));
    await this.write(project);
    return project;
  }

  async update(id: string, patch: string | { name?: string; instructions?: string }, mayWrite?: () => boolean): Promise<ChatProject | null> {
    const updates = typeof patch === "string" ? { name: patch } : {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.instructions !== undefined ? { instructions: patch.instructions } : {}),
    };
    if (updates.name !== undefined) updates.name = this.validateName(updates.name);
    return this.mutateFiles(id, async () => {
      const project = await this.get(id);
      if (!project || mayWrite?.() === false) return null;
      const updated = { ...project, ...updates, updatedAt: Date.now() };
      await this.write(updated);
      return updated;
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.mutateFiles(id, async () => {
      if (!await this.get(id)) return false;
      await fs.rm(path.dirname(this.file(id)), { recursive: true });
      return true;
    });
  }

  filesDirectory(id: string): string {
    return path.join(path.dirname(this.file(id)), "files");
  }

  async listFiles(id: string): Promise<ChatProjectFile[]> {
    try {
      return JSON.parse(await fs.readFile(path.join(path.dirname(this.file(id)), "files.json"), "utf8")) as ChatProjectFile[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async downloadFile(id: string, fileId: string) {
    if (!isSafeChatProjectId(fileId)) return;
    return this.mutateFiles(id, async () => {
      const file = (await this.listFiles(id)).find((item) => item.id === fileId);
      if (!file) return;
      try {
        const bytes = await fs.readFile(path.join(this.filesDirectory(id), file.id));
        return { file, bytes };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    });
  }

  private async writeFiles(id: string, files: ChatProjectFile[]): Promise<void> {
    const target = path.join(path.dirname(this.file(id)), "files.json");
    const tmp = target + "." + crypto.randomUUID() + ".tmp";
    try {
      await fs.writeFile(tmp, JSON.stringify(files), "utf8");
      await fs.rename(tmp, target);
    } catch (error) {
      await fs.rm(tmp, { force: true });
      throw error;
    }
  }

  private async mutateFiles<T>(id: string, mutate: () => Promise<T>): Promise<T> {
    const key = this.file(id);
    const previous = fileMutations.get(key) ?? Promise.resolve();
    const result = previous.then(mutate);
    const settled = result.then(() => {}, () => {});
    fileMutations.set(key, settled);
    try { return await result; }
    finally { if (fileMutations.get(key) === settled) fileMutations.delete(key); }
  }

  async addFile(id: string, file: ChatProjectFile, data: Buffer, mayWrite?: () => boolean): Promise<boolean> {
    if (!isSafeChatProjectId(file.id)) throw new Error("Invalid file id");
    return this.mutateFiles(id, async () => {
      if (!this.exists(id) || mayWrite?.() === false) return false;
      await fs.mkdir(this.filesDirectory(id), { recursive: true });
      await fs.writeFile(path.join(this.filesDirectory(id), file.id), data);
      await this.writeFiles(id, [...await this.listFiles(id), file]);
      return true;
    });
  }

  async addFileDeduped(id: string, file: ChatProjectFile, data: Buffer, mayWrite?: () => boolean): Promise<{ status: "added" | "already_in_project"; file: ChatProjectFile }> {
    return this.commitDedupedFile(id, file, crypto.createHash("sha256").update(data).digest("hex"),
      (target) => fs.writeFile(target, data), mayWrite);
  }

  async addFileFromStream(id: string, metadata: Pick<ChatProjectFile, "name" | "mimeType">, source: AsyncIterable<Uint8Array>, mayWrite: () => boolean) {
    if (!this.exists(id)) throw new Error("Project not found");
    const fileId = crypto.randomUUID();
    const staging = path.join(path.dirname(this.file(id)), fileId + ".tmp");
    const handle = await fs.open(staging, "wx", 0o600);
    const hash = crypto.createHash("sha256");
    let size = 0;
    try {
      try {
        for await (const chunk of source) {
          if (!mayWrite()) throw new Error("File write access changed");
          size += chunk.length;
          if (size > MAX_UPLOAD_SIZE_BYTES) throw new Error("File exceeds the 25MB upload limit.");
          hash.update(chunk);
          await handle.writeFile(chunk);
        }
      } finally {
        await handle.close();
      }
      return await this.commitDedupedFile(id, { ...metadata, id: fileId, size, createdAt: Date.now() },
        hash.digest("hex"), (target) => fs.rename(staging, target), mayWrite);
    } finally {
      await fs.rm(staging, { force: true });
    }
  }

  private async commitDedupedFile(
    id: string, file: ChatProjectFile, sha256: string, persist: (target: string) => Promise<void>, mayWrite?: () => boolean,
  ): Promise<{ status: "added" | "already_in_project"; file: ChatProjectFile }> {
    if (!isSafeChatProjectId(file.id)) throw new Error("Invalid file id");
    return this.mutateFiles(id, async () => {
      if (!await this.get(id)) throw new Error("Project not found");
      const files = await this.listFiles(id);
      if (mayWrite?.() === false) throw new Error("File write access changed");
      const existing = files.find((item) => item.sha256 === sha256 && item.sourceName === file.name);
      if (existing) return { status: "already_in_project", file: existing };
      let name = file.name;
      const extension = path.extname(name);
      const base = name.slice(0, name.length - extension.length);
      for (let suffix = 2; files.some((item) => item.name === name); suffix++) {
        const ending = " (" + suffix + ")" + extension;
        name = base.slice(0, 200 - ending.length) + ending;
      }
      const added = { ...file, name, sha256, sourceName: file.name };
      await fs.mkdir(this.filesDirectory(id), { recursive: true });
      if (mayWrite?.() === false) throw new Error("File write access changed");
      const target = path.join(this.filesDirectory(id), added.id);
      await persist(target);
      try {
        if (mayWrite?.() === false) throw new Error("File write access changed");
        await this.writeFiles(id, [...files, added]);
      } catch (error) {
        await fs.rm(target, { force: true });
        throw error;
      }
      return { status: "added", file: added };
    });
  }

  async updateFileExtraction(id: string, file: Pick<ChatProjectFile, "id" | "sha256" | "text" | "extractionNote" | "extractionError">): Promise<void> {
    const { text, extractionNote, extractionError } = file;
    await this.mutateFiles(id, async () => {
      const files = await this.listFiles(id);
      const index = files.findIndex((item) => item.id === file.id);
      const current = files[index];
      if (!current || current.sha256 !== file.sha256) return;
      files[index] = { ...current, text, extractionNote, extractionError };
      await this.writeFiles(id, files);
    });
  }

  async replaceTextFile(id: string, fileId: string, bytes: Buffer, mayWrite?: () => boolean) {
    if (!isSafeChatProjectId(fileId)) return { status: "missing" } as const;
    return this.mutateFiles(id, async () => {
      if (!this.exists(id) || mayWrite?.() === false) return { status: "missing" } as const;
      const files = await this.listFiles(id);
      const file = files.find((item) => item.id === fileId);
      if (!file) return { status: "missing" } as const;
      if (!isRawTextMimeType(file.mimeType)) return { status: "unsupported" } as const;

      const updated = {
        ...file,
        size: bytes.length,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        text: bytes.toString("utf8").slice(0, MAX_PROJECT_FILE_TEXT_CHARS),
        extractionError: undefined,
        extractionNote: undefined,
      };
      const target = path.join(this.filesDirectory(id), file.id);
      const staged = target + "." + crypto.randomUUID() + ".tmp";
      const previous = staged + ".previous";
      try {
        await fs.writeFile(staged, bytes);
        if (mayWrite?.() === false) return { status: "missing" } as const;
        // Retain the previous inode so rollback can restore it on a full disk.
        await fs.link(target, previous);
        try {
          await fs.rename(staged, target);
        } catch (error) {
          await fs.rm(previous);
          throw error;
        }
        try {
          await this.writeFiles(id, files.map((item) => item.id === fileId ? updated : item));
        } catch (error) {
          await fs.rename(previous, target);
          throw error;
        }
        await fs.rm(previous);
      } finally {
        await fs.rm(staged, { force: true });
      }
      return { status: "updated", file: updated } as const;
    });
  }

  async deleteFile(id: string, fileId: string, mayWrite?: () => boolean): Promise<boolean> {
    if (!isSafeChatProjectId(fileId)) throw new Error("Invalid file id");
    return this.mutateFiles(id, async () => {
      const files = await this.listFiles(id);
      if (mayWrite?.() === false || !files.some((file) => file.id === fileId)) return false;
      await fs.rm(path.join(this.filesDirectory(id), fileId), { force: true });
      await this.writeFiles(id, files.filter((file) => file.id !== fileId));
      return true;
    });
  }

  async listReferences(id: string): Promise<ChatProjectReference[]> {
    try {
      return JSON.parse(await fs.readFile(path.join(path.dirname(this.file(id)), "references.json"), "utf8")) as ChatProjectReference[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private async writeReferences(id: string, references: ChatProjectReference[]): Promise<void> {
    const target = path.join(path.dirname(this.file(id)), "references.json");
    const tmp = target + "." + crypto.randomUUID() + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(references), "utf8");
    await fs.rename(tmp, target);
  }

  async addReference(id: string, input: { title: string; description: string; path: string }): Promise<ChatProjectReference> {
    if (![input.title, input.description, input.path].every((value) => typeof value === "string" && value.trim())) {
      throw new Error("Reference title, description and path are required");
    }
    return this.mutateFiles(id, async () => {
      if (!await this.get(id)) throw new Error("Project not found");
      const reference = { id: crypto.randomUUID(), title: input.title.trim(), description: input.description.trim(), path: input.path.trim(), createdAt: Date.now() };
      await this.writeReferences(id, [...await this.listReferences(id), reference]);
      return reference;
    });
  }

  async deleteReference(id: string, referenceId: string): Promise<boolean> {
    if (!isSafeChatProjectId(referenceId)) throw new Error("Invalid reference id");
    return this.mutateFiles(id, async () => {
      const references = await this.listReferences(id);
      if (!references.some((reference) => reference.id === referenceId)) return false;
      await this.writeReferences(id, references.filter((reference) => reference.id !== referenceId));
      return true;
    });
  }

  async getNotes(id: string): Promise<string> {
    try { return await fs.readFile(path.join(path.dirname(this.file(id)), "NOTES.md"), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  private async writeNotes(id: string, text: string): Promise<void> {
    const target = path.join(path.dirname(this.file(id)), "NOTES.md");
    const tmp = target + "." + crypto.randomUUID() + ".tmp";
    await fs.writeFile(tmp, text, "utf8");
    await fs.rename(tmp, target);
  }

  async putNotes(id: string, text: string, mayWrite?: () => boolean): Promise<boolean> {
    return this.mutateFiles(id, async () => {
      const project = await this.get(id);
      if (mayWrite && (!project || !mayWrite())) return false;
      if (!project) throw new Error("Project not found");
      await this.writeNotes(id, text);
      return true;
    });
  }

  async appendNotes(id: string, text: string, author?: string, mayWrite?: () => boolean): Promise<void> {
    if (typeof text !== "string" || !text.trim()) throw new Error("Note text is required");
    await this.mutateFiles(id, async () => {
      if (!await this.get(id)) throw new Error("Project not found");
      const notes = await this.getNotes(id);
      if (mayWrite?.() === false) throw new Error("Room access changed");
      const now = new Date();
      const date = author
        ? now.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) + " · " + author.replace(/[\r\n\]]/g, " ")
        : now.toISOString().slice(0, 10);
      const bullet = "- [" + date + "] " + text.trim().replace(/\r?\n/g, "\n  ") + "\n";
      await this.writeNotes(id, notes + (notes && !notes.endsWith("\n") ? "\n" : "") + bullet);
    });
  }

  private validateName(name: string): string {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 200) {
      throw new Error("Project name must be between 1 and 200 characters");
    }
    return name.trim();
  }
}
