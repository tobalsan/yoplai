import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_KEYCHAIN_SERVICE,
  createClaudeCodeCliLoginReader,
  parseClaudeCodeCredentials,
  readCodexCliLogin,
  type KeychainRead,
} from "./cli-oauth-login.js";

const NOW = 1_800_000_000; // invented clock (epoch seconds)
const jwt = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-oauth-login-"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("Codex CLI login", () => {
  const write = (value: unknown) =>
    fs.writeFileSync(path.join(home, "auth.json"), typeof value === "string" ? value : JSON.stringify(value));
  const read = () => readCodexCliLogin({ env: { CODEX_HOME: home }, now: NOW });

  it("reads the ChatGPT access token and its expiry", () => {
    const token = jwt({ exp: NOW + 3600 });
    write({ auth_mode: "chatgpt", tokens: { access_token: token, refresh_token: "dummy-refresh", account_id: "a" } });
    expect(read()).toEqual({ accessToken: token, expired: false });
  });

  it("flags an expired token", () => {
    write({ auth_mode: "chatgpt", tokens: { access_token: jwt({ exp: NOW - 1 }) } });
    expect(read()?.expired).toBe(true);
  });

  it("treats a token without exp as live", () => {
    write({ tokens: { access_token: "opaque-token" } });
    expect(read()).toEqual({ accessToken: "opaque-token", expired: false });
  });

  it("ignores an API-key login", () => {
    write({ auth_mode: "apikey", OPENAI_API_KEY: "dummy-key", tokens: { access_token: jwt({ exp: NOW + 60 }) } });
    expect(read()).toBeUndefined();
  });

  it.each([["missing file", null], ["bad JSON", "{"], ["no tokens", { auth_mode: "chatgpt" }]])(
    "returns nothing for %s",
    (_label, value) => {
      if (value !== null) write(value);
      expect(read()).toBeUndefined();
    }
  );

  it("defaults to ~/.codex", () => {
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "t" } }));
    expect(readCodexCliLogin({ home, env: {}, now: NOW })?.accessToken).toBe("t");
  });
});

describe("Claude Code CLI login", () => {
  const creds = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "dummy-access",
        refreshToken: "dummy-refresh",
        expiresAt: (NOW + 3600) * 1000,
        scopes: ["user:inference", "user:profile"],
        ...overrides,
      },
    });

  it("parses the credentials JSON", () => {
    expect(parseClaudeCodeCredentials(creds(), NOW)).toEqual({ accessToken: "dummy-access", expired: false });
    expect(parseClaudeCodeCredentials(creds({ expiresAt: (NOW - 1) * 1000 }), NOW)?.expired).toBe(true);
  });

  it("skips an inference-only setup-token login", () => {
    expect(parseClaudeCodeCredentials(creds({ scopes: ["user:inference"] }), NOW)).toBeUndefined();
  });

  it.each(["", "{", "{}", JSON.stringify({ claudeAiOauth: {} })])("returns nothing for %j", (text) => {
    expect(parseClaudeCodeCredentials(text, NOW)).toBeUndefined();
  });

  it("reads the macOS Keychain item first", async () => {
    const readKeychain = vi.fn<KeychainRead>(async () => ({ ok: true, text: `${creds()}\n` }));
    const read = createClaudeCodeCliLoginReader({ platform: "darwin", home, env: {}, readKeychain });
    expect(await read(NOW)).toEqual({ accessToken: "dummy-access", expired: false });
    expect(readKeychain).toHaveBeenCalledWith(CLAUDE_KEYCHAIN_SERVICE);
  });

  it("falls back to .credentials.json when the Keychain has no item", async () => {
    fs.writeFileSync(path.join(home, ".credentials.json"), creds({ accessToken: "file-access" }));
    const readKeychain = vi.fn<KeychainRead>(async () => ({ ok: false, notFound: true }));
    const read = createClaudeCodeCliLoginReader({ platform: "darwin", env: { CLAUDE_CONFIG_DIR: home }, readKeychain });
    expect((await read(NOW))?.accessToken).toBe("file-access");
    expect(readKeychain).toHaveBeenCalledTimes(1);
  });

  it("waits an hour after a denied Keychain read, so polls cannot re-prompt", async () => {
    const readKeychain = vi.fn<KeychainRead>(async () => ({ ok: false, notFound: false }));
    const read = createClaudeCodeCliLoginReader({ platform: "darwin", home, env: {}, readKeychain });
    expect(await read(NOW)).toBeUndefined();
    expect(await read(NOW + 300)).toBeUndefined();
    expect(readKeychain).toHaveBeenCalledTimes(1);
    await read(NOW + 3600);
    expect(readKeychain).toHaveBeenCalledTimes(2);
  });

  it("shares one Keychain read between overlapping callers", async () => {
    let release!: (value: { ok: true; text: string }) => void;
    const readKeychain = vi.fn<KeychainRead>(() => new Promise((resolve) => (release = resolve)));
    const read = createClaudeCodeCliLoginReader({ platform: "darwin", home, env: {}, readKeychain });
    const both = Promise.all([read(NOW), read(NOW)]);
    release({ ok: true, text: creds() });
    expect((await both).map((login) => login?.accessToken)).toEqual(["dummy-access", "dummy-access"]);
    expect(readKeychain).toHaveBeenCalledTimes(1);
  });

  it("never touches the Keychain off macOS", async () => {
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), creds());
    const readKeychain = vi.fn<KeychainRead>();
    const read = createClaudeCodeCliLoginReader({ platform: "linux", home, env: {}, readKeychain });
    expect((await read(NOW))?.accessToken).toBe("dummy-access");
    expect(readKeychain).not.toHaveBeenCalled();
  });
});
