import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  expandHomePlaceholder,
  getDefaultConfigPath,
  readEnv,
  resetConfigPathWarningsForTests,
  resolveConfigPath,
  resolveHomeDir,
  withLegacyEnv,
} from "../config-path.js";

describe("config paths", () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mage-config-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    for (const key of ["MAGE_HOME", "YOPLAI_HOME", "YOPLAI_CONFIG", "MAGE_TOKEN", "YOPLAI_TOKEN", "AIHUB_HOME", "AIHUB_CONFIG", "AIHUB_TOKEN"]) {
      vi.stubEnv(key, undefined);
    }
    resetConfigPathWarningsForTests();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function writeConfig(dir: string, file: string): string {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
    const target = path.join(home, dir, file);
    fs.writeFileSync(target, "{}");
    return target;
  }

  it("uses the Mage env first and warns once per Yoplai variable used", () => {
    vi.stubEnv("MAGE_TOKEN", " new-token ");
    vi.stubEnv("YOPLAI_TOKEN", "old-token");
    vi.stubEnv("YOPLAI_HOME", "~/previous");
    expect(readEnv("MAGE_TOKEN")).toBe("new-token");
    expect(console.warn).not.toHaveBeenCalled();

    vi.stubEnv("MAGE_TOKEN", " ");
    expect(readEnv("TOKEN")).toBe("old-token");
    expect(readEnv("MAGE_TOKEN")).toBe("old-token");
    expect(resolveHomeDir()).toBe(path.join(home, "previous"));
    expect(readEnv("HOME")).toBe("~/previous");
    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("YOPLAI_HOME is deprecated"));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("YOPLAI_TOKEN is deprecated"));
  });

  it("mirrors Mage values over inherited Yoplai values and preserves legacy-only settings", () => {
    const inherited = { MAGE_TOKEN: "new", YOPLAI_TOKEN: "old", MAGE_HOME: " ", YOPLAI_HOME: "/test", OTHER: "unrelated" };
    expect(withLegacyEnv(inherited)).toEqual({
      MAGE_TOKEN: "new", YOPLAI_TOKEN: "new", MAGE_HOME: " ", YOPLAI_HOME: "/test", OTHER: "unrelated",
    });
    expect(inherited.YOPLAI_TOKEN).toBe("old");
  });

  it("looks up the home overrides in order", () => {
    vi.stubEnv("MAGE_HOME", "~/preferred");
    vi.stubEnv("YOPLAI_HOME", "~/old-home");
    vi.stubEnv("YOPLAI_CONFIG", "~/old-config/yoplai.json");
    expect(getDefaultConfigPath()).toBe(path.join(home, "preferred", "mage.json"));
    expect(console.warn).not.toHaveBeenCalled();

    vi.stubEnv("MAGE_HOME", undefined);
    expect(resolveHomeDir()).toBe(path.join(home, "old-home"));
    vi.stubEnv("YOPLAI_HOME", undefined);
    expect(resolveHomeDir()).toBe(path.join(home, "old-config"));
    expect(resolveHomeDir()).toBe(path.join(home, "old-config"));
    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("YOPLAI_CONFIG is deprecated"));
    expect(resolveConfigPath("/tmp/explicit.json")).toBe("/tmp/explicit.json");
  });

  it("prefers the Mage home and filename once they contain a config", () => {
    expect(getDefaultConfigPath()).toBe(path.join(home, ".mage", "mage.json"));
    const legacy = writeConfig(".yoplai", "yoplai.json");
    fs.mkdirSync(path.join(home, ".mage", "mage.json"), { recursive: true });
    expect(getDefaultConfigPath()).toBe(legacy);
    expect(getDefaultConfigPath()).toBe(legacy);
    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`Using legacy ${path.join(home, ".yoplai")};`));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`Using legacy ${legacy};`));

    const legacyName = writeConfig(".mage", "yoplai.json");
    expect(getDefaultConfigPath()).toBe(legacyName);
    fs.rmdirSync(path.join(home, ".mage", "mage.json"));
    const preferred = writeConfig(".mage", "mage.json");
    vi.mocked(console.warn).mockClear();
    expect(getDefaultConfigPath()).toBe(preferred);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("expands Mage and Yoplai placeholders and warns once for Yoplai", () => {
    expect(expandHomePlaceholder("$MAGE_HOME/agents/*", home)).toBe(`${home}/agents/*`);
    expect(console.warn).not.toHaveBeenCalled();
    expect(expandHomePlaceholder("$YOPLAI_HOME/agents/*", home)).toBe(`${home}/agents/*`);
    expect(expandHomePlaceholder("$YOPLAI_HOME", home)).toBe(home);
    expect(expandHomePlaceholder("./$YOPLAI_HOME/agents", home)).toBe("./$YOPLAI_HOME/agents");
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("$YOPLAI_HOME"));
  });

  it("ignores AIHub env, placeholders and config files", () => {
    vi.stubEnv("AIHUB_HOME", "~/old-install");
    vi.stubEnv("AIHUB_CONFIG", "~/old-install/aihub.json");
    vi.stubEnv("AIHUB_TOKEN", "old-token");
    writeConfig(".aihub", "aihub.json");
    writeConfig(".mage", "aihub.json");
    expect(resolveHomeDir()).toBe(path.join(home, ".mage"));
    expect(getDefaultConfigPath()).toBe(path.join(home, ".mage", "mage.json"));
    expect(readEnv("TOKEN")).toBeUndefined();
    expect(expandHomePlaceholder("$AIHUB_HOME/agents/*", home)).toBe("$AIHUB_HOME/agents/*");
    expect(console.warn).not.toHaveBeenCalled();
  });
});
