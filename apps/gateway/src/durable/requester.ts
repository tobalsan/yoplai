import type { ConversationId, SubmissionId, Tx } from "@earendil-works/pi-durable";
import { channelWorkspace, type ChannelActor } from "@yoplai/shared";
import type { WebSender } from "./contract.js";
import { fallbackOriginalInputs } from "./fallback.js";
import { InputEntry } from "./state.js";

export function isHumanInput(input: { surface?: string; extension?: true; subagent?: unknown }) {
  return !input.extension && !input.subagent;
}

type Requester = { sender: WebSender } | { owner?: string; actor: ChannelActor };

export function requesterOwner(requester: Requester) {
  return "sender" in requester ? requester.sender.id : requester.owner;
}

function sameRequester(a: Requester, b: Requester) {
  const ownerA = requesterOwner(a);
  const ownerB = requesterOwner(b);
  if (ownerA !== undefined && ownerB !== undefined) return ownerA === ownerB;
  return "actor" in a && "actor" in b && a.actor.id === b.actor.id &&
    a.actor.surface === b.actor.surface && channelWorkspace(a.actor) === channelWorkspace(b.actor);
}

export async function inputsFromRequester(tx: Tx, conversation: ConversationId, inputs: SubmissionId[], requester: Requester) {
  let matched = false;
  const pending = new Set(inputs);
  for (const id of pending) {
    const submission = await tx.submission(id);
    if (submission?.type === "continue") {
      for (const original of await fallbackOriginalInputs(tx, conversation, id)) pending.add(original);
      continue;
    }
    const entry = submission?.entry === undefined ? undefined : await tx.entry(InputEntry, submission.entry);
    if (!entry || !sameRequester(entry.data, requester)) return false;
    matched = true;
  }
  return matched;
}
