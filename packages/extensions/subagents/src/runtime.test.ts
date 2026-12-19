import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SubagentChangedEvent } from "@mage/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitSubagentResult,
  buildArgs,
  getSubagentLogs,
  getSubagentRun,
  interruptSubagentRun,
  listSubagentRuns,
  resumeSubagentRun,
  startSubagentRun,
  waitForSubagentAttempt,
  waitForSubagentBackgroundWork,
  __subagentTestHooks,
} from "./runtime.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

let tempDir: string;
const pendingRuns = new Set<string>();

const runtimeOptions = () => ({
  dataDir: tempDir,
  emit: (event: SubagentChangedEvent) => {
    if (event.status === "running" || event.status === "starting") {
      pendingRuns.add(event.runId);
    } else {
      pendingRuns.delete(event.runId);
    }
  },
});

async function writeRun(
  runId: string,
  lines: string[],
  progress?: { latestOutput?: string },
  configOverrides: Record<string, unknown> = {},
  stateOverrides: Record<string, unknown> = {}
) {
  const runDir = path.join(tempDir, "sessions", "subagents", "runs", runId);
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(
    path.join(runDir, "config.json"),
    JSON.stringify({
      id: runId,
      label: "Worker",
      cli: "codex",
      cwd: tempDir,
      prompt: "test",
      createdAt: "2026-04-27T00:00:00.000Z",
      archived: false,
      ...configOverrides,
    }),
    "utf8"
  );
  await fs.writeFile(
    path.join(runDir, "state.json"),
    JSON.stringify({
      startedAt: "2026-04-27T00:00:00.000Z",
      status: "done",
      exitCode: 0,
      ...stateOverrides,
    }),
    "utf8"
  );
  if (progress) {
    await fs.writeFile(
      path.join(runDir, "progress.json"),
      JSON.stringify(progress),
      "utf8"
    );
  }
  await fs.writeFile(path.join(runDir, "logs.jsonl"), lines.join("\n"), "utf8");
}

