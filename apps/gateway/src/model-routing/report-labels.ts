import { matchRoutingAttempt } from "./attempt.js";
import type { RouterUnavailable } from "./classifier.js";
import type { RoutingReportEntry, RoutingReportSession } from "./report.js";

export type RoutingReportLabelsInput = {
  values: Record<string, unknown>;
  tableIds?: readonly string[];
  floor?: readonly string[];
  agentCategories?: ReadonlyMap<string, readonly string[]>;
};

export type LabeledSession = {
  session: RoutingReportSession;
  users: RoutingReportEntry[];
  ordinal: number | null;
  category?: string;
  categories?: readonly string[];
};

export function resolveReportLabels(
  population: RoutingReportSession[],
  usable: ReadonlySet<RoutingReportSession>,
  input: RoutingReportLabelsInput,
) {
  const byFullKey = new Map<string, RoutingReportSession>();
  const byShortKey = new Map<string, RoutingReportSession | null>();
  for (const session of population) {
    const short = `${session.agent}/${session.session}`;
    const full = `${session.owner}/${short}`;
    if (!byFullKey.has(full)) byFullKey.set(full, session);
    const previous = byShortKey.get(short);
    if (previous === undefined) byShortKey.set(short, session);
    else if (previous?.owner !== session.owner) byShortKey.set(short, null);
  }
  const values = Object.entries(input.values);
  const counts = { read: values.length, ambiguous: 0, invalid: 0, unmatched: 0 };
  const sessions: LabeledSession[] = [];
  for (const [key, value] of values) {
    const fullMatch = byFullKey.get(key);
    const session = fullMatch ?? byShortKey.get(key);
    if (session === null || (session && !fullMatch && Object.hasOwn(input.values, `${session.owner}/${key}`))) {
      counts.ambiguous++;
      continue;
    }
    if (!session || !usable.has(session)) {
      counts.unmatched++;
      continue;
    }
    const users = session.entries.filter((entry) => entry.role === "user");
    const categories = input.agentCategories?.get(session.agent);
    const label = parseLabel(value, users.length, (id) => !!input.tableIds?.includes(id)
      && (!categories || categories.includes(id) || !!input.floor?.includes(id)));
    if (!label) {
      counts.invalid++;
      continue;
    }
    sessions.push({ session, users, categories, ...label });
  }
  return { counts, sessions };
}

function parseLabel(value: unknown, userCount: number, isEligible: (category: string) => boolean) {
  let ordinal = value;
  let category: string | undefined;
  if (value && typeof value === "object") {
    if (Array.isArray(value) || Object.keys(value).some((key) => key !== "ordinal" && key !== "category")
      || !Object.hasOwn(value, "ordinal") || !("ordinal" in value)) return;
    ordinal = value.ordinal;
    if ("category" in value) {
      if (ordinal === null || typeof value.category !== "string" || !isEligible(value.category)) return;
      category = value.category;
    }
  }
  if (ordinal !== null && (typeof ordinal !== "number" || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > userCount)) return;
  return { ordinal, category };
}

export type DetectionOutcome = {
  scorable: boolean;
  detectedOrdinal: number | null;
  predictedCategory?: string;
  reason?: RouterUnavailable["reason"];
};

function recordedOutcome({ session, users, ordinal }: LabeledSession): DetectionOutcome {
  const firstYes = session.attempts.find((attempt) => attempt.predicate.result === "yes");
  const matched = firstYes && matchRoutingAttempt(users, firstYes);
  if (firstYes && matched === undefined) return { scorable: false, detectedOrdinal: null };
  const detectedOrdinal = matched === undefined ? null : matched + 1;
  const matchedCounts = users.map(() => 0);
  for (const attempt of session.attempts) {
    const index = matchRoutingAttempt(users, attempt);
    if (index !== undefined) matchedCounts[index]++;
  }
  const prefix = detectedOrdinal ?? ordinal ?? users.length;
  const classification = firstYes?.classify;
  return {
    scorable: matchedCounts.slice(0, prefix).every((count) => count === 1), detectedOrdinal,
    predictedCategory: classification?.result === "ok" ? classification.category : undefined,
  };
}

