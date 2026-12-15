import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveConfig } from "./config.js";

describe("cli config", () => {
  let prevHome: string | undefined;
  let prevHomeDir: string | undefined;
  let prevApiUrl: string | undefined;
  let prevUrl: string | undefined;
  let prevToken: string | undefined;
  let tmpHome = "";

  beforeEach(async () => {
    prevHome = process.env.HOME;
    prevHomeDir = process.env.MAGE_HOME;
    prevApiUrl = process.env.MAGE_API_URL;
    prevUrl = process.env.MAGE_URL;
    prevToken = process.env.MAGE_TOKEN;

    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "mage-cli-test-"));
    process.env.HOME = tmpHome;
    process.env.MAGE_HOME = path.join(tmpHome, ".mage");
    delete process.env.MAGE_API_URL;
    delete process.env.MAGE_URL;
    delete process.env.MAGE_TOKEN;
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevHomeDir === undefined) delete process.env.MAGE_HOME;
    else process.env.MAGE_HOME = prevHomeDir;
    if (prevApiUrl === undefined) delete process.env.MAGE_API_URL;
    else process.env.MAGE_API_URL = prevApiUrl;
    if (prevUrl === undefined) delete process.env.MAGE_URL;
    else process.env.MAGE_URL = prevUrl;
    if (prevToken === undefined) delete process.env.MAGE_TOKEN;
    else process.env.MAGE_TOKEN = prevToken;

    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("uses config file when env is missing", async () => {
    await fs.mkdir(process.env.MAGE_HOME!, { recursive: true });
    await fs.writeFile(
      path.join(process.env.MAGE_HOME!, "mage.json"),
      JSON.stringify({ apiUrl: "http://from-file", token: "file-token" })
    );

    expect(resolveConfig()).toEqual({
      apiUrl: "http://from-file",
      token: "file-token",
    });
  });

  it("throws when no API URL is configured", () => {
    expect(() => resolveConfig()).toThrow(/Missing Mage API URL/);
  });

  it("falls back to legacy yoplai.json when mage.json is absent", async () => {
    await fs.mkdir(process.env.MAGE_HOME!, { recursive: true });
    await fs.writeFile(
      path.join(process.env.MAGE_HOME!, "yoplai.json"),
      JSON.stringify({ apiUrl: "http://legacy-file-url", token: "legacy-file-token" })
    );

    expect(resolveConfig()).toEqual({
      apiUrl: "http://legacy-file-url",
      token: "legacy-file-token",
    });
  });
});
