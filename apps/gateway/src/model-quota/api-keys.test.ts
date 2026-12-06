import { describe, expect, it, vi } from "vitest";
import { createApiKeyLister } from "./api-keys.js";

function setup(over: Partial<Parameters<typeof createApiKeyLister>[0]> = {}) {
  const readCli = vi.fn(() => "sk-test-cli");
  const deps = {
    readSaved: vi.fn(() => "sk-test-saved" as string | undefined),
    readEnv: vi.fn(() => "sk-test-env" as string | undefined),
    cliLoginAllowed: vi.fn(() => true),
    readCli,
    ...over,
  };
  return { list: createApiKeyLister(deps), readCli };
}

describe("OpenCode Go API-key sources", () => {
  it("lists saved and env keys and never reads the CLI login when either exists", async () => {
    const { list, readCli } = setup();
    expect(await list("opencode-go")).toEqual(["sk-test-saved", "sk-test-env"]);
    expect(readCli).not.toHaveBeenCalled();
  });

  it("collapses the same key found in two sources to one", async () => {
    const { list } = setup({ readEnv: () => "sk-test-saved" });
    expect(await list("opencode-go")).toEqual(["sk-test-saved"]);
  });

  it("falls back to the CLI login when no other source gives a key", async () => {
    const { list, readCli } = setup({ readSaved: () => undefined, readEnv: () => undefined });
    expect(await list("opencode-go")).toEqual(["sk-test-cli"]);
    expect(readCli).toHaveBeenCalledTimes(1);
  });

  it("does not read the CLI login when the gate is closed", async () => {
    const { list, readCli } = setup({ readSaved: () => undefined, readEnv: () => undefined, cliLoginAllowed: () => false });
    expect(await list("opencode-go")).toEqual([]);
    expect(readCli).not.toHaveBeenCalled();
  });

  it("treats a throwing source as no key and ignores non-literal values", async () => {
    const { list } = setup({
      readSaved: () => { throw new Error("boom"); },
      readEnv: () => "$SECRET",
      readCli: () => "sk-test-cli",
    });
    expect(await list("opencode-go")).toEqual(["sk-test-cli"]);
  });

  it("knows no keys for other providers", async () => {
    const { list } = setup();
    expect(await list("anthropic")).toEqual([]);
  });
});
