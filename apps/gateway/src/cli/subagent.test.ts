import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { Command } from "commander";
import { GatewayConfigSchema, type GatewayConfig } from "@mage/shared";
import { clearConfigCacheForTests, setLoadedConfig } from "../config/index.js";
import {
  createRuntimeSubagentHandlers,
  registerSubagentCommands,
} from "./subagent.js";
import { printSubagentProfiles } from "./subagent-profiles.js";

vi.mock("./user-token.js", () => ({
  loadCachedToken: vi.fn(() => null),
}));

function stubConsoleLog(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
    lines.push(String(line ?? ""));
  });
  return lines;
}

function setTestConfig(extensions?: GatewayConfig["extensions"]): void {
  setLoadedConfig(
    GatewayConfigSchema.parse({
      agents: [],
      extensions,
    })
  );
}

let previousApiUrl: string | undefined;

beforeEach(() => {
  previousApiUrl = process.env.MAGE_API_URL;
});

afterEach(() => {
  if (previousApiUrl === undefined) delete process.env.MAGE_API_URL;
  else process.env.MAGE_API_URL = previousApiUrl;
  clearConfigCacheForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("runtime subagents CLI handlers", () => {
  it("uses the calling conversation and supports explicit report overrides on resume", async () => {
    vi.stubEnv("MAGE_API_URL", "http://localhost:4000");
    vi.stubEnv("MAGE_CONVERSATION_AGENT_ID", "scout");
    vi.stubEnv("MAGE_CONVERSATION_OWNER_ID", "reader");
    vi.stubEnv("MAGE_CONVERSATION_REF", "thread:draft");
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ id: "sar_1" }));
    vi.stubGlobal("fetch", fetch);
    stubConsoleLog();
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    const resume = async (...flags: string[]) => {
      const command = new Command().exitOverride().configureOutput({ writeErr: () => {} });
      registerSubagentCommands(command);
      await command.parseAsync(["subagents", "resume", "sar_1", "--prompt", "Review the draft.", ...flags], { from: "user" });
    };
    try {
      await resume();
      await resume("--report-to", "main", "--report-instruction", "Send the findings.");
      await resume("--report-back");
      await expect(resume("--report-instruction", "Send the findings.")).rejects.toMatchObject({
        message: "error: --report-instruction requires --report-back or --report-to",
      });
      await expect(resume("--report-to", "thread:")).rejects.toMatchObject({
        message: "error: --report-to must be main, thread:<id>, room:<id>, or room:<id>/thread:<id>",
      });
      vi.stubEnv("MAGE_CONVERSATION_AGENT_ID", undefined);
      vi.stubEnv("MAGE_CONVERSATION_OWNER_ID", undefined);
      vi.stubEnv("MAGE_CONVERSATION_REF", undefined);
      await resume();
      await expect(resume("--report-back")).rejects.toMatchObject({
        message: "error: subagent report-back requires Durable Main, a private thread, a room, or a room thread",
      });
      const requests = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(4).fill("http://localhost:4000/api/subagents/sar_1/resume"));
      expect(requests).toEqual([
        { prompt: "Review the draft.", reportBack: { agentId: "scout", owner: "reader", target: "thread:draft" } },
        { prompt: "Review the draft.", reportBack: { agentId: "scout", owner: "reader", target: "main", instruction: "Send the findings." }, enableReportBack: true },
        { prompt: "Review the draft.", reportBack: { agentId: "scout", owner: "reader", target: "thread:draft" }, enableReportBack: true },
        { prompt: "Review the draft." },
      ]);

      let help = "";
      program.configureOutput({ writeOut: (chunk) => { help += chunk; } });
      registerSubagentCommands(program);
      await expect(program.parseAsync(["subagents", "resume", "--help"], { from: "user" })).rejects.toMatchObject({ exitCode: 0 });
      expect(help.replace(/\s+/g, " ")).toContain("reports to the conversation it was called from");
      expect(help).toContain("--report-back");
      expect(help).toContain("--report-to <target>");
      expect(help).toContain("--report-instruction <text>");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("passes the Durable origin and only overrides the destination with --report-to", async () => {
    vi.stubEnv("MAGE_API_URL", "http://localhost:4000");
    vi.stubEnv("MAGE_CONVERSATION_AGENT_ID", "scout");
    vi.stubEnv("MAGE_CONVERSATION_OWNER_ID", "reader");
    vi.stubEnv("MAGE_CONVERSATION_REF", "thread:draft");
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ id: "run-1" }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    stubConsoleLog();
    const start = async (...flags: string[]) => {
      const program = new Command().exitOverride();
      registerSubagentCommands(program);
      await program.parseAsync(["subagents", "start", "--cli", "codex", "--cwd", ".", "--label", "Survey", "--prompt", "Inspect.", ...flags], { from: "user" });
    };
    try {
      await start("--report-back");
      await start("--report-to", "main", "--report-instruction", "Summarize the survey.");
      expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).agentId)).toEqual(["scout", "scout"]);
      const requests = fetch.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body)).reportBack]);
      expect(requests).toEqual([
        ["http://localhost:4000/api/subagents", { agentId: "scout", owner: "reader", target: "thread:draft" }],
        ["http://localhost:4000/api/subagents", { agentId: "scout", owner: "reader", target: "main", instruction: "Summarize the survey." }],
      ]);
      await expect(start("--report-instruction", "Summarize.")).rejects.toMatchObject({
        exitCode: 1, message: expect.stringContaining("requires --report-back"),
      });
      vi.stubEnv("MAGE_CONVERSATION_AGENT_ID", undefined);
      await expect(start("--report-to", "thread:draft")).rejects.toMatchObject({
        exitCode: 1, message: expect.stringContaining("Durable Main, a private thread, a room, or a room thread"),
      });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("start posts to runtime endpoint", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: "sar_1" }), { status: 201 });
    };

    const handlers = createRuntimeSubagentHandlers({
      baseUrl: "http://localhost:4000",
      fetchImpl,
    });

    await handlers.start({
      cli: "codex",
      cwd: "/repo",
      prompt: "hi",
      label: "worker-a",
      parent: "agent-session:lead:main",
      model: "gpt-5.3-codex",
      reasoningEffort: "medium",
    });

    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe("http://localhost:4000/api/subagents");
    const body = JSON.parse(String(calls[0].init?.body ?? "{}"));
    expect(body).toMatchObject({
      cli: "codex",
      cwd: "/repo",
      prompt: "hi",
      label: "worker-a",
      parent: "agent-session:lead:main",
      model: "gpt-5.3-codex",
      reasoningEffort: "medium",
    });
  });

  it("list encodes runtime filters", async () => {
    const calls: Array<{ url: string }> = [];
    const fetchImpl = async (url: string) => {
      calls.push({ url });
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };

    const handlers = createRuntimeSubagentHandlers({
      baseUrl: "http://localhost:4000",
      fetchImpl,
    });

    await handlers.list({
      parent: "board:main",
      status: "running",
      includeArchived: true,
    });

    expect(calls[0].url).toBe(
      "http://localhost:4000/api/subagents?parent=board%3Amain&status=running&includeArchived=true"
    );
  });

  it("sends Authorization header when MAGE_TOKEN is set", async () => {
    vi.stubEnv("MAGE_TOKEN", "test-token-123");
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };

    const handlers = createRuntimeSubagentHandlers({
      baseUrl: "http://localhost:4000",
      fetchImpl,
    });

    await handlers.list({});

    expect(new Headers(calls[0].init?.headers).get("authorization")).toBe(
      "Bearer test-token-123"
    );
  });

  it("omits Authorization header when no token is available", async () => {
    vi.stubEnv("MAGE_TOKEN", "");
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };

    const handlers = createRuntimeSubagentHandlers({
      baseUrl: "http://localhost:4000",
      fetchImpl,
    });

    await handlers.list({});

    expect(new Headers(calls[0].init?.headers).get("authorization")).toBeNull();
  });
});

