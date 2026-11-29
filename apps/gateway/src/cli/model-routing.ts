import type { AgentConfig, GatewayConfig } from "@yoplai/shared";
import { InvalidArgumentError, type Command } from "commander";
import fs from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { z } from "zod";
import { CONFIG_DIR, loadConfig } from "../config/index.js";
import type { createRoutingClassifier } from "../model-routing/classifier.js";
import type { RoutingReportOptions } from "../model-routing/report.js";
import type { ModelRoutingCatalog } from "../model-routing/validate.js";

type ReportDeps = {
  configDir?: string;
  agentIds?: string[];
  config?: Pick<GatewayConfig, "modelRouting"> & { agents: Pick<AgentConfig, "id" | "modelRouting">[] };
  catalog?: Pick<ModelRoutingCatalog, "hasClassifierModel">;
  createClassifier?: typeof createRoutingClassifier;
};

async function loadLabels(file: string, command: Command): Promise<Record<string, unknown>> {
  const text = await fs.readFile(file, "utf8").catch(() => command.error("Unable to read the labels file."));
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // The JSON parser may include input text in its error.
  }
  return command.error("The labels file must contain a JSON object.");
}

async function prepareReplay(value: string, configDir: string, deps: ReportDeps, command: Command) {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) command.error("Expected --replay-classifier <provider>/<model>.");
  const provider = value.slice(0, slash);
  const model = value.slice(slash + 1);
  if (provider !== "openai") command.error("Replay requires an OpenAI classifier.");
  const { createReplayRuntime, estimateReplay, replayReportLabels } = await import("../model-routing/report-replay.js");
  let runtime: ReturnType<typeof createReplayRuntime> | undefined;
  const getRuntime = () => runtime ??= createReplayRuntime(configDir)
    .catch(() => command.error("Unable to load the replay classifier catalog."));
  const catalog = deps.catalog ?? await (await import("../model-routing/validate.js")).createModelRoutingCatalog(await getRuntime());
  if (!catalog.hasClassifierModel(provider, model)) command.error("Unknown classifier model.");
  return { candidate: { provider, model }, getRuntime, estimateReplay, replayReportLabels };
}

async function confirmReplay(
  sessions: number, { predicates, categories }: { predicates: number; categories: number },
  maxRetries: number, yes: boolean | undefined, command: Command,
) {
  console.error(`Replay will send stored user message text for ${sessions} sessions to the configured OpenAI provider endpoint. `
    + `At most ${predicates + categories} classifier invocations (${predicates} predicate, ${categories} category), `
    + `up to ${predicates + 2 * categories} provider requests excluding retries (maxRetries: ${maxRetries}).`);
  if (yes) return;
  if (!process.stdin.isTTY) command.error("Replay requires confirmation. In non-interactive use, pass --yes.");
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const closed = new AbortController();
  prompt.once("close", () => closed.abort());
  const answer = await prompt.question("Continue? [y/N] ", { signal: closed.signal }).catch(() => "");
  prompt.close();
  if (!/^y(es)?$/i.test(answer.trim())) command.error("Replay cancelled.");
}

function isoDate(value: string): number {
  if (!z.union([z.string().date(), z.string().datetime({ offset: true })]).safeParse(value).success) {
    throw new InvalidArgumentError("Expected an ISO date (YYYY-MM-DD or a timestamp with timezone)");
  }
  return Date.parse(value);
}

export function registerModelRoutingCommands(program: Command, deps: ReportDeps = {}): void {
  program.command("model-routing").description("Evaluate local model routing telemetry")
    .command("report").description("Report fresh-session routing decisions")
    .requiredOption("--since <date>", "Include sessions starting at or after this ISO date", isoDate)
    .option("--until <date>", "Include sessions starting before this ISO date", isoDate)
    .option("--agent <id>", "Include this agent (repeatable)", (value: string, previous: string[]) => [...previous, value], [])
    .option("--labels <file>", "Score the report against session labels in a JSON file")
    .option("--replay-classifier <provider>/<model>", "Compare a candidate OpenAI classifier on the labeled sessions")
    .option("--yes", "Confirm sending stored user messages to the configured OpenAI provider")
    .option("--json", "Print JSON, including one row per session")
    .option("--out <file>", "Write the report to a file")
    .action(async (options: { since: number; until?: number; agent: string[]; json?: boolean; out?: string; labels?: string; replayClassifier?: string; yes?: boolean }, command: Command) => {
      if (options.replayClassifier !== undefined && options.labels === undefined) command.error("--replay-classifier requires --labels.");
      const [{ buildRoutingReport, prepareRoutingReportLabels, renderRoutingReport }, { readRoutingSessions }] = await Promise.all([
        import("../model-routing/report.js"), import("../model-routing/session-reader.js"),
      ]);
      const config = deps.config ?? (options.labels !== undefined || !deps.agentIds ? loadConfig() : undefined);
      const configDir = deps.configDir ?? CONFIG_DIR;
      const replay = options.replayClassifier !== undefined ? await prepareReplay(options.replayClassifier, configDir, deps, command) : undefined;
      const values = options.labels !== undefined ? await loadLabels(options.labels, command) : undefined;
      const sessions = await readRoutingSessions(configDir,
        deps.agentIds ?? config?.agents.map((agent) => agent.id) ?? [], { includeUserText: !!replay });
      const labels = values && {
        values,
        tableIds: config?.modelRouting?.table.map((row) => row.id),
        floor: config?.modelRouting?.floor,
        agentCategories: new Map(config?.agents.flatMap((agent) => agent.modelRouting?.categories
          ? [[agent.id, agent.modelRouting.categories] as const] : [])),
      };
      const reportOptions: RoutingReportOptions = { since: options.since, until: options.until, agents: options.agent, labels };
      if (replay && labels) {
        const routing = config?.modelRouting;
        if (!routing) command.error("Replay requires a model routing config.");
        const labeled = prepareRoutingReportLabels(sessions, reportOptions, labels).sessions;
        await confirmReplay(labeled.length, replay.estimateReplay(labeled), routing.maxRetries, options.yes, command);
        const classifierConfig = { ...routing, classifier: replay.candidate };
        const classifier = deps.createClassifier ? deps.createClassifier(classifierConfig)
          : (await import("../model-routing/classifier.js")).createRoutingClassifier(classifierConfig, {
            createRuntime: replay.getRuntime,
          });
        reportOptions.replayOutcomes = await replay.replayReportLabels(labeled, classifier);
      }
      const report = buildRoutingReport(sessions, reportOptions);
      const output = options.json ? JSON.stringify(report, null, 2) : renderRoutingReport(report);
      if (options.out) await fs.writeFile(options.out, `${output}\n`);
      else console.log(output);
    });
}