describe("subagent runtime logs", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mage-subagents-"));
  });

  afterEach(async () => {
    __subagentTestHooks.sessionWriteGate = undefined;
    __subagentTestHooks.onFinishQueued = undefined;
    __subagentTestHooks.failNextSessionWrite = false;
    __subagentTestHooks.failNextTerminalWrite = false;
    // Active-work clearing precedes persistence; the terminal event settles it.
    await vi.waitFor(() => expect([...pendingRuns]).toEqual([]), {
      timeout: 5_000,
    });
    // Drain floating persistence/finalization chains before removing the tree.
    await waitForSubagentBackgroundWork();
    // A straggler chain resolved between the drain and rm can briefly recreate
    // a directory mid-removal; retry that narrow window instead of flaking.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rm(tempDir, { recursive: true, force: true });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOTEMPTY" || attempt >= 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  });

  it.each([
    ["codex", '{"type":"thread.started","thread_id":"test-session"}', '{"type":"item.completed","item":{"type":"agent_message","text":"Checking the draft"}}'],
    ["claude", '{"type":"system","session_id":"test-session"}', '{"type":"assistant","message":{"content":[{"type":"text","text":"Checking the draft"}]}}'],
    ["pi", '{"type":"session","id":"test-session"}', '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Checking the draft"}]}}'],
  ] as const)("reads split %s events and flushes the last line at exit", async (cli, session, update) => {
    const bin = path.join(tempDir, "bin");
    await fs.mkdir(bin);
    const split = (line: string, format: string) =>
      `printf '%s' '${line.slice(0, 15)}'\nsleep 0.15\nprintf '${format}' '${line.slice(15)}'`;
    await fs.writeFile(
      path.join(bin, cli),
      `#!/bin/sh\n${split(session, "%s\\n")}\n${split(update, "%s")}\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    const options = runtimeOptions();
    try {
      const run = await startSubagentRun(options, { cli, cwd: tempDir, label: "Draft", prompt: "Check it." });
      await waitForSubagentAttempt(run.id, run.startedAt);
      const done = await getSubagentRun(options, run.id);
      expect(done).toMatchObject({
        status: "done",
        cliSessionId: "test-session",
        updates: [{ kind: "text", text: "Checking the draft" }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { cli: "opencode", binary: "opencode", fixture: "opencode-2.5.1", sessionId: "ses_example", flag: "-s", tool: "shell", progress: "The canopy is ready." },
    { cli: "grok", binary: "grok", fixture: "grok-2.0.15", sessionId: "session-example", flag: "-r", tool: "shell", progress: "The canopy check is complete." },
    { cli: "antigravity", binary: "agy", fixture: "agy-1.5.31", sessionId: "00000000-0000-4000-8000-000000000001", flag: "--conversation", tool: "run_command", progress: null },
  ] as const)("reads $cli answers and resumes the same session for an async report", async ({
    cli, binary, fixture, sessionId, flag, tool, progress,
  }) => {
    const readFixture = (suffix = "") =>
      fs.readFile(new URL(`./fixtures/${fixture}${suffix}.jsonl`, import.meta.url), "utf8");
    const plain = (await readFixture()).trimEnd();
    const withTool = await readFixture("-tool");
    const bin = path.join(tempDir, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, binary), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("Check the marker.")) {
  const index = args.indexOf(${JSON.stringify(flag)});
  if (index < 0 || args[index + 1] !== ${JSON.stringify(sessionId)}) process.exit(2);
  process.stdout.write(${JSON.stringify(withTool)});
} else {
  process.stdout.write(${JSON.stringify(plain.slice(0, 15))});
  setTimeout(() => process.stdout.write(${JSON.stringify(plain.slice(15))}), 30);
}
`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    const report = vi.fn();
    const options = { ...runtimeOptions(), report };
    try {
      const run = await startSubagentRun(options, {
        cli, cwd: tempDir, label: "Scout", prompt: "Check the canopy.",
        mode: "sync", sessionId: "parent-session", agentId: "scout",
      });
      await expect(awaitSubagentResult(options, run)).resolves.toMatchObject({
        status: "done", output: "The canopy is ready.",
      });
      const done = await getSubagentRun(options, run.id);
      expect(done).toMatchObject({ cliSessionId: sessionId, latestOutput: "The canopy is ready." });
      expect(done?.updates?.map(({ kind, text }) => ({ kind, text }))).toEqual(
        progress ? [{ kind: "text", text: progress }] : [],
      );

      const resumed = await resumeSubagentRun(options, run.id, {
        prompt: "Check the marker.",
        native: { mode: "async", sessionId: "parent-session", agentId: "scout" },
        reportBack: { agentId: "scout", owner: "local", target: "main" },
      });
      await waitForSubagentAttempt(run.id, resumed.startedAt);
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      expect(report).toHaveBeenCalledWith(expect.objectContaining({
        status: "done", output: "The marker is present.", target: "main",
      }));
      const { events } = await getSubagentLogs(options, run.id, 0);
      expect(events).toContainEqual(expect.objectContaining({
        type: "user", text: "Check the marker.", ts: expect.any(String),
      }));
      expect(events).toContainEqual(expect.objectContaining({
        type: "tool_output", text: expect.stringContaining("sample-marker"),
        tool: expect.objectContaining({ name: tool }),
      }));
      expect(events.every(({ type }) =>
        ["user", "assistant", "result", "tool_call", "tool_output"].includes(type)
      )).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("names the missing Antigravity binary", async () => {
    vi.stubEnv("PATH", "");
    const stat = (await vi.importActual<typeof fs>("node:fs/promises")).stat;
    const statMock = vi.mocked(fs.stat).mockImplementation((...args) => {
      if (typeof args[0] === "string" && path.basename(args[0]) === "agy") {
        return Promise.reject(Object.assign(new Error("Fixture binary is absent"), { code: "ENOENT" }));
      }
      return stat(...args);
    });
    try {
      await expect(startSubagentRun(runtimeOptions(), {
        cli: "antigravity", cwd: tempDir, label: "Scout", prompt: "Check the canopy.",
      })).rejects.toThrow("antigravity CLI not found (looked for `agy`)");
    } finally {
      statMock.mockImplementation(stat);
      vi.unstubAllEnvs();
    }
  });

  it("publishes the latest bounded progress while the child is quiet and clears it on resume", async () => {
    const bin = path.join(tempDir, "bin");
    await fs.mkdir(bin);
    const message = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
    const output = [
      ...Array.from({ length: 20 }, (_, i) => message(`Checking item ${i + 1}`)),
      message("Checking item 20"),
      '{"type":"item.started","item":{"type":"command_execution","command":"curl --header invented-secret"}}',
      '{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"invented-secret"}}',
    ];
    await fs.writeFile(path.join(bin, "codex"), `#!/bin/sh
case "$*" in *"Quiet resume"*) exec sleep 4;; esac
echo '${message("Preparing the scan")}'
sleep 0.2
${output.map((line) => `echo '${line}'`).join("\n")}
echo invented-secret >&2
exec sleep 4
`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    const events: Array<Promise<Awaited<ReturnType<typeof getSubagentRun>>>> = [];
    const base = runtimeOptions();
    const options = { ...base, emit(event: SubagentChangedEvent) {
      base.emit(event);
      if (event.status === "running") events.push(getSubagentRun(base, event.runId));
    } };
    let runId: string | undefined;
    try {
      const run = await startSubagentRun(options, { cli: "codex", cwd: tempDir, label: "Scan", prompt: "Scan the draft." });
      runId = run.id;
      const snapshot = await vi.waitFor(async () => {
        const latest = (await Promise.all(events)).at(-1);
        expect(latest).toMatchObject({ status: "running" });
        expect(latest?.updates?.at(-1)?.text).toBe("Running curl");
        return latest;
      }, { timeout: 1_800 });
      expect(snapshot?.updates?.map(({ text }) => text)).toEqual([
        ...Array.from({ length: 19 }, (_, i) => `Checking item ${i + 2}`),
        "Running curl",
      ]);
      await interruptSubagentRun(options, run.id);
      const resumed = await resumeSubagentRun(options, run.id, { prompt: "Quiet resume" });
      expect(resumed.updates).toEqual([]);
    } finally {
      if (runId) await interruptSubagentRun(options, runId);
      vi.unstubAllEnvs();
    }
  });

  it("reports the end of a completed Codex answer to its original target", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    const answer = JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "Discard this opening. " + "z".repeat(1996) + " END" },
    });
    await fs.writeFile(
      path.join(binDir, "codex"),
      `#!/bin/sh\necho '${answer}'\necho '{"type":"turn.completed"}'\n`,
      { mode: 0o755 }
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    try {
      const report = vi.fn();
      const run = await startSubagentRun({ ...runtimeOptions(), report }, {
        cli: "codex",
        cwd: tempDir,
        prompt: "Private setup prompt.",
        label: "Survey",
        reportBack: { agentId: "scout", owner: "local", target: { threadId: "draft" }, instruction: "Summarize the findings." },
      });
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      expect(report).toHaveBeenCalledWith({
        agentId: "scout",
        owner: "local",
        target: { threadId: "draft" },
        label: "Survey",
        requestId: `subagent:${run.id}:${run.startedAt}`,
        attempt: run.startedAt,
        finishedAt: (await getSubagentRun(runtimeOptions(), run.id))?.finishedAt,
        runId: run.id,
        status: "done",
        instruction: "Summarize the findings.",
        output: `${"z".repeat(1996)} END`,
        text: `Subagent Survey (${run.id}) finished with status done.\nInstruction: Summarize the findings.\n\n${"z".repeat(1996)} END\n\nUse the subagent tool with action "status" or "logs" and runId "${run.id}".`,
      });
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("reports interrupted even after the signaled child exits", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(
      path.join(binDir, "codex"),
      '#!/bin/sh\necho \'{"type":"item.completed","item":{"type":"agent_message","text":"Partial survey."}}\'\nexec sleep 30\n',
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    const report = vi.fn();
    const options = { ...runtimeOptions(), report };
    const run = await startSubagentRun(options, {
      cli: "codex",
      cwd: tempDir,
      prompt: "Survey the sample.",
      label: "Survey",
      reportBack: { agentId: "scout", owner: "local", target: "main", instruction: "Review the partial survey." },
    });
    try {
      await vi.waitFor(async () => {
        expect((await getSubagentLogs(options, run.id, 0)).events).toContainEqual(
          expect.objectContaining({ text: "Partial survey." })
        );
      });
      await interruptSubagentRun(options, run.id);
      expect(report).toHaveBeenCalledWith(expect.objectContaining({
        target: "main",
        label: "Survey",
        runId: run.id, status: "interrupted", instruction: "Review the partial survey.", output: "Partial survey.",
        text: `Subagent Survey (${run.id}) finished with status interrupted.\nInstruction: Review the partial survey.\n\nPartial survey.\n\nUse the subagent tool with action "status" or "logs" and runId "${run.id}".`,
      }));
      await vi.waitFor(() => expect(() => process.kill(run.pid!, 0)).toThrow());
      await interruptSubagentRun(options, run.id);
      expect(report).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports a resumed failure without repeating the preceding attempt's answer or either prompt", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    const codex = path.join(binDir, "codex");
    await fs.writeFile(codex,
      '#!/bin/sh\necho \'{"type":"item.completed","item":{"type":"agent_message","text":"First answer."}}\'\n',
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    try {
      const report = vi.fn();
      const options = { ...runtimeOptions(), report };
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "First prompt.", label: "Index",
        reportBack: { agentId: "scout", owner: "local", target: "main" },
      });
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      await fs.writeFile(codex, "#!/bin/sh\nexit 17\n", { mode: 0o755 });
      const resumed = await resumeSubagentRun(options, run.id, { prompt: "Second prompt." });
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
      expect(report).toHaveBeenNthCalledWith(1, expect.objectContaining({
        requestId: `subagent:${run.id}:${run.startedAt}`,
        text: `Subagent Index (${run.id}) finished with status done.\n\nFirst answer.\n\nUse the subagent tool with action "status" or "logs" and runId "${run.id}".`,
      }));
      expect(resumed.startedAt).not.toBe(run.startedAt);
      expect(report).toHaveBeenNthCalledWith(2, expect.objectContaining({
        requestId: `subagent:${run.id}:${resumed.startedAt}`,
        runId: run.id, status: "error", error: "process exited (code 17)", output: "(no output)",
        text: `Subagent Index (${run.id}) finished with status error.\nError: process exited (code 17)\n\n(no output)\n\nUse the subagent tool with action "status" or "logs" and runId "${run.id}".`,
      }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("moves reports between Main and a thread and keeps the last destination for a terminal resume", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(path.join(binDir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    try {
      const report = vi.fn();
      const options = { ...runtimeOptions(), report };
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "Start survey.", label: "Survey",
        reportBack: { agentId: "scout", owner: "local", target: "main", instruction: "Summarize the survey." },
      });
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));

      await resumeSubagentRun(options, run.id, {
        prompt: "Inspect the draft.",
        reportBack: { agentId: "reviewer", owner: "local", target: { threadId: "draft" } },
      });
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
        agentId: "reviewer", target: { threadId: "draft" },
      }));
      expect(report.mock.lastCall?.[0]).not.toHaveProperty("instruction");
      const configPath = path.join(tempDir, "sessions", "subagents", "runs", run.id, "config.json");
      expect(JSON.parse(await fs.readFile(configPath, "utf8")).reportBack).toEqual({
        agentId: "reviewer", owner: "local", target: { threadId: "draft" },
      });

      await resumeSubagentRun(options, run.id, { prompt: "Check it again." });
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(3));
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
        agentId: "reviewer", target: { threadId: "draft" },
      }));

      await resumeSubagentRun(options, run.id, {
        prompt: "Finish the survey.",
        reportBack: { agentId: "scout", owner: "local", target: "main", instruction: "List the findings." },
      });
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(4));
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
        agentId: "scout", target: "main", instruction: "List the findings.",
      }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a quiet run silent until a resume explicitly enables reporting", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(path.join(binDir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    try {
      await writeRun("sar_quiet", [], undefined, { owner: "reader" });
      const report = vi.fn();
      const options = { ...runtimeOptions(), report };
      const reportBack = { agentId: "scout", owner: "reader", target: { threadId: "draft" } };
      const input = { prompt: "Check the draft.", owner: "reader", reportBack };
      await resumeSubagentRun(options, "sar_quiet", input);
      await vi.waitFor(() => expect(pendingRuns.size).toBe(0));
      expect(report).not.toHaveBeenCalled();

      await resumeSubagentRun(options, "sar_quiet", { ...input, enableReportBack: true });
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      expect(report).toHaveBeenCalledWith(expect.objectContaining({
        agentId: "scout", owner: "reader", target: { threadId: "draft" },
      }));
      await expect(resumeSubagentRun(options, "sar_quiet", {
        prompt: "Redirect the report.",
        owner: "visitor",
        reportBack: { agentId: "scout", owner: "visitor", target: "main" },
      })).rejects.toThrow("Subagent not found");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["starting", "Review the draft.", "Subagent run is active"],
    ["done", " ", "prompt is required"],
  ] as const)("preserves the stored destination when a %s run rejects a resume", async (status, prompt, error) => {
    const reportBack = { agentId: "scout", owner: "reader", target: "main" };
    await writeRun("sar_rejected", [], undefined, { owner: "reader", reportBack }, { status });
    await expect(resumeSubagentRun(runtimeOptions(), "sar_rejected", {
      prompt,
      owner: "reader",
      reportBack: { ...reportBack, target: { threadId: "draft" } },
    })).rejects.toThrow(error);
    const configPath = path.join(tempDir, "sessions", "subagents", "runs", "sar_rejected", "config.json");
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).reportBack.target).toBe("main");
  });

  it("lets only the run owner enable reporting during concurrent resumes", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(path.join(binDir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    try {
      await writeRun("sar_quiet", [], undefined, { owner: "reader" });
      const report = vi.fn();
      const options = { ...runtimeOptions(), report };
      const results = await Promise.allSettled(["reader", "visitor"].map((owner) =>
        resumeSubagentRun(options, "sar_quiet", {
          prompt: "Check the draft.",
          owner,
          reportBack: { agentId: "scout", owner, target: { threadId: owner } },
          enableReportBack: true,
        })
      ));
      await vi.waitFor(() => expect(pendingRuns.size).toBe(0));
      expect(results).toContainEqual({ status: "rejected", reason: expect.objectContaining({ message: "Subagent not found: sar_quiet" }) });
      expect(report).toHaveBeenCalledTimes(1);
      expect(results[0]?.status).toBe("fulfilled");
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ owner: "reader", target: { threadId: "reader" } }));
      const configPath = path.join(tempDir, "sessions", "subagents", "runs", "sar_quiet", "config.json");
      expect(JSON.parse(await fs.readFile(configPath, "utf8")).reportBack.owner).toBe("reader");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects a retargeting resume until the exited child has finished its report", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(path.join(binDir, "codex"), [
      "#!/bin/sh",
      // One session line is enough: the persistence barrier below holds the
      // session-ID write so the already-exited child's finalizer stays queued.
      'echo \'{"type":"thread.started","thread_id":"survey-session"}\'',
      'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"Main survey complete."}}\'',
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let gateHit = false;
    __subagentTestHooks.sessionWriteGate = () => {
      gateHit = true;
      return gate;
    };
    try {
      const report = vi.fn();
      const options = { ...runtimeOptions(), report };
      const started = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "Start survey.", label: "Survey",
        reportBack: { agentId: "scout", owner: "local", target: "main" },
      });
      // The child has exited, but its report cannot finalize until the gated
      // session-ID write completes — deterministically, without message spam.
      await vi.waitFor(() => expect(gateHit).toBe(true));
      const resume = {
        prompt: "Review the private draft.",
        reportBack: { agentId: "scout", owner: "local", target: { threadId: "draft" } },
      };
      await expect(resumeSubagentRun(options, started.id, resume)).rejects.toThrow("Subagent run is active");
      expect(report).not.toHaveBeenCalled();
      releaseGate();
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
        target: "main", output: "Main survey complete.",
      }));
      await resumeSubagentRun(options, started.id, resume);
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ target: { threadId: "draft" } }));
    } finally {
      releaseGate();
      __subagentTestHooks.sessionWriteGate = undefined;
      vi.unstubAllEnvs();
    }
  });

  it("commits one interrupted state, history entry, and report when interrupt beats the exit", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(path.join(binDir, "codex"), [
      "#!/bin/sh",
      'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"Partial survey."}}\'',
      "exec sleep 30",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    try {
      const report = vi.fn();
      const options = { ...runtimeOptions(), report };
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "Survey the sample.", label: "Survey",
        reportBack: { agentId: "scout", owner: "local", target: "main", instruction: "Review the partial survey." },
      });
      await vi.waitFor(async () => {
        expect((await getSubagentLogs(options, run.id, 0)).events).toContainEqual(
          expect.objectContaining({ text: "Partial survey." })
        );
      });
      const interrupted = await interruptSubagentRun(options, run.id);
      expect(interrupted.status).toBe("interrupted");
      // Let the signaled child's straggler exit handler run to completion.
      await vi.waitFor(() => expect(() => process.kill(run.pid!, 0)).toThrow());
      await waitForSubagentAttempt(run.id, run.startedAt);
      await waitForSubagentBackgroundWork();
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(expect.objectContaining({
        runId: run.id, status: "interrupted", output: "Partial survey.",
      }));
      const state = JSON.parse(await fs.readFile(
        path.join(tempDir, "sessions", "subagents", "runs", run.id, "state.json"), "utf8"));
      expect(state.status).toBe("interrupted");
      const history = (await fs.readFile(
        path.join(tempDir, "sessions", "subagents", "runs", run.id, "history.jsonl"), "utf8"))
        .split("\n").filter(Boolean);
      expect(history).toHaveLength(2);
      expect(history.filter((line) => JSON.parse(line).type === "subagent.finished")).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the exited state, history entry, and report when interrupt arrives late", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(path.join(binDir, "codex"), [
      "#!/bin/sh",
      'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"Final answer."}}\'',
      "exit 0",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    try {
      const report = vi.fn();
      const options = { ...runtimeOptions(), report };
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "Survey the sample.", label: "Survey",
        reportBack: { agentId: "scout", owner: "local", target: "main" },
      });
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      expect(report).toHaveBeenCalledWith(expect.objectContaining({
        runId: run.id, status: "done", output: "Final answer.",
      }));
      const done = await interruptSubagentRun(options, run.id);
      expect(done.status).toBe("done");
      await waitForSubagentBackgroundWork();
      expect(report).toHaveBeenCalledTimes(1);
      const state = JSON.parse(await fs.readFile(
        path.join(tempDir, "sessions", "subagents", "runs", run.id, "state.json"), "utf8"));
      expect(state.status).toBe("done");
      const history = (await fs.readFile(
        path.join(tempDir, "sessions", "subagents", "runs", run.id, "history.jsonl"), "utf8"))
        .split("\n").filter(Boolean);
      expect(history.filter((line) => JSON.parse(line).type === "subagent.finished")).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never restores running from a session-ID write queued against interrupt", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(path.join(binDir, "codex"), [
      "#!/bin/sh",
      'echo \'{"type":"thread.started","thread_id":"late-session"}\'',
      "sleep 30",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let gateHit = false;
    __subagentTestHooks.sessionWriteGate = () => {
      gateHit = true;
      return gate;
    };
    try {
      const report = vi.fn();
      const options = { ...runtimeOptions(), report };
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "Survey the sample.", label: "Survey",
        reportBack: { agentId: "scout", owner: "local", target: "main" },
      });
      // The session-ID write holds the per-run queue; wait until the interrupt
      // has actually queued behind it before releasing the gate.
      await vi.waitFor(() => expect(gateHit).toBe(true));
      let resolveInterruptQueued!: () => void;
      const interruptQueued = new Promise<void>((resolve) => {
        resolveInterruptQueued = resolve;
      });
      __subagentTestHooks.onFinishQueued = (id, status) => {
        if (id === run.id && status === "interrupted") resolveInterruptQueued();
      };
      const pending = interruptSubagentRun(options, run.id);
      await interruptQueued;
      releaseGate();
      const interrupted = await pending;
      expect(interrupted.status).toBe("interrupted");
      await waitForSubagentAttempt(run.id, run.startedAt);
      await waitForSubagentBackgroundWork();
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(expect.objectContaining({
        runId: run.id, status: "interrupted",
      }));
      const state = JSON.parse(await fs.readFile(
        path.join(tempDir, "sessions", "subagents", "runs", run.id, "state.json"), "utf8"));
      expect(state.status).toBe("interrupted");
      const history = (await fs.readFile(
        path.join(tempDir, "sessions", "subagents", "runs", run.id, "history.jsonl"), "utf8"))
        .split("\n").filter(Boolean);
      expect(history.filter((line) => JSON.parse(line).type === "subagent.finished")).toHaveLength(1);
    } finally {
      releaseGate();
      __subagentTestHooks.sessionWriteGate = undefined;
      __subagentTestHooks.onFinishQueued = undefined;
      vi.unstubAllEnvs();
    }
  });

  it("reports the interrupt when the child exits while persistence is still draining", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    // The child exits at once; the session-ID write below holds the queue so
    // the exit finalizer cannot commit before an interrupt racing the drain.
    await fs.writeFile(path.join(binDir, "codex"), [
      "#!/bin/sh",
      'echo \'{"type":"thread.started","thread_id":"drain-session"}\'',
      'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"Survey done."}}\'',
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let gateHit = false;
    __subagentTestHooks.sessionWriteGate = () => {
      gateHit = true;
      return gate;
    };
    try {
      const report = vi.fn();
      const options = { ...runtimeOptions(), report };
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "Survey the sample.", label: "Survey",
        reportBack: { agentId: "scout", owner: "local", target: "main", instruction: "Wrap it up." },
      });
      await vi.waitFor(() => expect(gateHit).toBe(true));
      // The child has already exited while its finalizer is still waiting on
      // the gated session-ID write; wait until the interrupt has queued on the
      // per-run lock before releasing the gate so it deterministically wins.
      await vi.waitFor(() => expect(() => process.kill(run.pid!, 0)).toThrow());
      let resolveInterruptQueued!: () => void;
      const interruptQueued = new Promise<void>((resolve) => {
        resolveInterruptQueued = resolve;
      });
      __subagentTestHooks.onFinishQueued = (id, status) => {
        if (id === run.id && status === "interrupted") resolveInterruptQueued();
      };
      const pending = interruptSubagentRun(options, run.id);
      await interruptQueued;
      releaseGate();
      const interrupted = await pending;
      expect(interrupted.status).toBe("interrupted");
      await waitForSubagentAttempt(run.id, run.startedAt);
      await waitForSubagentBackgroundWork();
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(expect.objectContaining({
        runId: run.id, status: "interrupted", output: "Survey done.",
      }));
      const state = JSON.parse(await fs.readFile(
        path.join(tempDir, "sessions", "subagents", "runs", run.id, "state.json"), "utf8"));
      expect(state.status).toBe("interrupted");
      const history = (await fs.readFile(
        path.join(tempDir, "sessions", "subagents", "runs", run.id, "history.jsonl"), "utf8"))
        .split("\n").filter(Boolean);
      expect(history.filter((line) => JSON.parse(line).type === "subagent.finished")).toHaveLength(1);
    } finally {
      releaseGate();
      __subagentTestHooks.sessionWriteGate = undefined;
      __subagentTestHooks.onFinishQueued = undefined;
      vi.unstubAllEnvs();
    }
  });

  it("retries the same session ID after a failed first session-ID write", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    // The child repeats its session id; the first write fails, the repeat retries.
    await fs.writeFile(path.join(binDir, "codex"), [
      "#!/bin/sh",
      'echo \'{"type":"thread.started","thread_id":"retry-session"}\'',
      'echo \'{"type":"thread.started","thread_id":"retry-session"}\'',
      'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"Done."}}\'',
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    __subagentTestHooks.failNextSessionWrite = true;
    const warn = vi.fn();
    try {
      const options = { ...runtimeOptions(), logger: { warn } };
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "Survey.", label: "Survey",
      });
      await vi.waitFor(async () => {
        expect(await getSubagentRun(options, run.id)).toMatchObject({
          status: "done", cliSessionId: "retry-session",
        });
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`failed to record session id for ${run.id}`),
        expect.anything()
      );
    } finally {
      __subagentTestHooks.failNextSessionWrite = false;
      vi.unstubAllEnvs();
    }
  });

  it("surfaces failed terminal persistence with the run ID instead of swallowing it", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(path.join(binDir, "codex"), [
      "#!/bin/sh",
      'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"Done."}}\'',
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    __subagentTestHooks.failNextTerminalWrite = true;
    const warn = vi.fn();
    const report = vi.fn();
    try {
      const options = { ...runtimeOptions(), report, logger: { warn } };
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "Survey.", label: "Survey",
        reportBack: { agentId: "scout", owner: "local", target: "main" },
      });
      await expect(waitForSubagentAttempt(run.id, run.startedAt)).rejects.toThrow(
        "injected terminal write failure"
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`failed to persist terminal state for ${run.id}`),
        expect.any(Error)
      );
      // Disk still says running, no terminal history entry, no report.
      const state = JSON.parse(await fs.readFile(
        path.join(tempDir, "sessions", "subagents", "runs", run.id, "state.json"), "utf8"));
      expect(state.status).toBe("running");
      expect(state.finishedAt).toBeUndefined();
      expect(report).not.toHaveBeenCalled();
      // A retrying interrupt can still settle the run afterwards — and the
      // failed first write must not have burned the report: the retry
      // delivers exactly one report matching the persisted state.
      const interrupted = await interruptSubagentRun(options, run.id);
      expect(interrupted.status).toBe("interrupted");
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(expect.objectContaining({
        runId: run.id, status: "interrupted", output: "Done.",
      }));
      await waitForSubagentBackgroundWork();
    } finally {
      __subagentTestHooks.failNextTerminalWrite = false;
      vi.unstubAllEnvs();
    }
  });

  it("reports the resumed attempt after the preceding interrupted child exits late", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    const oldRelease = path.join(tempDir, "old-release");
    const newRelease = path.join(tempDir, "new-release");
    await fs.writeFile(path.join(binDir, "codex"), [
      "#!/bin/sh",
      'case "$*" in',
      '  *first-attempt*)',
      "    trap 'while [ ! -f old-release ]; do sleep 0.02; done; exit 13' TERM",
      '    echo \'{"type":"item.completed","item":{"type":"agent_message","text":"First child ready."}}\'',
      "    while [ ! -f old-release ]; do sleep 0.02; done",
      "    exit 13 ;;",
      "  *)",
      "    while [ ! -f new-release ]; do sleep 0.02; done",
      '    echo \'{"type":"item.completed","item":{"type":"agent_message","text":"Second answer."}}\' ;;',
      "esac",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    try {
      const report = vi.fn();
      const options = { ...runtimeOptions(), report };
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "first-attempt", label: "Survey",
        reportBack: { agentId: "scout", owner: "local", target: "main" },
      });
      await vi.waitFor(async () => {
        expect((await getSubagentLogs(options, run.id, 0)).events).toContainEqual(
          expect.objectContaining({ text: "First child ready." })
        );
      });
      expect((await interruptSubagentRun(options, run.id)).status).toBe("interrupted");
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      const resumed = await resumeSubagentRun(options, run.id, { prompt: "second-attempt" });
      await fs.writeFile(oldRelease, "");
      await vi.waitFor(() => expect(() => process.kill(run.pid!, 0)).toThrow());
      await fs.writeFile(newRelease, "");
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
      expect(report).toHaveBeenNthCalledWith(1, expect.objectContaining({
        requestId: `subagent:${run.id}:${run.startedAt}`,
        text: expect.stringContaining("finished with status interrupted."),
      }));
      expect(report).toHaveBeenNthCalledWith(2, expect.objectContaining({
        requestId: `subagent:${run.id}:${resumed.startedAt}`,
        text: expect.stringContaining("finished with status done.\n\nSecond answer."),
      }));
    } finally {
      await fs.writeFile(oldRelease, "");
      await fs.writeFile(newRelease, "");
      vi.unstubAllEnvs();
    }
  });

  it("leaves opted-out runs silent and settles even if an opted-in delivery throws", async () => {
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(path.join(binDir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const report = vi.fn(() => { throw new Error("Delivery unavailable"); });
      const options = { ...runtimeOptions(), report };
      const input = { cli: "codex" as const, cwd: tempDir, prompt: "Survey." };
      const silent = await startSubagentRun(options, { ...input, label: "Silent" });
      await vi.waitFor(async () => expect(await getSubagentRun(options, silent.id)).toMatchObject({ status: "done", exitCode: 0 }));
      expect(report).not.toHaveBeenCalled();
      const optedIn = await startSubagentRun(options, {
        ...input, label: "With report", reportBack: { agentId: "scout", owner: "local", target: "main" },
      });
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("failed to deliver report"),
        new Error("Delivery unavailable")
      ));
      expect(await getSubagentRun(options, optedIn.id)).toMatchObject({ status: "done", exitCode: 0 });
      await interruptSubagentRun(options, optedIn.id);
      expect(report).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("hides Codex runtime lifecycle and internal stderr noise", async () => {
    await writeRun("run-1", [
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "stderr",
        text: "2026-04-27T00:00:00Z WARN codex_features: unknown feature key in config: skills",
      }),
      JSON.stringify({
        type: "stderr",
        text: "2026-04-27T00:00:00Z ERROR codex_core::session: failed to record rollout items",
      }),
      JSON.stringify({
        type: "item.started",
        item: { type: "collab_tool_call", status: "in_progress" },
      }),
      JSON.stringify({
        type: "item.started",
        item: {
          type: "command_execution",
          command: "echo ok",
          status: "in_progress",
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "echo ok",
          status: "completed",
          exit_code: 0,
          aggregated_output: "ok",
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Done." },
      }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1 } }),
      JSON.stringify({ type: "stderr", text: "actual failure" }),
    ]);

    const logs = await getSubagentLogs(runtimeOptions(), "run-1", 0);

    expect(logs.events.map((event) => event.text)).toEqual([
      JSON.stringify({
        type: "item.started",
        item: {
          type: "command_execution",
          command: "echo ok",
          status: "in_progress",
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "echo ok",
          status: "completed",
          exit_code: 0,
          aggregated_output: "ok",
        },
      }),
      "Done.",
      "actual failure",
    ]);
  });

  it("ignores hidden runtime events when deriving latest output", async () => {
    await writeRun(
      "run-1",
      [
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "Useful result." },
        }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1 } }),
        JSON.stringify({
          type: "stderr",
          text: "2026-04-27T00:00:00Z WARN codex_core_plugins::manifest: ignored",
        }),
      ],
      {
        latestOutput:
          "2026-04-27T00:00:00Z ERROR codex_core::session: failed to record rollout items",
      }
    );

    const runs = await listSubagentRuns(runtimeOptions());

    expect(runs[0]?.latestOutput).toBe("Useful result.");
  });

  it("filters runs by canonical cwd", async () => {
    const realDir = await fs.mkdtemp(path.join(tempDir, "real-"));
    const linkDir = path.join(tempDir, "link");
    const otherDir = await fs.mkdtemp(path.join(tempDir, "other-"));
    await fs.symlink(realDir, linkDir);
    await writeRun("run-match", [], undefined, { cwd: linkDir });
    await writeRun("run-other", [], undefined, { cwd: otherDir });

    const runs = await listSubagentRuns(runtimeOptions(), { cwd: realDir });

    expect(runs.map((run) => run.id)).toEqual(["run-match"]);
  });

  it("filters cwd with home expansion", async () => {
    const homeRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "mage-subagents-home-root-")
    );
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = homeRoot;
    process.env.USERPROFILE = homeRoot;
    const homeDir = await fs.mkdtemp(
      path.join(os.homedir(), ".mage-subagents-home-")
    );
    try {
      const cwd = path.join(homeDir, "home-run");
      await fs.mkdir(cwd, { recursive: true });
      await writeRun("run-home", [], undefined, { cwd });
      await writeRun("run-other", [], undefined, { cwd: tempDir });

      const runs = await listSubagentRuns(runtimeOptions(), {
        cwd: `~/${path.relative(os.homedir(), cwd)}`,
      });

      expect(runs.map((run) => run.id)).toEqual(["run-home"]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      await fs.rm(homeRoot, { recursive: true, force: true });
    }
  });

  it("reads legacy runs without projectId/sliceId", async () => {
    await writeRun("run-legacy", []);

    const runs = await listSubagentRuns(runtimeOptions());

    expect(runs[0]?.projectId).toBeUndefined();
    expect(runs[0]?.sliceId).toBeUndefined();
  });

  it("surfaces projectId/sliceId when present", async () => {
    await writeRun("run-attributed", [], undefined, {
      projectId: "PRO-238",
      sliceId: "PRO-238-S01",
    });

    const runs = await listSubagentRuns(runtimeOptions());

    expect(runs[0]?.projectId).toBe("PRO-238");
    expect(runs[0]?.sliceId).toBe("PRO-238-S01");
  });

  it("filters runs by projectId and sliceId", async () => {
    await writeRun("run-match", [], undefined, {
      projectId: "PRO-238",
      sliceId: "PRO-238-S01",
    });
    await writeRun("run-other-project", [], undefined, {
      projectId: "PRO-239",
      sliceId: "PRO-239-S01",
    });
    await writeRun("run-other-slice", [], undefined, {
      projectId: "PRO-238",
      sliceId: "PRO-238-S02",
    });

    const runs = await listSubagentRuns(runtimeOptions(), {
      projectId: "PRO-238",
      sliceId: "PRO-238-S01",
    });

    expect(runs.map((run) => run.id)).toEqual(["run-match"]);
  });

  it("reserves labels atomically for concurrent starts", async () => {
    const binDir = await fs.mkdtemp(path.join(tempDir, "bin-"));
    const codexPath = path.join(binDir, "codex");
    await fs.writeFile(codexPath, "#!/bin/sh\nexit 0\n", {
      encoding: "utf8",
      mode: 0o755,
    });
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;

    try {
      const input = {
        cli: "codex" as const,
        cwd: tempDir,
        prompt: "test",
        label: "Worker",
        parent: { type: "board", id: "main" },
      };
      const results = await Promise.allSettled([
        startSubagentRun(runtimeOptions(), input),
        startSubagentRun(runtimeOptions(), input),
      ]);

      expect(
        results.filter((result) => result.status === "fulfilled")
      ).toHaveLength(1);
      expect(
        results.filter((result) => result.status === "rejected")
      ).toHaveLength(1);
      expect(
        results.find((result) => result.status === "rejected")
      ).toMatchObject({
        reason: expect.objectContaining({
          message: "Subagent label already exists for parent: Worker",
        }),
      });
      const runs = await listSubagentRuns(runtimeOptions(), {
        parent: input.parent,
        includeArchived: true,
      });
      expect(runs).toHaveLength(1);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("reports running subagents and clears them on exit", async () => {
    const binDir = await fs.mkdtemp(path.join(tempDir, "bin-"));
    await fs.writeFile(path.join(binDir, "codex"), "#!/bin/sh\nsleep 0.5\nexit 0\n", {
      encoding: "utf8",
      mode: 0o755,
    });
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    const reports: Array<Array<{ kind: string; id?: string }>> = [];
    try {
      const run = await startSubagentRun(
        { ...runtimeOptions(), setActiveWork: (items) => reports.push(items) },
        { cli: "codex", cwd: tempDir, prompt: "test", label: "Sleeper" }
      );
      expect(reports.at(-1)).toContainEqual(expect.objectContaining({ kind: "subagent", id: run.id }));
      await vi.waitFor(
        () => expect(reports.at(-1)?.some((item) => item.id === run.id)).toBe(false),
        { timeout: 5000 }
      );
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("persists projectId/sliceId for new runs", async () => {
    const binDir = await fs.mkdtemp(path.join(tempDir, "bin-"));
    const codexPath = path.join(binDir, "codex");
    await fs.writeFile(codexPath, "#!/bin/sh\nexit 0\n", {
      encoding: "utf8",
      mode: 0o755,
    });
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;

    try {
      const run = await startSubagentRun(runtimeOptions(), {
        cli: "codex",
        cwd: tempDir,
        prompt: "test",
        label: "Worker",
        projectId: "PRO-238",
        sliceId: "PRO-238-S01",
      });
      expect(run.projectId).toBe("PRO-238");
      expect(run.sliceId).toBe("PRO-238-S01");
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("persists completion of an instantly exiting worker", async () => {
    const binDir = await fs.mkdtemp(path.join(tempDir, "bin-"));
    await fs.symlink("/usr/bin/true", path.join(binDir, "codex"));
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;

    try {
      const options = runtimeOptions();
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "test", label: "Instant worker",
      });
      await vi.waitFor(async () => {
        expect(await getSubagentRun(options, run.id)).toMatchObject({
          status: "done", exitCode: 0,
        });
      }, { timeout: 5_000 });
    } finally {
      process.env.PATH = originalPath;
    }
  }, 15_000);

  it("persists the CLI session before reporting completion", async () => {
    const binDir = await fs.mkdtemp(path.join(tempDir, "bin-"));
    await fs.writeFile(path.join(binDir, "codex"), [
      "#!/bin/sh",
      'echo \'{"type":"thread.started","thread_id":"fictional-thread"}\'',
      "exit 0",
    ].join("\n"), { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    const completed = new Set<string>();
    const options = runtimeOptions();

    try {
      const run = await startSubagentRun({
        ...options,
        emit: (event) => {
          options.emit(event);
          if (event.status === "done") completed.add(event.runId);
        },
      }, { cli: "codex", cwd: tempDir, prompt: "test", label: "Session worker" });
      await vi.waitFor(() => expect(completed.has(run.id)).toBe(true), {
        timeout: 5_000,
      });
      expect(await getSubagentRun(options, run.id)).toMatchObject({
        status: "done", exitCode: 0, cliSessionId: "fictional-thread",
      });
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("completes an exited harness while its descendant holds stdio open", async () => {
    const binDir = await fs.mkdtemp(path.join(tempDir, "bin-"));
    await fs.writeFile(path.join(binDir, "codex"),
      "#!/bin/sh\nsleep 30 &\necho $! > descendant.pid\nexit 0\n",
      { mode: 0o755 }
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    let descendantPid: number | undefined;

    try {
      const options = runtimeOptions();
      const run = await startSubagentRun(options, {
        cli: "codex", cwd: tempDir, prompt: "test", label: "Background worker",
      });
      descendantPid = await vi.waitFor(async () => {
        const pid = Number(await fs.readFile(path.join(tempDir, "descendant.pid"), "utf8"));
        expect(pid).toBeGreaterThan(0);
        return pid;
      });
      const pid = descendantPid;
      await vi.waitFor(async () => {
        expect(await getSubagentRun(options, run.id)).toMatchObject({
          status: "done", exitCode: 0,
        });
      }, { timeout: 5_000 });
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      if (descendantPid) process.kill(descendantPid, "SIGTERM");
      process.env.PATH = originalPath;
    }
  }, 15_000);

  it("normalizes Claude JSONL envelopes into displayable events", async () => {
    await writeRun("run-1", [
      JSON.stringify({
        type: "system",
        subtype: "hook_started",
        hook_name: "SessionStart:startup",
      }),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed" },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Read", input: {} }],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", content: "internal output" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Readable assistant text." }],
        },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "Final result.",
      }),
    ]);

    const logs = await getSubagentLogs(runtimeOptions(), "run-1", 0);

    expect(logs.events).toEqual([
      {
        type: "tool_call",
        text: "{}",
        tool: { name: "Read", id: "" },
      },
      {
        type: "tool_output",
        text: "internal output",
        tool: { id: "" },
      },
      { type: "assistant", text: "Readable assistant text." },
      { type: "result", text: "Final result." },
    ]);
  });

  it("hides Pi runtime lifecycle and delta noise", async () => {
    await writeRun("run-1", [
      JSON.stringify({ type: "agent_start" }),
      JSON.stringify({ type: "turn_start" }),
      JSON.stringify({ type: "message_start" }),
      JSON.stringify({ type: "text_start" }),
      JSON.stringify({ type: "text_delta", text: "Hel" }),
      JSON.stringify({ type: "text_delta", text: "lo" }),
      JSON.stringify({ type: "text_end" }),
      JSON.stringify({ type: "thinking_start" }),
      JSON.stringify({ type: "thinking_delta", thinking: "hmm" }),
      JSON.stringify({ type: "thinking_end" }),
      JSON.stringify({ type: "toolcall_start" }),
      JSON.stringify({ type: "toolcall_delta" }),
      JSON.stringify({ type: "toolcall_end" }),
      JSON.stringify({ type: "tool_execution_start" }),
      JSON.stringify({ type: "tool_execution_update" }),
      JSON.stringify({ type: "message_end" }),
      JSON.stringify({ type: "agent_settled" }),
    ]);

    const logs = await getSubagentLogs(runtimeOptions(), "run-1", 0);

    expect(logs.events).toEqual([]);
  });

  it("reads timestamped Pi tool calls and outputs", async () => {
    await writeRun("run-1", [
      JSON.stringify({
        type: "tool_execution_start",
        ts: "2026-12-01T20:01:04.000Z",
        toolName: "read",
        toolCallId: "read-1",
        args: { path: "cron/bank-sync.log" },
      }),
      JSON.stringify({
        type: "tool_execution_end",
        toolName: "read",
        toolCallId: "read-1",
        isError: true,
        result: { content: [{ type: "text", text: "File missing." }] },
      }),
      JSON.stringify({ type: "tool_execution_end" }),
    ]);

    const logs = await getSubagentLogs(runtimeOptions(), "run-1", 0);

    expect(logs.events).toEqual([
      {
        type: "tool_call",
        ts: "2026-12-01T20:01:04.000Z",
        text: '{\n  "path": "cron/bank-sync.log"\n}',
        tool: { name: "read", id: "read-1" },
      },
      {
        type: "tool_output",
        text: "File missing.",
        tool: { name: "read", id: "read-1" },
      },
    ]);
  });

  it("extracts assistant text from a Pi turn_end message, excluding thinking blocks", async () => {
    await writeRun("run-1", [
      JSON.stringify({
        type: "turn_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "internal reasoning" },
            { type: "text", text: "final answer" },
          ],
        },
      }),
    ]);

    const logs = await getSubagentLogs(runtimeOptions(), "run-1", 0);

    expect(logs.events).toEqual([{ type: "assistant", text: "final answer" }]);
  });

  it("ignores a non-assistant Pi turn_end message", async () => {
    await writeRun("run-1", [
      JSON.stringify({
        type: "turn_end",
        message: {
          role: "toolResult",
          content: [{ type: "text", text: "tool output" }],
        },
      }),
    ]);

    const logs = await getSubagentLogs(runtimeOptions(), "run-1", 0);

    expect(logs.events).toEqual([]);
  });

  it("extracts the last assistant message from a Pi agent_end payload", async () => {
    await writeRun("run-1", [
      JSON.stringify({
        type: "agent_end",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "do the thing" }],
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "first answer" }],
          },
          {
            role: "toolResult",
            content: [{ type: "text", text: "tool output" }],
          },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "internal reasoning" },
              { type: "text", text: "last answer" },
            ],
          },
        ],
      }),
    ]);

    const logs = await getSubagentLogs(runtimeOptions(), "run-1", 0);

    expect(logs.events).toEqual([{ type: "assistant", text: "last answer" }]);
  });

  it("uses the real final answer from a Pi turn_end line for latestOutput instead of raw agent_settled JSON", async () => {
    await writeRun("run-1", [
      JSON.stringify({
        type: "turn_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "The real final answer." }],
        },
      }),
      JSON.stringify({ type: "agent_settled" }),
    ]);

    const runs = await listSubagentRuns(runtimeOptions());

    expect(runs[0]?.latestOutput).toBe("The real final answer.");
  });
});