describe("runtime subagents profiles CLI", () => {
  it("outputs configured profiles", async () => {
    setTestConfig({
      subagents: {
        profiles: [
          {
            name: "Worker",
            cli: "codex",
            model: "gpt-5.3-codex",
            type: "worker",
            runMode: "worktree",
          },
        ],
      },
    });
    const lines = stubConsoleLog();
    const program = new Command();
    program.exitOverride();
    process.env.MAGE_API_URL = "http://localhost:4000";
    registerSubagentCommands(program);

    await program.parseAsync(["node", "mage", "subagents", "profiles"]);

    expect(lines).toEqual(["Worker  codex  gpt-5.3-codex  worker  worktree"]);
  });

  it("outputs raw profile JSON", () => {
    setTestConfig({
      subagents: {
        profiles: [
          {
            name: "Reviewer",
            cli: "claude",
            model: "claude-sonnet",
            type: "reviewer",
            runMode: "none",
          },
        ],
      },
    });
    const lines = stubConsoleLog();

    printSubagentProfiles(true);

    expect(JSON.parse(lines[0])).toEqual([
      {
        name: "Reviewer",
        cli: "claude",
        model: "claude-sonnet",
        type: "reviewer",
        runMode: "none",
      },
    ]);
  });

  it("includes legacy top-level Merger profiles", () => {
    setLoadedConfig(
      GatewayConfigSchema.parse({
        agents: [],
        subagents: [
          {
            name: "Merger",
            cli: "codex",
            model: "gpt-5.5",
            reasoning: "medium",
            type: "merger",
            runMode: "worktree",
          },
        ],
      })
    );
    const lines = stubConsoleLog();

    printSubagentProfiles(false);

    expect(lines).toEqual(["Merger  codex  gpt-5.5  merger  worktree"]);
  });

  it("handles missing or empty profiles", () => {
    setTestConfig();
    const missingLines = stubConsoleLog();

    printSubagentProfiles(false);

    expect(missingLines).toEqual(["No profiles configured"]);
    vi.restoreAllMocks();

    setTestConfig({ subagents: { profiles: [] } });
    const emptyLines = stubConsoleLog();

    printSubagentProfiles(false);

    expect(emptyLines).toEqual(["No profiles configured"]);
  });
});

