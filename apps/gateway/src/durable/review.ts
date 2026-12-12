import { createHash } from "node:crypto";
import {
  AgentDoc, defineExtension, GenerationTask, hook, InboxDoc, LiveDoc,
  type Conversation, type ConversationId, type EntryId, type Harness, type HookApi,
} from "@earendil-works/pi-durable";
import { withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { AgentConfig } from "@yoplai/shared";
import { resolveWorkspaceDir } from "../config/index.js";
import { ReplyReviewerStartError, type ExtensionRuntime, type LoadedReplyReviewer } from "../extensions/runtime.js";
import { logWarn } from "../logging.js";
import type { createDurableTools } from "./tools.js";
import { ReviewDoc } from "./state.js";

export function draftDigest(content: unknown): string {
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

function hasQueuedInput(items: readonly { mode: string }[] | undefined) {
  return items?.some(({ mode }) => mode !== "write") ?? false;
}

export const WITHHELD_REPLY = "The reply was withheld by review.";

async function untilAbort<T>(work: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work();
  signal.throwIfAborted();
  let cancel!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => { cancel = () => reject(signal.reason); });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([Promise.resolve().then(work), aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function createReplyReview(
  agent: AgentConfig,
  runtime: ExtensionRuntime,
  authority: ReturnType<typeof createDurableTools>["authority"],
  invisibleNames: ReturnType<typeof createDurableTools>["invisibleNames"],
  getHarness: () => Harness,
) {
  const active = new Map<ConversationId, { first: EntryId; reviewers: LoadedReplyReviewer[] }>();
  // The review window: from the moment a draft goes to the reviewer until its
  // verdict, and the rewrite continuation if any, is taken. Inputs wait it out,
  // because an inbox item would win over the continuation and lose the rewrite.
  const windows = new Map<ConversationId, { closed: Promise<void>; close: () => void }>();

  function openWindow(conversationId: ConversationId) {
    if (windows.has(conversationId)) return;
    let close!: () => void;
    const closed = new Promise<void>((resolve) => { close = resolve; });
    windows.set(conversationId, { closed, close });
  }

  function closeWindow(conversationId: ConversationId) {
    const window = windows.get(conversationId);
    windows.delete(conversationId);
    window?.close();
  }

  function end(conversationId: ConversationId) {
    const entries = active.get(conversationId)?.reviewers;
    active.delete(conversationId);
    for (const { reviewer, extensionId } of entries ?? []) {
      try {
        reviewer.end();
      } catch {
        logWarn("[durable] Reply reviewer cleanup failed", { extensionId, agentId: agent.id });
      }
    }
  }

  async function loadReviewers(conversationId: ConversationId) {
    const { agent, config, principal } = await authority(conversationId);
    return runtime.getReplyReviewers(
      agent, config, resolveWorkspaceDir(agent.workspaceDir ?? agent.workspace),
      principal.sessionId, principal.userId, principal,
    );
  }

  async function begin(api: HookApi, context: Context) {
    const live = await api.snapshot(LiveDoc, api.conversationId, context);
    const first = live?.run?.first;
    if (first === undefined) throw new Error("Reply review could not identify the input.");
    const existing = active.get(api.conversationId);
    if (existing?.first === first) return existing.reviewers;
    end(api.conversationId);
    const reviewers = await untilAbort(() => loadReviewers(api.conversationId), context.abortSignal);
    const started: LoadedReplyReviewer[] = [];
    active.set(api.conversationId, { first, reviewers: started });
    for (const item of reviewers) {
      started.push(item);
      try {
        item.reviewer.begin();
      } catch (error) {
        throw new ReplyReviewerStartError(item.extensionId, error);
      }
    }
    return started;
  }

  const extension = defineExtension({
    name: "yoplai-web-reply-review",
    hooks: [hook(GenerationTask, {
      async beforeRequest(request, api, context) {
        closeWindow(api.conversationId); // A rewrite continuation has been taken.
        const selected = (await api.snapshot(AgentDoc, api.conversationId, context))?.extensions;
        const hiddenTools = [...invisibleNames(Array.isArray(selected) ? selected : [])];
        try {
          const reviewers = await begin(api, context);
          await getHarness().commit(async (tx) => {
            const doc = await tx.doc(ReviewDoc, api.conversationId);
            const previous = doc.byTask[api.taskId]?.state;
            if (previous === "approved" || previous === "rejected") return;
            doc.byTask[api.taskId] = { state: reviewers.length || previous === "held" ? "held" : "stream", hiddenTools };
          }, context);
          const nudge = reviewers.map(({ reviewer }) => reviewer.nudge).filter(Boolean).join("\n\n");
          if (!nudge) return;
          const last = request.messages.at(-1);
          if (last?.role === "user" && typeof last.content === "string") {
            return { messages: [...request.messages.slice(0, -1), { ...last, content: last.content + "\n\n" + nudge }] };
          }
        } catch (error) {
          context.abortSignal?.throwIfAborted();
          // Streaming and history both require an affirmative stored decision.
          // When reviewer initialization fails, the generation remains private.
          const by = error instanceof ReplyReviewerStartError ? error.extensionId : undefined;
          await getHarness().commit(async (tx) => {
            (await tx.doc(ReviewDoc, api.conversationId)).byTask[api.taskId] = { state: "held", hiddenTools, ...(by !== undefined ? { by } : { unavailable: true }) };
          }, context);
          end(api.conversationId);
        }
      },
      afterResponse(message, api) {
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          closeWindow(api.conversationId);
          end(api.conversationId);
        }
      },
      async onYield(answer, api, context) {
        const digest = draftDigest(answer.content);
        let continuing = false;
        try {
          const doc = await api.snapshot(ReviewDoc, api.conversationId, context);
          const prior = doc?.byTask[api.taskId];
          if (prior?.state === "stream") {
            if (prior.answeredAt === undefined) {
              await getHarness().commit(async (tx) => {
                (await tx.doc(ReviewDoc, api.conversationId)).byTask[api.taskId] = { ...prior, answeredAt: api.now() };
              }, context);
            }
            return;
          }
          if (prior?.digest === digest && prior.state === "approved") return;
          if (prior?.digest === digest && prior.state === "rejected") {
            continuing = prior.hint !== undefined;
            return prior.hint ? { kind: "continue", continue: prior.hint } : undefined;
          }

          openWindow(api.conversationId);
          const reviewers = await begin(api, context);
          const live = await api.snapshot(LiveDoc, api.conversationId, context);
          const first = live?.run?.first;
          const rewritten = first !== undefined && doc?.rewriteFor === first && !prior?.hint;
          const draft = answer.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
          // An input queued at the final answer wins over a rewrite, so the draft goes out unlinted.
          const queued = hasQueuedInput((await api.snapshot(InboxDoc, api.conversationId, context))?.items);
          const verdicts = queued ? undefined
            : await untilAbort(() => Promise.all(reviewers.map(({ reviewer }) => reviewer.review(draft))), context.abortSignal);
          const hints = (verdicts ?? []).flatMap((verdict, index) =>
            verdict.ok ? [] : ["[" + reviewers[index].extensionId + "] " + verdict.rewriteHint]);
          // After the one rewrite round no verdict hides the answer: the last draft is published.
          const approved = reviewers.length > 0 && (hints.length === 0 || rewritten);
          const wanted = !rewritten && first !== undefined && hints.length
            ? "Rewrite your last reply using this feedback:\n" + hints.join("\n\n")
            : undefined;

          const hint = await getHarness().commit(async (tx) => {
            const stored = await tx.doc(ReviewDoc, api.conversationId);
            // Checked again with the verdict: an input queued while judging wins over the rewrite, and a rejected
            // draft is never hidden behind it.
            const superseded = !approved && reviewers.length > 0 && hasQueuedInput((await tx.doc(InboxDoc, api.conversationId)).items);
            const hint = superseded ? undefined : wanted;
            const hiddenTools = stored.byTask[api.taskId]?.hiddenTools;
            stored.byTask[api.taskId] = approved || superseded
              ? { state: "approved", digest, answeredAt: api.now(), ...(hiddenTools && { hiddenTools }) }
              : { state: "rejected", digest, ...(hiddenTools && { hiddenTools }), ...(hint ? { hint } : {}) };
            if (hint !== undefined) stored.rewriteFor = first;
            return hint;
          }, context);

          if (!hint && verdicts && wanted === undefined) {
            for (const [index, { reviewer, extensionId }] of reviewers.entries()) {
              try {
                await untilAbort(() => reviewer.done?.(verdicts[index], { rewritten }), context.abortSignal);
              } catch {
                context.abortSignal?.throwIfAborted();
                logWarn("[durable] Reply reviewer completion failed", { extensionId, agentId: agent.id });
              }
            }
          }
          continuing = hint !== undefined;
          return hint ? { kind: "continue", continue: hint } : undefined;
        } finally {
          if (!continuing) {
            closeWindow(api.conversationId);
            end(api.conversationId);
          }
        }
      },
    })],
  });
  return {
    extension,
    /** Whether a draft is being judged, or its rewrite is about to start, in this conversation. */
    reviewWindowOpen(conversationId: ConversationId) {
      return windows.has(conversationId);
    },
    /**
     * Resolves once the review window is closed. A window outliving its run (an
     * abort, a dropped continuation) is closed here, so it can never stick open.
     */
    async waitForReviewWindow(conversation: Conversation, context: Context) {
      const window = windows.get(conversation.id);
      if (!window) return;
      const stop = new AbortController();
      const idle = conversation.waitForIdle(withAbortSignal(stop.signal, context)).then(() => true);
      idle.catch(() => undefined); // Aborted below once the window closes first.
      try {
        if (await Promise.race([window.closed.then(() => false), idle])) closeWindow(conversation.id);
      } finally {
        stop.abort();
      }
    },
    close() {
      for (const task of active.keys()) end(task);
      for (const task of [...windows.keys()]) closeWindow(task);
    },
  };
}