describe("subagent harness args", () => {
  it.each([
    {
      cli: "opencode",
      start: ["run", "--format", "json", "--auto", "hi"],
      resume: ["run", "--format", "json", "--auto", "-m", "example/model", "-s", "test-session", "hi"],
    },
    {
      cli: "grok",
      start: ["-p", "hi", "--output-format", "stream-json", "--always-approve"],
      resume: ["-p", "hi", "--output-format", "stream-json", "--always-approve", "-m", "example/model", "--reasoning-effort", "high", "-r", "test-session"],
    },
    {
      cli: "antigravity",
      start: ["-p", "hi", "--output-format", "stream-json", "--dangerously-skip-permissions"],
      resume: ["-p", "hi", "--output-format", "stream-json", "--dangerously-skip-permissions", "--model", "example/model", "--effort", "high", "--conversation", "test-session"],
    },
  ] as const)("builds $cli start and resume arguments", ({ cli, start, resume }) => {
    expect(buildArgs(cli, "hi", {})).toEqual(start);
    expect(buildArgs(cli, "hi", { model: "default" })).toEqual(start);
    expect(buildArgs(cli, "hi", {
      model: "example/model", reasoningEffort: "high", sessionId: "test-session",
    })).toEqual(resume);
  });

  it("passes reasoning effort to codex via model_reasoning_effort", () => {
    const args = buildArgs("codex", "hi", { model: "m", reasoningEffort: "high" });
    expect(args).toContain("model_reasoning_effort=high");
    expect(args).not.toContain("reasoning_effort=high");
  });

  it("passes reasoning effort to claude via --effort", () => {
    const args = buildArgs("claude", "hi", { reasoningEffort: "low" });
    expect(args).toEqual(expect.arrayContaining(["--effort", "low"]));
  });

  it("passes reasoning effort to pi via --thinking", () => {
    const args = buildArgs("pi", "hi", {
      sessionFile: "/tmp/s.jsonl",
      model: "anthropic/x",
      reasoningEffort: "low",
    });
    expect(args).toEqual(expect.arrayContaining(["--thinking", "low"]));
    expect(args[args.length - 1]).toBe("hi");
  });

  it("omits effort flags when unset", () => {
    expect(buildArgs("pi", "hi", { sessionFile: "/tmp/s.jsonl" })).not.toContain("--thinking");
    expect(buildArgs("codex", "hi", {}).join(" ")).not.toContain("reasoning_effort");
  });
});
