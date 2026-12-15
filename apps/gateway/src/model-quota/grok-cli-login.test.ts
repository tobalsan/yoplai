import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readGrokCliLogin } from "./grok-cli-login.js";

const NOW = 1_800_000_000; // invented clock (epoch seconds)
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "grok-login-"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const write = (value: unknown, dir = home) =>
  fs.writeFileSync(path.join(dir, "auth.json"), typeof value === "string" ? value : JSON.stringify(value));
const read = (env: Record<string, string> = { GROK_HOME: home }) =>
  readGrokCliLogin({ env, now: NOW });
const entry = (key: string, expiresIn: number, userId: string | null = "user-1") => ({
  key,
  expires_at: iso(NOW + expiresIn),
  ...(userId ? { user_id: userId } : {}),
  refresh_token: "dummy-refresh",
  auth_mode: "oauth",
});

describe("Grok CLI login", () => {
  it("reads a flat auth.json", () => {
    write(entry("dummy-key-a", 3600));
    expect(read()).toEqual({ key: "dummy-key-a", userId: "user-1", expired: false, billing: true });
  });

  it("reads a map keyed issuer::client and takes the latest expires_at", () => {
    write({
      "https://issuer.invalid::client-1": entry("dummy-old", 100, "user-1"),
      "https://issuer.invalid::client-2": entry("dummy-new", 9000, "user-2"),
    });
    expect(read()).toEqual({ key: "dummy-new", userId: "user-2", expired: false, billing: true });
  });

  it.each([
    ["https://auth.x.ai", true],
    ["https://x.ai", true],
    ["https://cursor.com", false],
    ["https://auth.x.ai.evil.invalid", false],
    ["not a url", false],
  ])("marks a login from issuer %s as billing=%s", (issuer, billing) => {
    write({ ...entry("dummy-key-a", 3600), oidc_issuer: issuer });
    expect(read()).toMatchObject({ billing });
  });

  it("takes the Cursor sign-in when it expires last, as the CLI now does", () => {
    write({
      "https://auth.x.ai::client": { ...entry("dummy-xai", -100), oidc_issuer: "https://auth.x.ai" },
      "cursor::session": { ...entry("dummy-cursor", 9000), oidc_issuer: "https://cursor.com" },
    });
    expect(read()).toEqual({ key: "dummy-cursor", userId: "user-1", expired: false, billing: false });
  });

  it("flags an expired login", () => {
    write(entry("dummy-key-a", -1));
    expect(read()).toMatchObject({ expired: true });
    write(entry("dummy-key-a", 0));
    expect(read()).toMatchObject({ expired: true });
  });

  it("never returns the refresh token", () => {
    write(entry("dummy-key-a", 3600));
    expect(JSON.stringify(read())).not.toContain("dummy-refresh");
  });

  it("falls back to ~/.grok under the given home", () => {
    fs.mkdirSync(path.join(home, ".grok"));
    write(entry("dummy-key-a", 3600), path.join(home, ".grok"));
    expect(readGrokCliLogin({ home, env: {}, now: NOW })).toMatchObject({ key: "dummy-key-a" });
  });

  it.each([
    ["missing file", () => undefined],
    ["bad JSON", () => write("{nope")],
    ["no key", () => write({ ...entry("x", 100), key: undefined })],
    ["no user_id", () => write(entry("dummy-key-a", 100, null))],
    ["empty map", () => write({})],
  ])("returns undefined for %s", (_name, setup) => {
    setup();
    expect(read()).toBeUndefined();
  });
});
