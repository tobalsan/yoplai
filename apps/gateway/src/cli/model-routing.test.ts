import { createHash } from "node:crypto";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { registerModelRoutingCommands } from "./model-routing.js";

afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

it("requires --since before reading history", async () => {
  const program = new Command().exitOverride();
  program.configureOutput({ writeErr: () => undefined });
  registerModelRoutingCommands(program);
  await expect(program.parseAsync(["node", "yoplai", "model-routing", "report"]))
    .rejects.toThrow("required option '--since <date>' not specified");
});

it("prints a JSON session row from local history without message text", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routing-cli-"));
  try {
    await fs.mkdir(path.join(dir, "history"));
    await fs.writeFile(path.join(dir, "history/agent-fresh.jsonl"), [
      JSON.stringify({ type: "history", agentId: "agent", sessionId: "fresh", role: "user", timestamp: 1793577600000, content: "PRIVATE-CLI-CANARY" }),
      JSON.stringify({ type: "meta", key: "modelRouteAttempt", value: {
        v: 1, at: 1793577600001, mode: "shadow", tableVersion: "v1", threshold: 0.8, seq: 1,
        userMessageAt: 1793577600000, predicate: { result: "no", probability: 0.1, latencyMs: 2 },
        decision: "none", noLockReason: "predicate-no", actual: "openai/usual", totalMs: 3,
      } }),
    ].join("\n"));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command().exitOverride();
    registerModelRoutingCommands(program, { configDir: dir, agentIds: ["agent"] });
    await program.parseAsync(["node", "yoplai", "model-routing", "report", "--since", "2026-11-01", "--json"]);
    const output = log.mock.calls[0]?.[0] as string;
    expect(JSON.parse(output).sessions).toEqual([
      expect.objectContaining({ owner: "single-user", agent: "agent", session: "fresh", tableVersion: "v1", state: "shadow", actual: "openai/usual" }),
    ]);
    expect(output).not.toContain("PRIVATE-");

    const labelsFile = path.join(dir, "labels.json");
    await fs.writeFile(labelsFile, JSON.stringify({ "agent/fresh": 1, "PRIVATE-LABEL-KEY": 2 }));
    const labeled = { configDir: dir, config: { agents: [{ id: "agent" }] } };
    const args = ["node", "yoplai", "model-routing", "report", "--since", "2026-11-01", "--labels", labelsFile];
    for (const format of [[], ["--json"]]) {
      const command = new Command().exitOverride();
      registerModelRoutingCommands(command, labeled);
      await command.parseAsync([...args, ...format]);
      const report = log.mock.lastCall?.[0] as string;
      expect(report).not.toContain("PRIVATE-");
      if (format.length) {
        expect(JSON.parse(report).labels.sessions).toEqual([{
          owner: "single-user", agent: "agent", session: "fresh", labeledOrdinal: 1,
          recorded: { scorable: true, detectedOrdinal: null, bucket: "never" },
        }]);
      } else {
        expect(report).toContain("## Label scoring");
        expect(report).toContain("| Never detected | 1/1 (100.00%) |");
      }
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it("preserves the legacy Markdown and JSON bytes without labels", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routing-cli-empty-"));
  try {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const [args, hash] of [
      [[], "a12bdf8eb4ecb226502bf52463c15717986ac97330b8e20845d8b7b5cce732f5"],
      [["--json"], "45626eb9dbd5847446d021a1a4095cddf0e81e1bbed16635a8f1ca71346a4443"],
    ] as const) {
      const program = new Command().exitOverride();
      registerModelRoutingCommands(program, { configDir: dir, agentIds: [] });
      await program.parseAsync(["node", "yoplai", "model-routing", "report", "--since", "2026-11-01", ...args]);
      const output = log.mock.lastCall?.[0] as string;
      expect(createHash("sha256").update(output).digest("hex")).toBe(hash);
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it("writes a filtered report to --out with repeatable agents and an exclusive until", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routing-cli-filter-"));
  try {
    await fs.mkdir(path.join(dir, "history"));
    for (const [agent, day] of [["a", "02"], ["b", "03"], ["c", "02"]]) {
      await fs.writeFile(path.join(dir, `history/${agent}-session.jsonl`), [
        JSON.stringify({ type: "history", role: "user", timestamp: Date.parse(`2026-11-${day}T00:00:00Z`), content: "PRIVATE-FILTER-CANARY" }),
        JSON.stringify({ type: "meta", key: "modelRoute", value: {
          version: 1, kind: "usual", mode: "shadow", provider: "openai", model: "usual",
          category: "work", score: 0.7, tableVersion: "v1", reason: "score<0.8", decidedAt: `2026-11-${day}T00:00:01.000Z`,
        } }),
      ].join("\n"));
    }
    const output = path.join(dir, "report.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command().exitOverride();
    registerModelRoutingCommands(program, { configDir: dir, agentIds: ["a", "b", "c"] });
    await program.parseAsync(["node", "yoplai", "model-routing", "report", "--since", "2026-11-01", "--until", "2026-11-03", "--agent", "a", "--agent", "b", "--json", "--out", output]);
    const text = await fs.readFile(output, "utf8");
    expect(JSON.parse(text).sessions.map((row: { agent: string }) => row.agent)).toEqual(["a"]);
    expect(text).not.toContain("PRIVATE-");
    expect(log).not.toHaveBeenCalled();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it.each(["yesterday", "2026-02-30", "2026-11-01junk"])("rejects non-ISO or impossible --since %s", async (date) => {
  const program = new Command().exitOverride();
  program.configureOutput({ writeErr: () => undefined });
  registerModelRoutingCommands(program, { configDir: "/not-read", agentIds: [] });
  await expect(program.parseAsync(["node", "yoplai", "model-routing", "report", "--since", date]))
    .rejects.toThrow("Expected an ISO date");
});

it("rejects missing labels, unknown models, other providers and non-interactive replay without consent", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { ModelRoutingConfigSchema } = await import("@yoplai/shared");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routing-cli-gate-"));
  try {
    const labels = path.join(dir, "labels.json");
    await fs.writeFile(labels, "{}");
    const createClassifier = vi.fn();
    const catalog = { hasClassifierModel: vi.fn((_, model: string) => model === "candidate") };
    const deps = { configDir: dir, config: { agents: [], modelRouting: ModelRoutingConfigSchema.parse({}) },
      catalog, createClassifier };
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const [flags, message] of [
      [["--replay-classifier", "openai/candidate"], "--replay-classifier requires --labels"],
      [["--labels", labels, "--replay-classifier", "openai/unknown", "--yes"], "Unknown classifier model"],
      [["--labels", labels, "--replay-classifier", "anthropic/candidate", "--yes"], "Replay requires an OpenAI classifier"],
      [["--labels", labels, "--replay-classifier", "openai/candidate"], "pass --yes"],
    ] as const) {
      const command = new Command().exitOverride();
      command.configureOutput({ writeErr: () => undefined });
      registerModelRoutingCommands(command, deps);
      await expect(command.parseAsync(["node", "yoplai", "model-routing", "report", "--since", "2026-11-01", ...flags]))
        .rejects.toMatchObject({ message: expect.stringContaining(message), exitCode: 1 });
    }
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("0 sessions"));
    expect(createClassifier).not.toHaveBeenCalled();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it("replays labeled history read-only and prints detection and category outcomes without private text", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { ModelRoutingConfigSchema } = await import("@yoplai/shared");
  const quota = vi.spyOn(await import("../model-routing/quota-reader.js"), "readRoutingQuota");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "routing-cli-replay-"));
  try {
    const now = Date.parse("2026-11-02T00:00:00Z");
    const files = new Map<string, string>();
    async function history(id: string, texts: string[], detected: number | null, owner?: string) {
      const folder = owner ? `sessions/users/${owner}/history` : "history";
      const file = path.join(dir, folder, `agent-${id}.jsonl`);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const entries = texts.map((text, i) => ({ type: "history", role: "user", agentId: "agent",
        sessionId: id, timestamp: now + i, content: text && `PRIVATE-USER-${text}` }));
      const attempts = entries.map((entry, i) => {
        const yes = i + 1 === detected;
        return { type: "meta", key: "modelRouteAttempt", value: {
          v: 1, at: now + i, userMessageAt: entry.timestamp, mode: owner ? "enforce" : "shadow", tableVersion: "v1",
          threshold: 0.8, seq: i + 1, actual: "openai/usual", totalMs: 10, decision: "none",
          noLockReason: yes ? "both-5h-exhausted" : "predicate-no",
          predicate: { result: yes ? "yes" : "no", probability: yes ? 0.9 : 0.1, latencyMs: 1 },
          ...(yes ? { classify: { result: "ok", category: "code", score: 0.9, latencyMs: 5, orders: [null, null] } } : {}),
        } };
      });
      const bytes = [...entries, ...attempts].map((entry) => JSON.stringify(entry)).join("\n");
      await fs.writeFile(file, bytes);
      files.set(path.relative(dir, file), bytes);
    }
    await history("early", ["yes", "unreached"], 2);
    await history("never", ["no", "no"], null);
    await history("timeout", ["timeout", "unreached"], null);
    await history("error", ["error"], null);
    await history("match", ["match"], 1);
    await history("mismatch", ["mismatch"], 1);
    await history("category-unavailable", ["category"], 1);
    await history("empty", ["", "yes"], 2);
    await history("shared", ["unreached"], 1);
    await history("shared", ["unreached"], 1, "other");
    const labels = path.join(dir, "labels.json");
    const values = JSON.stringify({
      "agent/early": 2, "agent/never": 1, "agent/timeout": 1, "agent/error": 1,
      "agent/match": { ordinal: 1, category: "code" },
      "agent/mismatch": { ordinal: 1, category: "writing" },
      "agent/category-unavailable": { ordinal: 1, category: "writing" },
      "agent/empty": 2, "agent/shared": 1, "PRIVATE-LABEL": 1,
    });
    await fs.writeFile(labels, values);
    files.set("labels.json", values);

    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const checkWorkRequest = vi.fn(async ({ text }: { text: string }) => {
      expect(stderr.mock.lastCall?.[0]).toContain("8 sessions");
      const kind = text.replace("PRIVATE-USER-", "");
      if (kind === "error") throw new Error("PRIVATE-PROVIDER");
      if (kind === "timeout") return { status: "unavailable", reason: "timeout", latencyMs: 1 } as const;
      return { status: "ok", isWorkRequest: kind !== "no", probability: 0.9, latencyMs: 1 } as const;
    });
    const classifyCategory = vi.fn(async ({ text }: { text: string }) => {
      if (text === "PRIVATE-USER-category") throw new Error("PRIVATE-CATEGORY-PROVIDER");
      return { status: "ok" as const, category: "code", score: 0.9, probabilities: { code: 0.9 },
        latencyMs: 1, orders: [null, null] as [null, null] };
    });
    const createClassifier = vi.fn(() => ({ checkWorkRequest, classifyCategory }));
    const pick = { provider: "openai", model: "usual", effort: "low" };
    const modelRouting = ModelRoutingConfigSchema.parse({
      floor: ["code"], table: ["code", "writing"].map((id) => ({
        id, definition: id, examples: [id], claude: pick, chatgpt: pick, pool: "either",
      })),
    });
    const deps = {
      configDir: dir, config: { agents: [{ id: "agent", modelRouting: { enabled: true, categories: ["writing"] } }], modelRouting },
      catalog: { hasClassifierModel: (provider: string, model: string) => provider === "openai" && model === "candidate/version" },
      createClassifier,
    };
    for (const flags of [["--json"], []]) {
      checkWorkRequest.mockClear();
      classifyCategory.mockClear();
      const command = new Command().exitOverride();
      registerModelRoutingCommands(command, deps);
      await command.parseAsync(["node", "yoplai", "model-routing", "report", "--since", "2026-11-01",
        "--labels", labels, "--replay-classifier", "openai/candidate/version", "--yes", ...flags]);
      const report = stdout.mock.lastCall?.[0] as string;
      expect(report).not.toContain("PRIVATE-");
      const notice = stderr.mock.lastCall?.[0] as string;
      expect(notice).toContain("8 sessions to the configured OpenAI provider endpoint");
      expect(notice).toContain("15 classifier invocations (12 predicate, 3 category)");
      expect(notice).toContain("18 provider requests excluding retries");
      expect(notice).not.toContain("PRIVATE-");
      expect(checkWorkRequest.mock.calls.map(([input]) => input.text)).toEqual([
        "PRIVATE-USER-yes", "PRIVATE-USER-no", "PRIVATE-USER-no", "PRIVATE-USER-timeout",
        "PRIVATE-USER-error", "PRIVATE-USER-match", "PRIVATE-USER-mismatch", "PRIVATE-USER-category", "PRIVATE-USER-yes",
      ]);
      expect(classifyCategory.mock.calls).toEqual(["match", "mismatch", "category"].map((kind) =>
        [{ agentId: "agent", text: `PRIVATE-USER-${kind}`, categories: ["writing"] }]));
      if (flags.length) {
        const scores = JSON.parse(report).labels;
        expect(scores.counts).toEqual({ read: 10, ambiguous: 1, invalid: 0, unmatched: 1 });
        expect(scores.replay).toMatchObject({
          scorable: 6, notScorable: 2, unavailableReasons: { timeout: 1, provider_error: 1 },
          detection: { exact: { count: 4, denominator: 6 }, early: { count: 1, denominator: 6 },
            late: { count: 0, denominator: 6 }, never: { count: 1, denominator: 6 } },
          categoryAccuracy: { match: { count: 1, denominator: 3 }, mismatch: { count: 1, denominator: 3 },
            classifyUnavailable: { count: 1, denominator: 3 } },
          confusion: [{ label: "code", predicted: "code", count: 1 }, { label: "writing", predicted: "code", count: 1 }],
        });
        expect(scores.sessions[0]).toMatchObject({
          session: "early", labeledOrdinal: 2, recorded: { bucket: "exact", detectedOrdinal: 2 },
          replay: { bucket: "early", detectedOrdinal: 1 },
        });
      } else {
        expect(report).toContain("| Detection | Recorded | Replay |");
        expect(report).toContain("| Match | 1/3 (33.33%) | 1/3 (33.33%) |");
        expect(report).toContain("| Classify unavailable | 0/3 (0.00%) | 1/3 (33.33%) |");
        expect(report).toContain("| writing → code | 2 | 1 |");
        expect(report).toContain("timeout: 1");
      }
    }
    expect(createClassifier).toHaveBeenCalledWith({ ...modelRouting, classifier: { provider: "openai", model: "candidate/version" } });
    expect(quota).not.toHaveBeenCalled();
    const actual = (await fs.readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name))).sort();
    expect(actual).toEqual([...files.keys()].sort());
    for (const [file, bytes] of files) expect(await fs.readFile(path.join(dir, file), "utf8")).toBe(bytes);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
