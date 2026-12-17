import { Command } from "commander";
import { readEnv, parseSubagentReportTarget, resolveBindHost, SubagentRuntimeCliSchema } from "@mage/shared";
import { logError } from "../logging.js";

// Agent shells spawn `mage subagents` for every call, so the token cache and
// the config loader (fast-glob, js-yaml, Zod schemas) load only when the
// environment does not already answer.
async function resolveBearerToken(): Promise<string | undefined> {
  const envToken = readEnv("MAGE_TOKEN");
  if (envToken) return envToken;
  const { loadCachedToken } = await import("./user-token.js");
  return loadCachedToken()?.token ?? undefined;
}

async function withAuthHeaders(init?: RequestInit): Promise<RequestInit | undefined> {
  const token = await resolveBearerToken();
  if (!token) return init;
  const headers = new Headers(init?.headers ?? {});
  headers.set("Authorization", `Bearer ${token}`);
  return { ...init, headers };
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

type RuntimeStartArgs = {
  agentId?: string;
  cli?: string;
  profile?: string;
  cwd: string;
  prompt: string;
  label: string;
  parent?: string;
  model?: string;
  reasoningEffort?: string;
  reportBack?: { agentId: string; owner: string; target: string; instruction?: string };
};

type RuntimeRunArgs = {
  runId: string;
};

type RuntimeLogsArgs = RuntimeRunArgs & {
  since?: number;
};

type RuntimeResumeArgs = RuntimeRunArgs & {
  prompt: string;
  reportBack?: RuntimeStartArgs["reportBack"];
  enableReportBack?: boolean;
};

type RuntimeHandlers = {
  start: (args: RuntimeStartArgs) => Promise<Response>;
  list: (args: {
    parent?: string;
    status?: string;
    includeArchived?: boolean;
  }) => Promise<Response>;
  status: (args: RuntimeRunArgs) => Promise<Response>;
  logs: (args: RuntimeLogsArgs) => Promise<Response>;
  resume: (args: RuntimeResumeArgs) => Promise<Response>;
  interrupt: (args: RuntimeRunArgs) => Promise<Response>;
  archive: (args: RuntimeRunArgs) => Promise<Response>;
  unarchive: (args: RuntimeRunArgs) => Promise<Response>;
  delete: (args: RuntimeRunArgs) => Promise<Response>;
};

async function getApiBaseUrl(): Promise<string> {
  const envUrl = readEnv("API_URL");
  if (envUrl) return envUrl;

  const { loadConfig } = await import("../config/index.js");
  const config = loadConfig();
  const host = config.gateway?.host ?? resolveBindHost(config.gateway?.bind);
  const port = config.gateway?.port ?? 4000;
  return `http://${host}:${port}`;
}

export function createRuntimeSubagentHandlers(options?: {
  baseUrl?: string;
  fetchImpl?: FetchLike;
}): RuntimeHandlers {
  const fetchImpl = options?.fetchImpl ?? fetch;

  const requestJson = async (path: string, init?: RequestInit) => {
    const baseUrl = options?.baseUrl ?? (await getApiBaseUrl());
    const url = new URL(`/api${path}`, baseUrl).toString();
    return fetchImpl(url, await withAuthHeaders(init));
  };

  return {
    start: (args) =>
      requestJson("/subagents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: args.agentId,
          cli: args.cli,
          profile: args.profile,
          cwd: args.cwd,
          prompt: args.prompt,
          label: args.label,
          parent: args.parent,
          model: args.model,
          reasoningEffort: args.reasoningEffort,
          reportBack: args.reportBack,
        }),
      }),
    list: (args) => {
      const params = new URLSearchParams();
      if (args.parent) params.set("parent", args.parent);
      if (args.status) params.set("status", args.status);
      if (args.includeArchived) params.set("includeArchived", "true");
      const query = params.toString();
      return requestJson(`/subagents${query ? `?${query}` : ""}`);
    },
    status: (args) =>
      requestJson(`/subagents/${encodeURIComponent(args.runId)}`),
    logs: (args) =>
      requestJson(
        `/subagents/${encodeURIComponent(args.runId)}/logs?since=${args.since ?? 0}`
      ),
    resume: (args) =>
      requestJson(`/subagents/${encodeURIComponent(args.runId)}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: args.prompt,
          reportBack: args.reportBack,
          enableReportBack: args.enableReportBack,
        }),
      }),
    interrupt: (args) =>
      requestJson(`/subagents/${encodeURIComponent(args.runId)}/interrupt`, {
        method: "POST",
      }),
    archive: (args) =>
      requestJson(`/subagents/${encodeURIComponent(args.runId)}/archive`, {
        method: "POST",
      }),
    unarchive: (args) =>
      requestJson(`/subagents/${encodeURIComponent(args.runId)}/unarchive`, {
        method: "POST",
      }),
    delete: (args) =>
      requestJson(`/subagents/${encodeURIComponent(args.runId)}`, {
        method: "DELETE",
      }),
  };
}

async function printResponse(res: Response, json: boolean): Promise<void> {
  const text = await res.text();
  if (!res.ok) {
    logError("Subagent request failed", text);
    process.exit(1);
  }
  if (json) {
    console.log(text);
    return;
  }
  const data = text ? (JSON.parse(text) as unknown) : undefined;
  if (Array.isArray((data as { items?: unknown[] })?.items)) {
    for (const item of (data as { items: Array<Record<string, unknown>> })
      .items) {
      console.log(
        [
          item.id,
          item.status,
          item.label,
          item.cli,
          item.latestOutput ? `- ${item.latestOutput}` : "",
        ]
          .filter(Boolean)
          .join(" ")
      );
    }
    return;
  }
  if (data && typeof data === "object" && "id" in data) {
    const run = data as Record<string, unknown>;
    console.log(`${run.id} ${run.status} ${run.label ?? ""}`.trim());
    if (run.latestOutput) console.log(String(run.latestOutput));
    return;
  }
  console.log(text);
}

function readReportOptions(
  opts: { reportBack?: boolean; reportTo?: string; reportInstruction?: string },
  command: Command,
  useCallingConversation = false
): Pick<RuntimeResumeArgs, "reportBack" | "enableReportBack"> {
  const explicit = opts.reportBack || opts.reportTo !== undefined;
  if (opts.reportInstruction !== undefined && !explicit) {
    command.error("error: --report-instruction requires --report-back or --report-to");
  }
  if (!explicit && !useCallingConversation) return {};

  const agentId = readEnv("CONVERSATION_AGENT_ID");
  const owner = readEnv("CONVERSATION_OWNER_ID");
  const origin = readEnv("CONVERSATION_REF");
  if (!agentId || !owner || !origin) {
    if (explicit) {
      command.error("error: subagent report-back requires Durable Main, a private thread, a room, or a room thread");
    }
    return {};
  }
  const target = opts.reportTo ?? origin;
  if (!parseSubagentReportTarget(target)) {
    command.error("error: --report-to must be main, thread:<id>, room:<id>, or room:<id>/thread:<id>");
  }
  if ((origin.startsWith("room:") || target.startsWith("room:")) && origin !== target) {
    command.error("error: --report-to must match the calling room conversation");
  }
  return {
    reportBack: { agentId, owner, target, instruction: opts.reportInstruction },
    enableReportBack: explicit ? true : undefined,
  };
}

export function registerSubagentCommands(program: Command): void {
  const runtime = program
    .command("subagents")
    .description("Manage CLI subagent runtime runs");

  runtime
    .command("profiles")
    .description("List configured subagent profiles")
    .option("--json", "Print raw JSON")
    .action(async (opts) => {
      const { printSubagentProfiles } = await import("./subagent-profiles.js");
      printSubagentProfiles(Boolean(opts.json));
    });

  runtime
    .command("start")
    .option("--cli <cli>", `CLI harness (${SubagentRuntimeCliSchema.options.join("|")})`)
    .option("--profile <name>", "Subagent profile name")
    .requiredOption("--cwd <path>", "Run working directory")
    .requiredOption("--prompt <text>", "Prompt")
    .requiredOption("--label <label>", "Run label")
    .option("--parent <type:id>", "Parent scope")
    .option("--model <model>", "Harness model")
    .option("--reasoning-effort <effort>", "Harness reasoning effort")
    .option("--report-back", "Wake this Durable conversation when the run finishes")
    .option("--report-to <target>", "Select main, thread:<id>, room:<id>, or room:<id>/thread:<id> (implies --report-back)")
    .option("--report-instruction <text>", "Instruction for the agent receiving the report")
    .option("--json", "Print raw JSON")
    .action(async (opts, command: Command) => {
      const { reportBack } = readReportOptions(opts, command);
      const res = await createRuntimeSubagentHandlers().start({
        agentId: readEnv("CONVERSATION_AGENT_ID"),
        cli: opts.cli,
        profile: opts.profile,
        cwd: opts.cwd,
        prompt: opts.prompt,
        label: opts.label,
        parent: opts.parent,
        model: opts.model,
        reasoningEffort: opts.reasoningEffort,
        reportBack,
      });
      await printResponse(res, Boolean(opts.json));
    });

  runtime
    .command("list")
    .option("--parent <type:id>", "Parent scope")
    .option("--status <status>", "Status filter")
    .option("--include-archived", "Include archived runs")
    .option("--json", "Print raw JSON")
    .action(async (opts) => {
      const res = await createRuntimeSubagentHandlers().list({
        parent: opts.parent,
        status: opts.status,
        includeArchived: Boolean(opts.includeArchived),
      });
      await printResponse(res, Boolean(opts.json));
    });

  runtime
    .command("status")
    .argument("<runId>", "Run ID")
    .option("--json", "Print raw JSON")
    .action(async (runId, opts) => {
      const res = await createRuntimeSubagentHandlers().status({ runId });
      await printResponse(res, Boolean(opts.json));
    });

  runtime
    .command("logs")
    .argument("<runId>", "Run ID")
    .option("--since <cursor>", "Byte cursor", "0")
    .option("--json", "Print raw JSON")
    .action(async (runId, opts) => {
      const res = await createRuntimeSubagentHandlers().logs({
        runId,
        since: Number(opts.since),
      });
      await printResponse(res, Boolean(opts.json));
    });

  runtime
    .command("resume")
    .description("Resume a run. A report-enabled run reports to the conversation it was called from, or keeps its stored target when resumed from a terminal.")
    .argument("<runId>", "Run ID")
    .requiredOption("--prompt <text>", "Prompt")
    .option("--report-back", "Wake this Durable conversation when the run finishes")
    .option("--report-to <target>", "Select main, thread:<id>, room:<id>, or room:<id>/thread:<id> (implies --report-back)")
    .option("--report-instruction <text>", "Instruction for the agent receiving the report")
    .option("--json", "Print raw JSON")
    .action(async (runId, opts, command: Command) => {
      const reportOptions = readReportOptions(opts, command, true);
      const res = await createRuntimeSubagentHandlers().resume({
        runId,
        prompt: opts.prompt,
        ...reportOptions,
      });
      await printResponse(res, Boolean(opts.json));
    });

  for (const commandName of [
    "interrupt",
    "archive",
    "unarchive",
    "delete",
  ] as const) {
    runtime
      .command(commandName)
      .argument("<runId>", "Run ID")
      .option("--json", "Print raw JSON")
      .action(async (runId, opts) => {
        const res = await createRuntimeSubagentHandlers()[commandName]({ runId });
        await printResponse(res, Boolean(opts.json));
      });
  }
}