function scoreDetection(ordinal: number | null, outcome: DetectionOutcome) {
  const { scorable, detectedOrdinal } = outcome;
  if (!scorable) return "not-scorable";
  if (ordinal === null) return detectedOrdinal === null ? "correct-negative" : "false-positive";
  if (detectedOrdinal === null) return "never";
  if (detectedOrdinal === ordinal) return "exact";
  return detectedOrdinal < ordinal ? "early" : "late";
}

function scoreSession(label: LabeledSession, outcome: DetectionOutcome) {
  const { scorable, detectedOrdinal, predictedCategory } = outcome;
  const bucket = scoreDetection(label.ordinal, outcome);
  const category = bucket === "exact" && label.category
    ? predictedCategory && /^[a-z][a-z0-9_]*$/.test(predictedCategory)
      ? { result: predictedCategory === label.category ? "match" as const : "mismatch" as const, predicted: predictedCategory }
      : { result: "classify-unavailable" as const }
    : undefined;
  return { scorable, detectedOrdinal, bucket, category, reason: outcome.reason };
}

type ScoredLabel = {
  labeledOrdinal: number | null;
  labeledCategory?: string;
  recorded: ReturnType<typeof scoreSession>;
  replay?: ReturnType<typeof scoreSession>;
};

function summarizeScores(rows: ScoredLabel[], mode: "recorded" | "replay") {
  const scored = rows.flatMap((row) => {
    const score = row[mode];
    return score ? [{ label: row, score }] : [];
  });
  const count = (bucket: ReturnType<typeof scoreDetection>) => scored.filter(({ score }) => score.bucket === bucket).length;
  const notScorable = count("not-scorable");
  const numeric = scored.filter(({ score, label }) => score.scorable && label.labeledOrdinal !== null).length;
  const rate = (count: number, denominator: number) => ({ count, denominator, share: denominator ? count / denominator : null });
  const categoryScores = scored.flatMap(({ score }) => score.category ? [score.category] : []);
  const categoryRate = (result: typeof categoryScores[number]["result"]) =>
    rate(categoryScores.filter((score) => score.result === result).length, categoryScores.length);
  const pairs = new Map<string, { label: string; predicted: string; count: number }>();
  const unavailableReasons: Partial<Record<RouterUnavailable["reason"], number>> = {};
  for (const { score, label: { labeledCategory: label } } of scored) {
    const { reason } = score;
    if (reason) unavailableReasons[reason] = (unavailableReasons[reason] ?? 0) + 1;
    if (!label || (score.category?.result !== "match" && score.category?.result !== "mismatch")) continue;
    const predicted = score.category.predicted;
    const key = `${label}/${predicted}`;
    pairs.set(key, { label, predicted, count: (pairs.get(key)?.count ?? 0) + 1 });
  }
  return {
    scorable: scored.length - notScorable, notScorable,
    detection: { exact: rate(count("exact"), numeric), early: rate(count("early"), numeric),
      late: rate(count("late"), numeric), never: rate(count("never"), numeric),
      correctNegative: count("correct-negative"), falsePositive: count("false-positive") },
    categoryAccuracy: { match: categoryRate("match"), mismatch: categoryRate("mismatch"),
      classifyUnavailable: categoryRate("classify-unavailable") },
    confusion: [...pairs.values()].sort((a, b) => a.label.localeCompare(b.label) || a.predicted.localeCompare(b.predicted)),
    ...(mode === "replay" ? { unavailableReasons } : {}),
  };
}

export function scoreReportLabels(
  resolved: ReturnType<typeof resolveReportLabels>,
  replayOutcomes?: ReadonlyMap<RoutingReportSession, DetectionOutcome>,
) {
  const sessions = resolved.sessions.map((label) => {
    const { owner, agent, session } = label.session;
    const replay = replayOutcomes?.get(label.session);
    return { owner, agent, session, labeledOrdinal: label.ordinal, labeledCategory: label.category,
      recorded: scoreSession(label, recordedOutcome(label)),
      ...(replay ? { replay: scoreSession(label, replay) } : {}),
    };
  });
  return {
    counts: resolved.counts,
    recorded: summarizeScores(sessions, "recorded"),
    ...(replayOutcomes ? { replay: summarizeScores(sessions, "replay") } : {}),
    sessions,
  };
}