it("reports back only to the exact calling room conversation", async () => {
  vi.stubEnv("MAGE_API_URL", "http://localhost:4000");
  vi.stubEnv("MAGE_CONVERSATION_AGENT_ID", "scout");
  vi.stubEnv("MAGE_CONVERSATION_OWNER_ID", "reader");
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ id: "run-1" }, { status: 201 }));
  vi.stubGlobal("fetch", fetch);
  stubConsoleLog();
  const start = async (origin: string, ...flags: string[]) => {
    vi.stubEnv("MAGE_CONVERSATION_REF", origin);
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerSubagentCommands(program);
    await program.parseAsync(["subagents", "start", "--cli", "codex", "--cwd", ".", "--label", "Survey", "--prompt", "Inspect.", ...flags], { from: "user" });
  };
  try {
    await start("room:orchard", "--report-back");
    await start("room:orchard/thread:tally", "--report-to", "room:orchard/thread:tally");
    for (const [origin, destination] of [
      ["room:orchard", "room:market"], ["room:orchard", "room:orchard/thread:tally"],
      ["room:orchard/thread:tally", "room:orchard/thread:packing"], ["room:orchard/thread:tally", "room:orchard"],
      ["main", "room:orchard"], ["thread:notes", "room:orchard"],
      ["room:orchard", "main"], ["room:orchard", "thread:notes"],
    ]) await expect(start(origin, "--report-to", destination)).rejects.toThrow("must match the calling room conversation");
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).reportBack.target)).toEqual([
      "room:orchard", "room:orchard/thread:tally",
    ]);
  } finally { vi.unstubAllGlobals(); }
});
