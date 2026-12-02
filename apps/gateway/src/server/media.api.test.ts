import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import os from "node:os";

describe("media upload API", () => {
  let tmpDir: string;
  let api: {
    request: (
      input: RequestInfo,
      init?: RequestInit
    ) => Response | Promise<Response>;
  };
  let mediaMetadata: typeof import("../media/metadata.js");
  let prevHomeDir: string | undefined;
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "yoplai-media-"));

    prevHomeDir = process.env.YOPLAI_HOME;
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.YOPLAI_HOME = path.join(tmpDir, ".yoplai");
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;

    vi.resetModules();
    const mod = await import("../server/api.core.js");
    api = mod.api;
    mediaMetadata = await import("../media/metadata.js");
  });

  afterAll(async () => {
    if (prevHomeDir === undefined) delete process.env.YOPLAI_HOME;
    else process.env.YOPLAI_HOME = prevHomeDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("uploads allowed image files", async () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    const file = new File([data], "test.png", { type: "image/png" });
    const formData = new FormData();
    formData.set("file", file);

    const res = await Promise.resolve(
      api.request("/media/upload", {
        method: "POST",
        body: formData,
      })
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.mimeType).toBe("image/png");
    expect(json.size).toBe(data.length);
    expect(json.path).toContain(path.join(".yoplai", "media", "inbound"));

    const saved = await fs.readFile(json.path);
    expect(saved.length).toBe(data.length);
  });

  it("uploads allowed document files", async () => {
    const files = [
      ["test.pdf", "application/pdf"],
      ["test.txt", "text/plain"],
      ["test.md", "text/markdown"],
      ["test.csv", "text/csv"],
      ["test.doc", "application/msword"],
      [
        "test.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ],
      ["test.xls", "application/vnd.ms-excel"],
      [
        "test.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ],
      ["test.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ];

    for (const [filename, mimeType] of files) {
      const file = new File([new Uint8Array([1])], filename, {
        type: mimeType,
      });
      const formData = new FormData();
      formData.set("file", file);

      const res = await Promise.resolve(
        api.request("/media/upload", {
          method: "POST",
          body: formData,
        })
      );

      expect(res.status).toBe(200);
    }
  });

  it("rejects mismatched upload extensions", async () => {
    const file = new File([new Uint8Array([1])], "test.pdf", {
      type: "image/png",
    });
    const formData = new FormData();
    formData.set("file", file);

    const res = await Promise.resolve(
      api.request("/media/upload", {
        method: "POST",
        body: formData,
      })
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("does not match");
  });

  it("uploads mp4 and mov videos with canonical MIME types and rejects a mismatch", async () => {
    for (const [filename, canonical] of [
      ["clip.mp4", "video/mp4"],
      ["clip.mov", "video/quicktime"],
    ]) {
      for (const type of [canonical, "", "application/octet-stream"]) {
        const formData = new FormData();
        formData.set("file", new File(["fake frames"], filename, { type }));
        const res = await api.request("/media/upload", { method: "POST", body: formData });
        expect(res.status).toBe(200);
        const upload = await res.json();
        expect(upload.mimeType).toBe(canonical);
        expect(await fs.readFile(upload.path, "utf8")).toBe("fake frames");
      }
    }
    const mismatch = new FormData();
    mismatch.set("file", new File(["fake frames"], "clip.mp4", { type: "image/png" }));
    const res = await api.request("/media/upload", { method: "POST", body: mismatch });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("does not match");
  });

  it("uploads JSON, legacy PowerPoint and markdown aliases with canonical browser defaults", async () => {
    for (const [filename, canonical] of [
      ["data.json", "application/json"],
      ["deck.ppt", "application/vnd.ms-powerpoint"],
      ["notes.markdown", "text/markdown"],
    ]) {
      for (const type of [canonical, "", "application/octet-stream"]) {
        const formData = new FormData();
        formData.set("file", new File(["complete document"], filename, { type }));
        const res = await api.request("/media/upload", { method: "POST", body: formData });
        expect(res.status).toBe(200);
        const upload = await res.json();
        expect(upload.mimeType).toBe(canonical);
        expect(await fs.readFile(upload.path, "utf8")).toBe("complete document");
      }
    }
  });

  it("accepts every shared Slack file type through the real gateway upload validator", async () => {
    const { EXTENSION_TO_MIME_TYPES } = await import("@yoplai/shared/media-types");
    const { isSupportedSlackFile } = await import("../../../../packages/extensions/slack/src/utils/attachments.js");
    for (const [extension, [mimeType]] of Object.entries(EXTENSION_TO_MIME_TYPES)) {
      const filename = `attachment.${extension}`;
      const slackSupported = isSupportedSlackFile({ name: filename, mimetype: mimeType });
      expect(slackSupported).toBe(extension !== "svg");
      if (!slackSupported) continue;
      const formData = new FormData();
      formData.set("file", new File(["full file"], filename, { type: mimeType }));
      const response = await api.request("/media/upload", { method: "POST", body: formData });
      expect(response.status).toBe(200);
      expect((await response.json()).mimeType).toBe(mimeType);
    }
  });

  it("accepts allowed extensions when browser MIME is blank", async () => {
    const file = new File([new Uint8Array([1])], "notes.md", { type: "" });
    const formData = new FormData();
    formData.set("file", file);

    const res = await Promise.resolve(
      api.request("/media/upload", {
        method: "POST",
        body: formData,
      })
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.mimeType).toBe("text/markdown");
  });

  it("accepts PowerPoint decks with a blank or generic browser MIME", async () => {
    for (const type of ["", "application/octet-stream"]) {
      const formData = new FormData();
      formData.set("file", new File([new Uint8Array([1])], "deck.pptx", { type }));

      const res = await Promise.resolve(
        api.request("/media/upload", { method: "POST", body: formData })
      );

      expect(res.status).toBe(200);
      expect((await res.json()).mimeType).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    }
  });

  it("rejects a PowerPoint name with a mismatched MIME", async () => {
    const formData = new FormData();
    formData.set("file", new File([new Uint8Array([1])], "deck.pptx", { type: "application/pdf" }));

    const res = await Promise.resolve(
      api.request("/media/upload", { method: "POST", body: formData })
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("does not match");
  });

  it("rejects files larger than 25MB", async () => {
    const file = new File([new Uint8Array(25 * 1024 * 1024 + 1)], "big.txt", {
      type: "text/plain",
    });
    const formData = new FormData();
    formData.set("file", file);

    const res = await Promise.resolve(
      api.request("/media/upload", {
        method: "POST",
        body: formData,
      })
    );

    expect(res.status).toBe(413);
    const json = await res.json();
    expect(json.error).toContain("25MB");
  });

  it("rejects unsupported file types", async () => {
    const file = new File([new Uint8Array([9])], "test.bin", {
      type: "application/x-foo",
    });
    const formData = new FormData();
    formData.set("file", file);

    const res = await Promise.resolve(
      api.request("/media/upload", {
        method: "POST",
        body: formData,
      })
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("Unsupported file");
    expect(Array.isArray(json.allowedTypes)).toBe(true);
  });

  it("downloads registered inbound files", async () => {
    const file = new File([new Uint8Array([5, 6, 7])], "report.csv", {
      type: "text/csv",
    });
    const formData = new FormData();
    formData.set("file", file);

    const uploadRes = await Promise.resolve(
      api.request("/media/upload", {
        method: "POST",
        body: formData,
      })
    );
    const upload = await uploadRes.json();
    const fileId = path.basename(
      upload.filename,
      path.extname(upload.filename)
    );

    const res = await Promise.resolve(api.request(`/media/download/${fileId}`));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="report.csv"'
    );
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(
      new Uint8Array([5, 6, 7])
    );
  });

  it("downloads registered outbound files", async () => {
    await mediaMetadata.ensureMediaDirectories();
    const fileId = "11111111-1111-4111-8111-111111111111";
    const storedFilename = `${fileId}.txt`;
    const filePath = path.join(
      mediaMetadata.MEDIA_OUTBOUND_DIR,
      storedFilename
    );
    await fs.writeFile(filePath, "outbound");
    await mediaMetadata.registerMediaFile({
      direction: "outbound",
      fileId,
      filename: "answer.txt",
      storedFilename,
      path: filePath,
      mimeType: "text/plain",
      size: 8,
    });

    const res = await Promise.resolve(api.request(`/media/download/${fileId}`));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="answer.txt"'
    );
    expect(await res.text()).toBe("outbound");
  });

  it("returns 404 for invalid or unsafe download ids", async () => {
    const invalid = await Promise.resolve(api.request("/media/download/nope"));
    expect(invalid.status).toBe(404);

    await mediaMetadata.ensureMediaDirectories();
    const fileId = "22222222-2222-4222-8222-222222222222";
    await mediaMetadata.registerMediaFile({
      direction: "outbound",
      fileId,
      filename: "evil.txt",
      storedFilename: "../evil.txt",
      path: path.join(tmpDir, "evil.txt"),
      mimeType: "text/plain",
      size: 4,
    });

    const unsafe = await Promise.resolve(
      api.request(`/media/download/${fileId}`)
    );
    expect(unsafe.status).toBe(404);
  });
});
