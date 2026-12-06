import { describe, expect, it } from "vitest";
import { apiKeyIdentity, grokIdentity, extractCodexAccountId, resolveLoginIdentity } from "./identity.js";

const token = (account: string) =>
  `e30.${Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: account },
    })
  ).toString("base64url")}.fixture`;

describe("quota login identity", () => {
  it("binds Codex identity and request account to the token, never stored accountId", () => {
    const credential = {
      type: "oauth",
      access: token("account-a"),
      accountId: "account-b",
    };
    expect(extractCodexAccountId(credential.access)).toBe("account-a");
    const identity = resolveLoginIdentity("openai-codex", credential);
    expect(identity?.provider).toBe("openai-codex");
    expect(identity?.accountRef).toMatch(/^[a-f0-9]{16}$/);
    expect(JSON.stringify(identity)).not.toContain("account-a");
    expect(
      resolveLoginIdentity("openai-codex", {
        type: "oauth",
        access: token("account-b"),
      })
    ).not.toEqual(identity);
    const missingClaim = {
      type: "oauth",
      access: "bad",
      accountId: "account-b",
    };
    expect(resolveLoginIdentity("openai-codex", missingClaim)).toBeUndefined();
    expect(
      resolveLoginIdentity("anthropic", { type: "oauth", access: "fixture" })
    ).toEqual({ provider: "anthropic", accountRef: "host" });
    expect(
      resolveLoginIdentity("anthropic", { type: "api_key" })
    ).toBeUndefined();
    expect(resolveLoginIdentity("openai-codex", undefined)).toBeUndefined();
    expect(resolveLoginIdentity("openai-chatgpt", credential)).toBeUndefined();
  });
});

describe("API-key identity", () => {
  it("is a stable 16-hex hash per key and never contains the key", () => {
    const a = apiKeyIdentity("opencode-go", "sk-test-fixture-a");
    expect(a).toEqual(apiKeyIdentity("opencode-go", "sk-test-fixture-a"));
    expect(a.accountRef).toMatch(/^[0-9a-f]{16}$/);
    expect(a.provider).toBe("opencode-go");
    expect(apiKeyIdentity("opencode-go", "sk-test-fixture-b").accountRef).not.toBe(a.accountRef);
    expect(JSON.stringify(a)).not.toContain("sk-test");
  });
});

describe("Grok identity", () => {
  it("is the first 16 hex of sha256(user_id), independent of any key", () => {
    // printf 'user-1' | shasum -a 256
    expect(grokIdentity("user-1")).toEqual({ provider: "grok", accountRef: "c6c289e49e9c05b2" });
    expect(grokIdentity("user-2").accountRef).not.toBe("c6c289e49e9c05b2");
  });
});
