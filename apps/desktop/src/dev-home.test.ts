import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetConfigPathWarningsForTests } from "@mage/shared/config-path";
import { createDevHome, seedDevHome } from "./dev-home.js";

let root: string;
let userHome: string;
let appData: string;
beforeEach(() => {
  resetConfigPathWarningsForTests();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-dev-home-"));
  userHome = path.join(root, "user");
  appData = path.join(root, "app-data");
  fs.mkdirSync(userHome);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it("uses the default home even when the legacy home exists", () => {
  const legacy = path.join(userHome, ".aihub");
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, "aihub.json"), "{}");
  const selected = createDevHome({ HOME: userHome, AIHUB_HOME: legacy }, [], appData);
  expect(selected).toMatchObject({ mode: "persistent", home: path.join(userHome, ".mage"), userHome });
  seedDevHome(selected, {});
  expect(JSON.parse(fs.readFileSync(path.join(selected.home, "mage.json"), "utf8"))).toMatchObject({
    agents: "$MAGE_HOME/agents/*", gateway: { bind: "loopback" }, ui: { bind: "loopback" },
    oauth: { encryptionKey: "$env:OAUTH_ENCRYPTION_KEY" },
  });
  expect(parseEnv(fs.readFileSync(path.join(selected.home, ".env"), "utf8")).OAUTH_ENCRYPTION_KEY).toMatch(/^[\w-]{43}$/);
});

it("uses the Yoplai source home in place and warns only when a legacy option is selected", () => {
  const legacy = path.join(userHome, ".yoplai");
  const current = path.join(userHome, ".mage");
  fs.mkdirSync(legacy);
  fs.mkdirSync(current);
  fs.writeFileSync(path.join(legacy, "yoplai.json"), "{}");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(createDevHome({ HOME: userHome }, [], appData).home).toBe(legacy);
    expect(createDevHome({ HOME: userHome }, [], appData).home).toBe(legacy);
    fs.writeFileSync(path.join(current, "mage.json"), "{}");
    expect(createDevHome({ HOME: userHome }, [], appData).home).toBe(current);
    expect(createDevHome({ HOME: userHome, YOPLAI_HOME: "~/.yoplai" }, [], appData).home).toBe(legacy);
    expect(createDevHome({ HOME: userHome, MAGE_HOME: "~/.mage", YOPLAI_HOME: "~/.yoplai" }, [], appData).home).toBe(current);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(fs.lstatSync(legacy).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(legacy, "yoplai.json"), "utf8")).toBe("{}");
  } finally { warn.mockRestore(); }
});

it("expands a quoted tilde and isolates user data by home and mode", () => {
  const env = { HOME: userHome, MAGE_HOME: "~/state", MAGE_DESKTOP_DEV_PARENT: root };
  const persistent = createDevHome(env, [], appData);
  expect(persistent.home).toBe(path.join(userHome, "state"));
  expect(createDevHome({ ...env, MAGE_HOME: persistent.home }, [], appData).userData).toBe(persistent.userData);
  expect(createDevHome({ ...env, MAGE_HOME: "~/other" }, [], appData).userData).not.toBe(persistent.userData);
  const fresh = createDevHome(env, ["--fresh"], appData);
  const next = createDevHome({ ...env, MAGE_DESKTOP_FRESH: "1" }, [], appData);
  expect(fresh.mode).toBe("fresh");
  expect(path.dirname(fresh.userHome!)).toBe(root);
  expect(fresh.home).toBe(path.join(fresh.userHome!, "home"));
  seedDevHome(fresh, env);
  expect(fs.existsSync(path.join(fresh.home, "mage.json"))).toBe(true);
  expect(next.mode).toBe("fresh");
  expect(next.home).not.toBe(fresh.home);
  expect(new Set([persistent.userData, fresh.userData, next.userData]).size).toBe(3);
});

it.each(["yoplai.json", "mage.json"])("preserves an older home with %s", (name) => {
  const env = { HOME: userHome, MAGE_HOME: "~/older" };
  const selected = createDevHome(env, [], appData);
  const oldFiles = {
    [name]: '{\r\n  "version":3, "agents":[], "gateway":{"bind":"loopback"}, "ui":{"bind":"loopback"}\r\n}',
    "agents/sample/agent.yaml": "id: sample\nname: Sample\nmodel:\n  provider: openai\n  model: gpt-4o-mini\n",
    "sessions/sample/old.jsonl": '{"type":"session","version":3,"id":"old"}\n',
    ".env": 'export OAUTH_ENCRYPTION_KEY="old-fake-key"\r\nOTHER=value',
  };
  for (const [relative, contents] of Object.entries(oldFiles)) {
    const file = path.join(selected.home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  const warn = vi.fn();
  seedDevHome(selected, env, warn);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("No agent discovery rules"));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("No usable oauth.encryptionKey"));
  for (const [relative, contents] of Object.entries(oldFiles)) {
    expect(fs.readFileSync(path.join(selected.home, relative))).toEqual(Buffer.from(contents));
  }
  if (name === "yoplai.json") expect(fs.existsSync(path.join(selected.home, "mage.json"))).toBe(false);
});

it("appends a key after the original bytes and does not append it twice", () => {
  const env = { HOME: userHome };
  const selected = createDevHome(env, [], appData);
  const envFile = path.join(selected.home, ".env");
  const original = Buffer.from('# OAUTH_ENCRYPTION_KEY=comment\r\nOTHER="OAUTH_ENCRYPTION_KEY=not-a-key"');
  fs.writeFileSync(envFile, original);
  const warn = vi.fn();
  seedDevHome(selected, env, warn);
  const seeded = fs.readFileSync(envFile);
  expect(seeded.subarray(0, original.length)).toEqual(original);
  expect(seeded.subarray(original.length).toString()).toMatch(/^\nOAUTH_ENCRYPTION_KEY=[\w-]{43}\n$/);
  seedDevHome(selected, env, warn);
  expect(fs.readFileSync(envFile)).toEqual(seeded);
  expect(warn).not.toHaveBeenCalled();
});

it.each([undefined, "OTHER=value"])("does not write an OAuth key when the shell supplies it (%j)", (original) => {
  const env = { HOME: userHome, OAUTH_ENCRYPTION_KEY: "test-key" };
  const selected = createDevHome(env, [], appData);
  const envFile = path.join(selected.home, ".env");
  if (original !== undefined) fs.writeFileSync(envFile, original);
  const warn = vi.fn();

  expect(seedDevHome(selected, env, warn)).toBe("OAUTH_ENCRYPTION_KEY");
  expect(warn).not.toHaveBeenCalled();
  if (original === undefined) expect(fs.existsSync(envFile)).toBe(false);
  else expect(fs.readFileSync(envFile, "utf8")).toBe(original);
});

it("warns if the configured OAuth key has no value", () => {
  const env = { HOME: userHome };
  const selected = createDevHome(env, [], appData);
  fs.writeFileSync(path.join(selected.home, "mage.json"), '{"version":3,"oauth":{"encryptionKey":"$env:CUSTOM_KEY"}}');
  const warn = vi.fn();
  expect(seedDevHome(selected, env, warn)).toBe("CUSTOM_KEY");
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("No usable oauth.encryptionKey"));
  warn.mockClear();
  seedDevHome(selected, { ...env, CUSTOM_KEY: "fake-key" }, warn);
  expect(warn).not.toHaveBeenCalled();
});
