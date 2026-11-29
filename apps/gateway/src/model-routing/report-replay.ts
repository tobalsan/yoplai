import { InMemoryCredentialStore, InMemoryModelsStore, type ModelsStoreEntry } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { createRoutingClassifier } from "./classifier.js";
import type { DetectionOutcome, LabeledSession } from "./report-labels.js";
import type { RoutingReportSession } from "./report.js";

type Classifier = ReturnType<typeof createRoutingClassifier>;

export async function createReplayRuntime(configDir: string) {
  const modelsStore = new InMemoryModelsStore();
  // Pi's file-backed stores create and lock files even when reading.
  const cached = await readFile(path.join(configDir, "models-store.json"), "utf8").then((text) => {
    const snapshot: { openai?: ModelsStoreEntry } | null = JSON.parse(text.replace(/^\uFEFF/, ""));
    return snapshot?.openai;
  }).catch(() => undefined);
  if (Array.isArray(cached?.models)) await modelsStore.write("openai", cached);
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: path.join(configDir, "models.json"),
    modelsStore,
    refreshOnCreate: false,
  });
  await runtime.refresh({ providers: ["openai"], allowNetwork: false });
  return runtime;
}

export function estimateReplay(sessions: readonly LabeledSession[]) {
  const predicates = sessions.reduce((sum, label) => sum + label.users.length, 0);
  const categories = sessions.filter((label) => label.category !== undefined).length;
  return { predicates, categories };
}

export async function replayReportLabels(sessions: readonly LabeledSession[], classifier: Classifier) {
  const outcomes = new Map<RoutingReportSession, DetectionOutcome>();
  for (const label of sessions) outcomes.set(label.session, await replaySession(label, classifier));
  return outcomes;
}

async function replaySession(label: LabeledSession, classifier: Classifier): Promise<DetectionOutcome> {
  for (const [index, entry] of label.users.entries()) {
    if (!entry.text) continue;
    const input = { agentId: label.session.agent, text: entry.text };
    const predicate = await classifier.checkWorkRequest(input).catch(() => ({ status: "unavailable", reason: "provider_error" } as const));
    if (predicate.status === "unavailable") {
      return { scorable: false, detectedOrdinal: null, reason: predicate.reason };
    }
    if (!predicate.isWorkRequest) continue;
    const detectedOrdinal = index + 1;
    const classification = label.category && detectedOrdinal === label.ordinal
      ? await classifier.classifyCategory({ ...input, categories: label.categories }).catch(() => undefined)
      : undefined;
    return { scorable: true, detectedOrdinal, predictedCategory: classification?.status === "ok" ? classification.category : undefined };
  }
  return { scorable: true, detectedOrdinal: null };
}
