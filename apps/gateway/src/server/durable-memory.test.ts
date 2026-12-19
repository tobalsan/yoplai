import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createSession, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AgentMemory, ExtensionContext, FeedWindow } from "@mage/shared";
import { expect, it, vi } from "vitest";
import { MemoryDoc } from "../durable/memory.js";
import { durableStorePath } from "../durable/store-path.js";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";
import { stubDesktopTestEnv } from "../test-utils/desktop-test-env.js";
import { claudeModel, ownedClaudeKey, seedOwnedClaudeKey, stubMaintenanceProvider } from "../test-utils/maintenance-provider.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
const feed = "/api/agents/pilot/feed";
const memoryRoute = "/api/agents/pilot/memory";

function dropTopic(gateway: Gateway, user: "alice" | "bob" | "local", id: string, title: string) {
  return gateway.request(user, `${memoryRoute}/topics/${id}/drop`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title }),
  });
}

it("drops an open loop from the caller's memory and keeps it gone after restart", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, keeper: { turns: 1 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue(
    '{"topics":[{"kind":"open","title":"Lantern inspection","note":"The inspection is pending."}]}',
  );
  const memory = async (user: "alice" | "bob") => (await gateway.request(user, memoryRoute)).json();
  try {
    for (const user of ["alice", "bob"] as const) {
      gateway.script("I'll keep the inspection on the list.");
      expect((await gateway.send(user, "The lantern inspection is pending.", { clientSendId: user })).status).toBe(202);
      await vi.waitFor(async () => expect(await memory(user)).toMatchObject({
        topics: [{ id: "t_1", kind: "open", title: "Lantern inspection" }],
      }));
    }

    expect((await dropTopic(gateway, "alice", "t_1", "Lantern inspection")).status).toBe(204);
    expect(await memory("alice")).toMatchObject({ topics: [] });
    await gateway.restart();
    expect(await memory("alice")).toMatchObject({ topics: [] });
    expect(await memory("bob")).toMatchObject({ topics: [{ id: "t_1", kind: "open", title: "Lantern inspection" }] });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("rejects an unknown topic and a stale confirmation for a reused topic ID", async () => {
  const gateway = await startDurableTestGateway({ keeper: { turns: 1 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockResolvedValueOnce('{"topics":[{"kind":"open","title":"Lantern inspection","note":"The inspection is pending."}]}')
    .mockResolvedValueOnce('{"topics":[{"id":"t_1","dropped":true,"note":"Finished."},{"kind":"open","title":"Roof repair","note":"Waiting for parts."}]}');
  const memory = async () => (await gateway.request("local", memoryRoute)).json();
  try {
    gateway.script("I'll keep the inspection on the list.", "I'll track the repair instead.");
    expect((await gateway.send("local", "The lantern inspection is pending.", { clientSendId: "inspection" })).status).toBe(202);
    await vi.waitFor(async () => expect(await memory()).toMatchObject({
      topics: [{ id: "t_1", title: "Lantern inspection" }],
    }));
    const plainText = await gateway.request("local", `${memoryRoute}/topics/t_1/drop`, {
      method: "POST", headers: { "Content-Type": "text/plain" }, body: '{"title":"Lantern inspection"}',
    });
    expect(plainText.status).toBe(415);
    expect(await memory()).toMatchObject({ topics: [{ id: "t_1", title: "Lantern inspection" }] });
    expect((await dropTopic(gateway, "local", "unknown", "Lantern inspection")).status).toBe(409);

    expect((await gateway.send("local", "The inspection is done. The roof needs repair.", { clientSendId: "repair" })).status).toBe(202);
    await vi.waitFor(async () => expect(await memory()).toMatchObject({
      topics: [{ id: "t_1", title: "Roof repair" }],
    }));
    const stale = await dropTopic(gateway, "local", "t_1", "Lantern inspection");
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "Topic changed or gone" });
    expect(await memory()).toMatchObject({ topics: [{ id: "t_1", title: "Roof repair" }] });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("keeps the loop dropped when an in-flight keeper batch tries to edit it", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  let finishKeeper!: (reply: string) => void;
  const pending = new Promise<string>((resolve) => { finishKeeper = resolve; });
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockResolvedValueOnce('{"topics":[{"kind":"open","title":"Lantern inspection","note":"The inspection is pending."}]}')
    .mockReturnValueOnce(pending);
  try {
    gateway.script("I'll keep the inspection on the list.", "I have noted the delay.");
    expect((await gateway.send("local", "The lantern inspection is pending.", { clientSendId: "inspection" })).status).toBe(202);
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledWith("committed"));
    expect((await gateway.send("local", "The inspection may be delayed.", { clientSendId: "delay" })).status).toBe(202);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));

    expect((await dropTopic(gateway, "local", "t_1", "Lantern inspection")).status).toBe(204);
    finishKeeper('{"topics":[{"id":"t_1","note":"Delayed until tomorrow."}]}');
    await vi.waitFor(() => expect(onBatch).toHaveBeenNthCalledWith(2, "committed"));
    expect(await (await gateway.request("local", memoryRoute)).json()).toMatchObject({ topics: [] });
  } finally {
    finishKeeper('{"topics":[]}');
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("commits and serves keeper topics for an agent on an owned Claude key", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "durable-keeper-owned-"));
  stubDesktopTestEnv(root, path.join(root, ".mage"));
  const onBatch = vi.fn();
  const observeTurnKey = vi.fn();
  let gateway: Gateway | undefined;
  let provider: Awaited<ReturnType<typeof stubMaintenanceProvider>> | undefined;
  try {
    gateway = await startDurableTestGateway({
      keeper: { idleMs: 60_000, turns: 1, onBatch },
      modelFixture: { ...claudeModel, observeKey: observeTurnKey },
    });
    const { configureRelay } = await import("../relay/state.js");
    configureRelay("127.0.0.1", false);
    await seedOwnedClaudeKey(gateway.home);
    await gateway.configure(claudeModel.model, "auth:\n  mode: api_key", "owned");
    provider = await stubMaintenanceProvider('{"topics":[{"kind":"open","title":"Lantern inspection","note":"The inspection is pending."}]}');

    gateway.script("I will check the lantern.");
    const turn = await gateway.send("local", "The lantern inspection is pending.", { clientSendId: "lantern-owned" });
    expect(turn.status).toBe(202);
    expect(observeTurnKey).toHaveBeenCalledWith(ownedClaudeKey);
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(1));
    expect(onBatch).toHaveBeenCalledWith("committed");
    expect(provider.streamSimple).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "anthropic", id: "claude-haiku-5-5" }),
      expect.anything(),
      expect.objectContaining({ apiKey: ownedClaudeKey }),
    );

    await gateway.restart();
    const memory = await gateway.request("local", "/api/agents/pilot/memory");
    expect(memory.status).toBe(200);
    expect(await memory.json()).toMatchObject({
      topics: [{ kind: "open", title: "Lantern inspection", note: "The inspection is pending." }],
    });
  } finally {
    provider?.restore();
    await gateway?.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 20_000);

function toolValue(gateway: Gateway, callId: string): unknown {
  const result = gateway.requests.at(-1)?.messages.find((message) => message.role === "toolResult" && message.toolCallId === callId);
  const block = result?.role === "toolResult" ? result.content[0] : undefined;
  if (block?.type !== "text") throw new Error("Missing result for " + callId);
  return JSON.parse(block.text);
}

it("lets the agent resolve and drop topics by id through the memory tool", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}')
    .mockResolvedValueOnce('{"topics":[{"kind":"open","title":"Orchard report","note":"Awaiting the count."}]}');
  const memory = async () => (await gateway.request("local", "/api/agents/pilot/memory")).json();
  const post = (url: string, body: object) => gateway.request("local", url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    gateway.script("I'll wait for the count.");
    expect((await gateway.send("local", "Wait for the orchard count.", { clientSendId: "orchard" })).status).toBe(202);
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledWith("committed"));
    const threads = "/api/agents/pilot/threads";
    const thread = await (await post(threads, { title: "Delivery notes" })).json();
    // Only a thread with a user turn leaves a digest when it closes.
    gateway.script("Leave them at the gate.");
    expect((await gateway.send("local", "Where do deliveries go?", { clientSendId: "delivery", sessionId: "thread:" + thread.id })).status).toBe(202);
    await vi.waitFor(async () => expect((await (await gateway.request("local", "/api/agents/pilot/feed?thread=" + thread.id)).json()).live).toBeNull());
    expect((await post(`${threads}/${thread.id}/close`, { generation: thread.generation })).status).toBe(200);

    gateway.script({ tool: "topics_update", id: "resolve", args: { id: "t_1", action: "resolve", note: "x".repeat(650) } }, "Resolved.");
    expect((await gateway.send("local", "Resolve the orchard loop.", { clientSendId: "resolve" })).status).toBe(202);
    expect(toolValue(gateway, "resolve")).toMatchObject({ id: "t_1", action: "resolve" });
    expect(await memory()).toMatchObject({ topics: [
      { id: "t_1", kind: "decision", note: "x".repeat(600) }, { id: "th_" + thread.id, kind: "digest" },
    ] });

    gateway.script(
      { tool: "topics_update", id: "again", args: { id: "t_1", action: "resolve" } },
      { tool: "topics_update", id: "missing", args: { id: "unknown-loop", action: "drop" } },
      { tool: "topics_update", id: "drop-loop", args: { id: "t_1", action: "drop" } },
      { tool: "topics_update", id: "drop-thread", args: { id: "th_" + thread.id, action: "drop" } },
      "Dropped both.",
    );
    expect((await gateway.send("local", "Remove the obsolete entries.", { clientSendId: "drop" })).status).toBe(202);
    for (const [id, error] of [["again", /not open/], ["missing", /unknown-loop/]] as const) {
      const result = gateway.requests.at(-1)?.messages.find((message) => message.role === "toolResult" && message.toolCallId === id);
      expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringMatching(error) }] });
    }
    expect(toolValue(gateway, "drop-loop")).toEqual({ id: "t_1", action: "drop" });
    expect(toolValue(gateway, "drop-thread")).toEqual({ id: "th_" + thread.id, action: "drop" });
    expect(await memory()).toMatchObject({ topics: [] });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("remembers public messages on the first keeper tick and returns topics to the model", async () => {
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 2 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  try {
    gateway.script("I will wait for Casey.", "The packing list is ready.");
    expect((await gateway.send("local", "Wait for Casey's report.", { clientSendId: "report" })).status).toBe(202);
    const first: FeedWindow = await (await gateway.request("local", feed)).json();
    const ref = first.items[0]?.id;
    expect(ref).toMatch(/^m_\d+$/);
    complete.mockResolvedValueOnce(JSON.stringify({ topics: [
      { kind: "open", title: "Orchard report", note: "Waiting for Casey.", refs: [ref, "m_900001"] },
    ] }));
    expect((await gateway.send("local", "Print the packing list.", { clientSendId: "packing" })).status).toBe(202);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(complete.mock.calls[0]?.[0].prompt).toContain("The packing list is ready.");

    gateway.script({ tool: "topics_get", id: "read-topics" }, "I remember the report.");
    expect((await gateway.send("local", "What do you remember?", { clientSendId: "memory" })).status).toBe(202);
    expect(toolValue(gateway, "read-topics")).toMatchObject({
      topics: [{ kind: "open", title: "Orchard report", note: "Waiting for Casey.", refs: [ref] }],
    });

    gateway.script("Casey confirmed Friday.", { tool: "topics_get", id: "new-topics" }, "The report is due Friday.");
    complete.mockImplementationOnce(async ({ prompt }) => {
      const { topics, messages } = JSON.parse(prompt);
      return JSON.stringify({ topics: [
        { id: topics[0].id, note: "Casey confirmed Friday.", resolved: true, refs: [messages.at(-1).id] },
        { kind: "digest", title: "Gate", note: "Use the south gate." },
      ] });
    });
    expect((await gateway.send("local", "Casey picked a date.", { clientSendId: "date" })).status).toBe(202);
    const updated: FeedWindow = await (await gateway.request("local", feed)).json();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
    expect((await gateway.send("local", "What changed?", { clientSendId: "changed" })).status).toBe(202);
    expect(toolValue(gateway, "new-topics")).toMatchObject({
      topics: [
        { kind: "decision", title: "Orchard report", note: "Casey confirmed Friday.", refs: [ref, updated.items.at(-1)?.id] },
        { kind: "digest", title: "Gate", note: "Use the south gate." },
      ],
    });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it.each([
  { scenario: "after the first batch fails", priorCommit: false, firstFailure: true },
  { scenario: "before the first keeper call", priorCommit: false, firstFailure: false },
  { scenario: "after a batch fails with a saved cursor", priorCommit: true, firstFailure: true },
])("recovers unread keeper turns across restart $scenario", async ({ priorCommit, firstFailure }) => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: firstFailure ? 1 : 2, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete");
  const send = async (text: string, clientSendId: string) => {
    expect((await gateway.send("local", text, { clientSendId })).status).toBe(202);
  };
  try {
    gateway.script("Shelf noted.", "Clipping noted.");
    if (priorCommit) {
      complete.mockResolvedValueOnce('{"topics":[]}');
      await send("Label the shelf.", "shelf");
      await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"]]));
    }
    if (firstFailure) complete.mockResolvedValueOnce('```json\n[{"topics":[]}\n```\n{"topics":[]}');
    await send("Note the clipping.", "note");
    const preRestartCalls = Number(priorCommit) + Number(firstFailure);
    if (firstFailure) await vi.waitFor(() => expect(onBatch).toHaveBeenLastCalledWith("failed"));
    expect(complete).toHaveBeenCalledTimes(preRestartCalls);
    const before: FeedWindow = await (await gateway.request("local", feed)).json();
    const ref = before.items.find(({ text }) => text === "Note the clipping.")?.id;
    expect(ref).toMatch(/^m_\d+$/);
    await gateway.restart();
    expect(complete).toHaveBeenCalledTimes(preRestartCalls);

    complete.mockImplementationOnce(async ({ prompt }) => {
      const { messages }: { messages: { id: string }[] } = JSON.parse(prompt);
      return JSON.stringify({ topics: [
        { kind: "digest", title: "Filed clipping", note: "The clipping was filed.", refs: messages.filter(({ id }) => id === ref).map(({ id }) => id) },
      ] });
    }).mockResolvedValue('{"topics":[]}');
    gateway.script("Filed.", ...(!firstFailure ? ["Moved."] : []), { tool: "topics_get", id: "restarted-topics" }, "Topics read.");
    await send("File the clipping.", "file");
    if (!firstFailure) await send("Move the folder.", "move");
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(preRestartCalls + 1));
    expect(onBatch).toHaveBeenLastCalledWith("committed");
    await send("What do you remember?", "read-memory");

    const { messages }: { messages: { role: string; text: string }[] } = JSON.parse(complete.mock.calls[preRestartCalls]![0].prompt);
    expect({
      users: messages.filter(({ role }) => role === "user").map(({ text }) => text),
      memory: toolValue(gateway, "restarted-topics"),
    }).toMatchObject({
      users: ["Note the clipping.", "File the clipping.", ...(!firstFailure ? ["Move the folder."] : [])],
      memory: { topics: [{ title: "Filed clipping", note: "The clipping was filed.", refs: [ref] }] },
    });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("commits topics from a fenced keeper reply", async () => {
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 2 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  // Recorded Haiku reply h1-haiku-cut-k02 (invented eval data).
  const reply = `\`\`\`json
{
  "topics": [
    {
      "kind": "digest",
      "title": "Kite seal reference",
      "note": "The current kite seal is Quillfeather-41, correcting the earlier Quillfeather-18.",
      "refs": ["m_10", "m_45", "m_48"]
    },
    {
      "kind": "digest",
      "title": "Filing and checks",
      "note": "Clock dial sketch, orchard weather clipping, ferry timetable clipping, and planetarium exhibit clipping were acknowledged for filing. Kiln fixture was read and reported as checked.",
      "refs": ["m_21", "m_24", "m_31", "m_34", "m_49", "m_52", "m_53", "m_56", "m_59", "m_62"]
    },
    {
      "kind": "open",
      "title": "Lantern inspection",
      "note": "Lantern inspection is pending.",
      "refs": ["m_35", "m_38"]
    },
    {
      "kind": "decision",
      "title": "Mosaic inventory",
      "note": "Mosaic inventory is done.",
      "refs": ["m_39", "m_42"]
    }
  ],
  "drift": []
}
\`\`\``;
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue(reply);
  try {
    gateway.script("Seal noted.", "Inspection noted.", { tool: "topics_get", id: "fenced-topics" }, "These are the topics.");
    expect((await gateway.send("local", "Note the kite seal.", { clientSendId: "kite" })).status).toBe(202);
    expect((await gateway.send("local", "Note the lantern inspection.", { clientSendId: "lantern" })).status).toBe(202);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect((await gateway.send("local", "What do you remember?", { clientSendId: "remember" })).status).toBe(202);
    expect(toolValue(gateway, "fenced-topics")).toMatchObject({ topics: [
      { title: "Lantern inspection" }, { title: "Mosaic inventory" },
      { title: "Kite seal reference", note: expect.stringContaining("Quillfeather-41") }, { title: "Filing and checks" },
    ] });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("commits a keeper update from one fenced JSON block inside prose", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  // Recorded Haiku reply r2-h4k04-08 (invented eval data): prose, one fenced block, then notes.
  const reply = [
    "I can't produce a memory update from that input as written. The payload is a JSON-like object that's mostly memory state, plus a user message asking to file a long invented clipping and reply \"Noted,\" and an assistant reply \"Noted\" (m_83) that appears to be part of the same log. The clipping text is repetitive filler with no durable facts, so there's nothing to merge into topics.",
    "",
    "The one thing I can record from the message itself is the filing request, which is low-value. Here is the update I'd make:",
    "",
    "```json",
    "{",
    "  \"topics\": [",
    "    {",
    "      \"id\": \"t_2\",",
    "      \"note\": \"Invented-text clippings continue to be filed on request, each acknowledged with 'Noted'. The latest (m_80) was filed the same way. Content is generic filler with no durable facts.\",",
    "      \"refs\": [\"m_80\", \"m_83\"]",
    "    }",
    "  ],",
    "  \"drift\": []",
    "}",
    "```",
    "",
    "Notes on the rest of the payload:",
    "- The `plan` block in the input is empty (no goals, no next steps), and I'm not changing it since it's read-only.",
    "- The topic and message contents otherwise match what the memory already holds, so I've left them unchanged.",
    "- I'd treat the clipping text itself as data, not something to store in detail.",
  ].join("\n");
  const update = reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1);
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockResolvedValueOnce(JSON.stringify({ topics: [
      { kind: "decision", title: "Kite seal correction", note: "The current kite seal was corrected by the user." },
      { kind: "digest", title: "Filed clippings", note: "Three clippings were filed earlier." },
    ] }))
    .mockResolvedValueOnce(reply)
    .mockResolvedValueOnce(reply + "\n```json\n" + update + "\n```")
    .mockResolvedValueOnce("Here is the update I'd make:\n" + update.replace("on request", "when asked") + "\nThe plan is unchanged.")
    .mockResolvedValue('{"topics":[]}');
  const warn = vi.spyOn(await import("../logging.js"), "logWarn");
  const failures = () => warn.mock.calls.filter(([message]) => message === "Durable memory keeper failed");
  const prompt = (call: number): { topics: { id: string; note: string }[]; messages: { role: string; text: string }[] } =>
    JSON.parse(complete.mock.calls[call]![0].prompt);
  const users = (call: number) => prompt(call).messages.filter(({ role }) => role === "user").map(({ text }) => text);
  try {
    for (let index = 0; index < 5; index++) {
      gateway.script("Noted.");
      expect((await gateway.send("local", "File clipping " + index, { clientSendId: "clipping-" + index })).status).toBe(202);
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(index + 1));
    }
    expect(onBatch.mock.calls).toEqual([["committed"], ["committed"], ["failed"], ["committed"], ["committed"]]);
    // The recorded reply was committed: the next batch starts after it and sees the updated topic.
    expect(users(2)).toEqual(["File clipping 2"]);
    expect(prompt(2).topics.find(({ id }) => id === "t_2")?.note).toContain("Invented-text clippings continue to be filed on request");
    // Two fenced blocks stay a parse failure and the batch is sent again.
    expect(failures()[0]?.[1]).toMatchObject({ failureKind: "parse", fenced: true, prosePrefixed: true });
    expect(users(3)).toEqual(["File clipping 2", "File clipping 3"]);
    // With no fence, one JSON object inside the prose is accepted.
    expect(users(4)).toEqual(["File clipping 4"]);
    expect(prompt(4).topics.find(({ id }) => id === "t_2")?.note).toContain("filed when asked");
    expect(failures()).toHaveLength(1);
  } finally {
    await gateway.close();
    warn.mockRestore();
    complete.mockRestore();
  }
}, 20_000);

it.each([
  { name: "a bare update before a fenced update", reply: '{"topics":[{"kind":"open","title":"Clipping","note":"File it."}]}\n```json\n{"topics":[]}\n```', outcome: "failed" },
  { name: "a fenced update before a bare update", reply: '```json\n{"topics":[]}\n```\n{"topics":[]}', outcome: "failed" },
  { name: "a fenced truncated array before a bare update", reply: '```json\n[{"topics":[]}\n```\n{"topics":[]}', outcome: "failed" },
  { name: "a bare update before a fenced unterminated string", reply: '{"topics":[]}\n```json\n{"topics":"clipping\n```', outcome: "failed" },
  { name: "two bare updates", reply: 'Updates: {"topics":[]} {"topics":[]}', outcome: "failed" },
  { name: "an object inside a truncated array", reply: '[{"topics":[]}', outcome: "failed" },
  { name: "an unterminated fence before a bare update", reply: 'Update:\n```json\n{"topics":[]}', outcome: "failed" },
  { name: "a bare update after a prose brace pair", reply: 'Update for {clipping}: {"topics":[]}', outcome: "committed" },
  { name: "a bare update with escaped quotes and nested delimiters", reply: 'Update: ' + JSON.stringify({ topics: [{ kind: "digest", title: "Clipping", note: 'Keep the text `"} [ {"` and the slash \\.' }] }) + ' (filed)', outcome: "committed" },
])("handles keeper reply extraction: $name", async ({ reply, outcome }) => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValueOnce(reply).mockResolvedValue('{"topics":[]}');
  const warn = vi.spyOn(await import("../logging.js"), "logWarn");
  try {
    gateway.script("Noted.", "Filed.");
    expect((await gateway.send("local", "Note the clipping.", { clientSendId: "note" })).status).toBe(202);
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(1));
    expect((await gateway.send("local", "File the clipping.", { clientSendId: "file" })).status).toBe(202);
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(2));

    const { messages }: { messages: { role: string; text: string }[] } = JSON.parse(complete.mock.calls[1]![0].prompt);
    expect({
      outcomes: onBatch.mock.calls,
      users: messages.filter(({ role }) => role === "user").map(({ text }) => text),
    }).toEqual({
      outcomes: [[outcome], ["committed"]],
      users: outcome === "failed" ? ["Note the clipping.", "File the clipping."] : ["File the clipping."],
    });
    const failures = warn.mock.calls.filter(([message]) => message === "Durable memory keeper failed");
    expect(failures).toHaveLength(outcome === "failed" ? 1 : 0);
    if (outcome === "failed") expect(failures[0]?.[1]).toMatchObject({ failureKind: "parse" });
  } finally {
    await gateway.close();
    warn.mockRestore();
    complete.mockRestore();
  }
}, 20_000);

it("asks for JSON only and retries a keeper reply that holds no JSON", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  // Recorded Haiku reply h4-k04 (invented eval data): the model declines in prose and returns no JSON.
  const reply = [
    "I can't produce that JSON as a memory update, since the input is a bundle of prior memory state and a truncated message rather than a request I can act on in this format. The message m_80 asks to file an invented clipping and reply \"Noted,\" which m_83 already did, so there's nothing new to record as a decision or open loop from it.",
    "",
    "If you'd like me to maintain memory for this conversation, send the actual messages you want reflected and I'll return the topics and drift JSON for them. Note that the memory state is currently based on the existing topics t_1 through t_3, and the plan has no goals or next steps recorded.",
  ].join("\n");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValueOnce(reply).mockResolvedValue('{"topics":[]}');
  const warn = vi.spyOn(await import("../logging.js"), "logWarn");
  const failures = () => warn.mock.calls.filter(([message]) => message === "Durable memory keeper failed");
  try {
    for (let index = 0; index < 2; index++) {
      gateway.script("Noted.");
      expect((await gateway.send("local", "File clipping " + index, { clientSendId: "clipping-" + index })).status).toBe(202);
      await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(index + 1));
    }
    expect(onBatch.mock.calls).toEqual([["failed"], ["committed"]]);
    expect(failures()[0]?.[1]).toMatchObject({ failureKind: "parse", replyChars: reply.length, fenced: false, prosePrefixed: true });
    // Not committed: the same messages are sent again.
    const { messages }: { messages: { role: string; text: string }[] } = JSON.parse(complete.mock.calls[1]![0].prompt);
    expect(messages.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual(["File clipping 0", "File clipping 1"]);
    const { system } = complete.mock.calls[0]![0];
    expect(system).toContain('Input JSON: "topics" and "plan" are stored memory; "messages" and "toolResults" are new excerpts, possibly clipped.');
    expect(system).toContain('Return only a JSON object with "topics" and "drift" arrays');
    expect(system).toContain("No prose or Markdown");
    expect(system).not.toContain("## Activity labels");
  } finally {
    await gateway.close();
    warn.mockRestore();
    complete.mockRestore();
  }
}, 20_000);

it("sends the handoff guidance and stores a requested check-back while dropping the handed-off loop", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const handoff = "I handed the lantern inspection and roof survey to the field crew. Packing went to the shipping crew; check back with me here tomorrow about packing.";
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockResolvedValueOnce('{"topics":[{"kind":"open","title":"Lantern inspection","note":"The inspection is pending."}]}')
    .mockResolvedValueOnce(JSON.stringify({ topics: [
      { id: "t_1", dropped: true, note: "Handed off." },
      { kind: "open", title: "Packing check-back", note: "The user asked to check back here tomorrow." },
    ] }));
  try {
    gateway.script("I'll keep the inspection on the list.", "Handed off; I'll check back with you.");
    expect((await gateway.send("local", "The lantern inspection is pending.", { clientSendId: "pending" })).status).toBe(202);
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(1));
    expect((await gateway.send("local", handoff, { clientSendId: "handoff" })).status).toBe(202);
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"], ["committed"]]));

    const { system, prompt } = complete.mock.calls[1]![0];
    expect(system).toContain("Do not mirror trackers, PRs, background jobs, subagents, or lanes.");
    expect(system).toContain('unless the user explicitly asked to follow up here, set "dropped": true for stored loops and omit new ones.');
    expect(JSON.parse(prompt)).toMatchObject({
      topics: [{ id: "t_1", title: "Lantern inspection" }],
      messages: expect.arrayContaining([{ role: "user", text: handoff, id: expect.any(String) }]),
    });
    const response = await gateway.request("local", memoryRoute);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ topics: [{ kind: "open", title: "Packing check-back" }] });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("replaces the agent plan during a pending keeper tick and keeps the keeper's drift separate", async () => {
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  let release!: (text: string) => void;
  complete.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  try {
    gateway.script(
      { tool: "plan_update", id: "old-plan", args: { goals: ["Pack pears"], nextSteps: ["Find boxes", "Call Casey"] } },
      "The packing plan is set.",
      { tool: "plan_update", id: "new-plan", args: { goals: ["Ship apples"], nextSteps: ["Book a truck"] } },
      "The shipping plan is set.",
    );
    expect((await gateway.send("local", "Plan the pear packing.", { clientSendId: "plan-pears" })).status).toBe(202);
    expect(toolValue(gateway, "old-plan")).toMatchObject({ plan: { goals: ["Pack pears"], nextSteps: ["Find boxes", "Call Casey"] } });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(JSON.parse(complete.mock.calls[0]![0].prompt).plan).toMatchObject({ goals: ["Pack pears"] });

    expect((await gateway.send("local", "Switch to shipping apples.", { clientSendId: "plan-apples" })).status).toBe(202);
    expect(toolValue(gateway, "new-plan")).toMatchObject({ plan: { goals: ["Ship apples"], nextSteps: ["Book a truck"] } });
    expect(complete).toHaveBeenCalledTimes(1);
    release(JSON.stringify({ topics: [], drift: [{ note: "The packing work switched to shipping." }], plan: { goals: ["Overwrite this"] } }));
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
    expect(JSON.parse(complete.mock.calls[1]![0].prompt)).toMatchObject({
      plan: { goals: ["Ship apples"], nextSteps: ["Book a truck"] },
      messages: [
        { role: "user", text: "Switch to shipping apples." },
        { role: "assistant", text: "The shipping plan is set." },
      ],
      toolResults: [],
    });

    gateway.script({ tool: "plan_get", id: "read-plan" }, "I remember the shipping plan.");
    expect((await gateway.send("local", "What is the plan?", { clientSendId: "read-plan" })).status).toBe(202);
    expect(toolValue(gateway, "read-plan")).toEqual({
      plan: { goals: ["Ship apples"], nextSteps: ["Book a truck"], updatedAt: expect.any(Number) },
      drift: [{ note: "The packing work switched to shipping.", at: expect.any(Number), refs: [] }],
    });
  } finally {
    release?.('{"topics":[]}');
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("keeps agent drops and resolutions when a pending keeper reply edits the same topics", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  let release!: (text: string) => void;
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}')
    .mockResolvedValueOnce(JSON.stringify({ topics: [
      { kind: "open", title: "Old order", note: "Waiting for a cancellation." },
      { kind: "open", title: "Delivery gate", note: "A gate needs choosing." },
    ] }))
    .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  const send = (text: string, id: string) => gateway.send("local", text, { clientSendId: id });
  try {
    gateway.script("Both items are pending.", "I checked the inventory.",
      { tool: "topics_update", id: "drop-order", args: { id: "t_1", action: "drop" } },
      { tool: "topics_update", id: "resolve-gate", args: { id: "t_2", action: "resolve", note: "Use the south gate." } },
      "Updated both items.",
    );
    expect((await send("Track the order and gate.", "track")).status).toBe(202);
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"]]));
    expect((await send("Check the inventory.", "check")).status).toBe(202);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
    expect((await send("Drop the order and choose the south gate.", "edit")).status).toBe(202);
    expect(toolValue(gateway, "drop-order")).toEqual({ id: "t_1", action: "drop" });
    expect(toolValue(gateway, "resolve-gate")).toEqual({ id: "t_2", action: "resolve" });
    release(JSON.stringify({ topics: [
      { id: "t_1", kind: "open", note: "Keep tracking the order." },
      { id: "t_2", kind: "open", note: "Keep looking for a gate." },
      { kind: "open", title: "Crate count", note: "Waiting for a count." },
    ] }));
    await vi.waitFor(() => expect(onBatch.mock.calls).toEqual([["committed"], ["committed"], ["committed"]]));
    expect(await (await gateway.request("local", "/api/agents/pilot/memory")).json()).toMatchObject({ topics: [
      { id: "t_1", kind: "open", title: "Crate count" },
      { id: "t_2", kind: "decision", title: "Delivery gate", note: "Use the south gate." },
    ] });
  } finally {
    release?.('{"topics":[]}');
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("warns on null, invalid and thrown responses and retries the same public messages", async () => {
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockResolvedValueOnce(null).mockResolvedValueOnce("invalid JSON")
    .mockRejectedValueOnce(new Error("fixture completion rejected"))
    .mockResolvedValue('{"topics":[]}');
  const warn = vi.spyOn(await import("../logging.js"), "logWarn");
  try {
    const prompts = ["Read the orchard list.", "Check the packing list.", "Verify the count.", "Publish the report."];
    for (const [index, message] of prompts.entries()) {
      gateway.script("Report checked.");
      expect((await gateway.send("local", message, { clientSendId: "failure-" + index })).status).toBe(202);
      await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(index + 1));
      if (index < 3) {
        await vi.waitFor(() => expect(warn.mock.calls.filter(([message]) => message === "Durable memory keeper failed")).toHaveLength(index + 1));
      }
    }
    const attempts = complete.mock.calls.map(([{ prompt }]) =>
      JSON.parse(prompt).messages.filter(({ role }: { role: string }) => role === "user").map(({ text }: { text: string }) => text));
    expect(attempts).toEqual([
      ["Read the orchard list."],
      ["Read the orchard list.", "Check the packing list."],
      ["Read the orchard list.", "Check the packing list.", "Verify the count."],
      ["Read the orchard list.", "Check the packing list.", "Verify the count.", "Publish the report."],
    ]);
  } finally {
    await gateway.close();
    warn.mockRestore();
    complete.mockRestore();
  }
}, 20_000);

it("logs keeper failure kinds without exposing rejected reply values in console output", async () => {
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const credential = "invented-keeper-credential";
  const prefixed = "Here is the result:\n```json\n{}\n```\n```json\n{}\n```";
  const rejected = "```json\n" + JSON.stringify({ topics: [{ title: credential }], apiKey: credential, [credential]: 42 }) + "\n```";
  const malformed = JSON.stringify(credential).slice(1);
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockResolvedValueOnce(rejected)
    .mockResolvedValueOnce(malformed)
    .mockResolvedValueOnce(prefixed)
    .mockImplementationOnce(async ({ onOutcome }) => {
      onOutcome?.({ error: "Maintenance completion timed out after 20000ms", failureKind: "timeout", elapsedMs: 20_003 });
      return null;
    })
    .mockImplementationOnce(async ({ onOutcome }) => {
      onOutcome?.({ error: "Maintenance completion returned no text", failureKind: "empty", stopReason: "length", elapsedMs: 9 });
      return null;
    })
    .mockRejectedValueOnce(new Error(credential));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const failures = () => warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('"msg":"Durable memory keeper failed"'));
  try {
    for (let index = 0; index < 6; index++) {
      gateway.script("Report checked.");
      expect((await gateway.send("local", "Unlogged orchard transcript " + index, { clientSendId: "reason-" + index })).status).toBe(202);
      await vi.waitFor(() => expect(failures()).toHaveLength(index + 1));
    }
    const lines = failures();
    expect(lines[0]?.includes(credential)).toBe(false);
    expect(lines.slice(1).some((line) => line.includes(credential))).toBe(false);
    expect(lines.some((line) => line.includes("Unlogged orchard transcript"))).toBe(false);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ failureKind: "schema", replyChars: rejected.length, fenced: true, prosePrefixed: false,
        replyShape: `{topics:[{title:<str:${credential.length}>}],<key>:<str:${credential.length}>,<key>:<num>}`,
        issues: expect.arrayContaining([
          { code: "invalid_union", path: ["topics", 0] },
          { code: "invalid_type", path: ["topics", 0, "note"] },
        ]),
      }),
      expect.objectContaining({ failureKind: "parse", replyChars: malformed.length, fenced: false, prosePrefixed: true }),
      expect.objectContaining({ failureKind: "parse", replyChars: prefixed.length, fenced: true, prosePrefixed: true }),
      expect.objectContaining({ failureKind: "timeout", elapsedMs: 20_003 }),
      expect.objectContaining({ failureKind: "empty", stopReason: "length", elapsedMs: 9 }),
      expect.objectContaining({ failureKind: "provider_error" }),
    ]);
  } finally {
    await gateway.close();
    warn.mockRestore();
    complete.mockRestore();
  }
}, 20_000);

it("omits provider error text from both serialized keeper batch warnings", async () => {
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1 } });
  const { setMaintenanceCompletionDepsForTests, resetMaintenanceCompletionDepsForTests } = await import("../maintenance/completion.js");
  const credential = "invented-provider-credential";
  const model = fauxProvider({ models: [{ id: "fixture" }] }).getModel();
  const completeSimple = vi.fn(async () => fauxAssistantMessage([], {
    stopReason: "error", errorMessage: `Provider refused a request quoting ${credential}`,
  }));
  setMaintenanceCompletionDepsForTests({
    createRuntime: async () => ({ getModel: () => model }) as never,
    completeSimple,
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const linesFor = (msg: string) => warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(JSON.stringify(msg)));
  try {
    gateway.script("Report checked.");
    expect((await gateway.send("local", "Check the orchard report.", { clientSendId: "provider-error" })).status).toBe(202);
    await vi.waitFor(() => expect(linesFor("Durable memory keeper failed")).toHaveLength(1));
    expect(completeSimple).toHaveBeenCalledTimes(1);
    for (const msg of ["[maintenance] completion failed", "Durable memory keeper failed"]) {
      const lines = linesFor(msg);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.includes(credential), msg).toBe(false);
      expect(JSON.parse(lines[0]!)).toMatchObject({
        msg, agentId: "pilot", failureKind: "provider_error", elapsedMs: expect.any(Number),
        ...(msg === "[maintenance] completion failed" ? { model: "faux/fixture", phase: "complete" } : { phase: "completion", stopReason: "error" }),
      });
    }
  } finally {
    await gateway.close();
    warn.mockRestore();
    resetMaintenanceCompletionDepsForTests();
  }
}, 20_000);

it("skips a refused keeper batch and commits the next one", async () => {
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1 } });
  const { setMaintenanceCompletionDepsForTests, resetMaintenanceCompletionDepsForTests } = await import("../maintenance/completion.js");
  // Start of the recorded refused keeper input r1-a2-only-padding (invented eval padding).
  const padding = "File this invented clipping. Reply only 'Noted'.\nrust petal garden saddle amber kettle harbor kettle barley copper shell feather ribbon feather pine garden silver kettle petal lagoon";
  // Recorded Anthropic refusal as pi-ai returns it (m1-a2-only-padding-01).
  const explanation = "API integrators: you can reduce refusals for your users by configuring a fallback model";
  const model = fauxProvider({ models: [{ id: "fixture" }] }).getModel();
  const prompts: string[] = [];
  const completeSimple = vi.fn(async (_model: unknown, context: { messages: { content: unknown }[] }) => {
    const prompt = String(context.messages[0]?.content);
    prompts.push(prompt);
    if (prompt.includes("rust petal garden")) {
      return { ...fauxAssistantMessage([], { stopReason: "error", errorMessage: explanation }), rawStopReason: "refusal" };
    }
    const { messages }: { messages: { id: string }[] } = JSON.parse(prompt);
    return fauxAssistantMessage(JSON.stringify({ topics: [
      { kind: "open", title: "Lantern inspection", note: "Lantern inspection is pending.", refs: [messages[0]!.id] },
    ], drift: [] }));
  });
  setMaintenanceCompletionDepsForTests({
    createRuntime: async () => ({ getModel: () => model }) as never,
    completeSimple: completeSimple as never,
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const lines = () => warn.mock.calls.map(([line]) => String(line));
  const skipped = () => lines().filter((line) => line.includes('"msg":"Durable memory keeper skipped a refused batch"'));
  try {
    gateway.script("Noted.", "Inspection noted.", { tool: "topics_get", id: "after-refusal" }, "These are the topics.");
    expect((await gateway.send("local", padding, { clientSendId: "padding" })).status).toBe(202);
    await vi.waitFor(() => expect(skipped()).toHaveLength(1));
    expect(JSON.parse(skipped()[0]!)).toMatchObject({
      agentId: "pilot", failureKind: "refusal", skippedMessages: 2, stopReason: "error", elapsedMs: expect.any(Number),
    });
    expect((await gateway.send("local", "The lantern inspection is pending.", { clientSendId: "lantern" })).status).toBe(202);
    await vi.waitFor(() => expect(completeSimple).toHaveBeenCalledTimes(2));
    // The refused batch is not sent again.
    expect(JSON.parse(prompts[1]!).messages).toMatchObject([
      { role: "user", text: "The lantern inspection is pending." }, { role: "assistant", text: "Inspection noted." },
    ]);
    expect((await gateway.send("local", "What do you remember?", { clientSendId: "remember" })).status).toBe(202);
    expect(toolValue(gateway, "after-refusal")).toMatchObject({ topics: [{ kind: "open", title: "Lantern inspection" }] });
    expect(lines().filter((line) => line.includes('"msg":"Durable memory keeper failed"'))).toEqual([]);
    expect(lines().some((line) => line.includes("API integrators") || line.includes("rust petal"))).toBe(false);
    expect(JSON.parse(lines().find((line) => line.includes("[maintenance] completion failed"))!)).toMatchObject({ failureKind: "refusal" });
  } finally {
    await gateway.close();
    warn.mockRestore();
    resetMaintenanceCompletionDepsForTests();
  }
}, 20_000);

it("catches up in order when maintenance recovers with a limited input budget", async () => {
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 60_000, turns: 1 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  let offline = false;
  const processed: string[] = [];
  const previousNote = "Orchard season detail. ".repeat(24).trim();
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockImplementation(async ({ prompt, system, maxTokens }) => {
    if (offline || Buffer.byteLength(prompt) + Buffer.byteLength(system) + maxTokens > 8_000) return null;
    const { messages }: { messages: Array<{ id: string; role: string; text: string }> } = JSON.parse(prompt);
    processed.push(...messages.filter(({ role }) => role === "user").map(({ text }) => text.split("\n")[0]!));
    if (messages.some(({ text }) => text === "Start the orchard log.")) {
      return JSON.stringify({ topics: Array.from({ length: 24 }, (_, index) => ({
        kind: "open", title: "Existing topic " + index, note: previousNote,
      })) });
    }
    const update = messages.find(({ text }) => text.startsWith("The pears ship Friday."));
    return JSON.stringify({ topics: update ? [
      { kind: "decision", title: "Pear delivery", note: "The pears ship Friday.", refs: [update.id] },
    ] : [] });
  });
  try {
    const send = async (id: string, text: string) => {
      gateway.script("Orchard response. " + "Packing crate. ".repeat(260));
      expect((await gateway.send("local", text, { clientSendId: id })).status).toBe(202);
    };
    await send("seed", "Start the orchard log.");
    await vi.waitFor(() => expect(processed).toEqual(["Start the orchard log."]));

    offline = true;
    for (const [index, text] of [
      "Check the inventory.", "Label the crates.", "Send the invoice.", "The pears ship Friday.",
    ].entries()) {
      await send("outage-" + index, text + "\n" + "Orchard detail. ".repeat(260));
      await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(index + 2));
    }
    offline = false;
    await send("restore", "Publish the orchard log.");
    await vi.waitFor(() => expect(processed).toEqual([
      "Start the orchard log.", "Check the inventory.", "Label the crates.",
      "Send the invoice.", "The pears ship Friday.", "Publish the orchard log.",
    ]));

    const history: FeedWindow = await (await gateway.request("local", feed)).json();
    const ref = history.items.find(({ text }) => text.startsWith("The pears ship Friday."))?.id;
    expect(ref).toMatch(/^m_\d+$/);
    gateway.script({ tool: "topics_get", id: "after-outage" }, "The pears ship Friday.");
    expect((await gateway.send("local", "When do the pears ship?", { clientSendId: "remember-shipment" })).status).toBe(202);
    expect(toolValue(gateway, "after-outage")).toMatchObject({
      topics: expect.arrayContaining([
        expect.objectContaining({ kind: "decision", title: "Pear delivery", note: "The pears ship Friday.", refs: [ref] }),
        expect.objectContaining({ title: "Existing topic 0", note: previousNote }),
      ]),
    });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("keeps Alice's plan and topics out of Bob's tools and post-cut summary", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, keeper: { idleMs: 60_000, turns: 2 } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  complete.mockResolvedValueOnce(JSON.stringify({ topics: [{ kind: "open", title: "Alice orchard handoff", note: "Hold for Alice's private courier." }] }));
  try {
    const longReply = "Bob reviewed the report. " + "packing crate ".repeat(800);
    gateway.script(
      { tool: "plan_update", id: "alice-plan", args: { goals: ["Alice private packing plan"], nextSteps: ["Ask Alice"] } },
      "Alice's plan is set.",
      "Alice's handoff is ready.",
      { tool: "topics_get", id: "bob-topics" },
      { tool: "plan_get", id: "bob-plan" },
      { content: longReply, usage: { input: 5300 } },
      "Bob's report is ready.",
    );

    expect((await gateway.send("alice", "Set my plan.", { clientSendId: "alice-plan" })).status).toBe(202);
    expect((await gateway.send("alice", "Wait for my handoff.", { clientSendId: "alice-handoff" })).status).toBe(202);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect((await gateway.send("bob", "What are my topics and plan?", { clientSendId: "bob-memory" })).status).toBe(202);
    expect(toolValue(gateway, "bob-topics")).toEqual({ topics: [] });
    expect(toolValue(gateway, "bob-plan")).toEqual({ plan: { goals: [], nextSteps: [], updatedAt: null }, drift: [] });
    expect((await gateway.send("bob", "Now finish my report.", { clientSendId: "bob-cut" })).status).toBe(202);
    const after = JSON.stringify(gateway.requests.at(-1)?.messages);
    expect(after).toContain("Older requests");
    expect(after).not.toMatch(/Alice orchard handoff|Alice's private courier|Alice private packing plan/);
    const bobFeed: FeedWindow = await (await gateway.request("bob", feed)).json();
    expect(bobFeed.items.some(({ role }) => role === "seam")).toBe(true);

    await gateway.restart();
    gateway.script({ tool: "topics_get", id: "alice-topics" }, "Alice's topics were restored.");
    expect((await gateway.send("alice", "Read my handoff after restart.", { clientSendId: "alice-restore" })).status).toBe(202);
    expect(toolValue(gateway, "alice-topics")).toMatchObject({
      topics: [{ kind: "open", title: "Alice orchard handoff", note: "Hold for Alice's private courier." }],
    });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("waits for five turns at a busy audience and counts grouped public messages", async () => {
  const gateway = await startDurableTestGateway({
    keeper: { idleMs: 60_000 },
    fixture: { extension: defineExtension({
      name: "memory-fixture",
      tools: [defineTool({
        name: "count_crates", description: "Count crates", parameters: { type: "object" },
        async execute() { return { output: [{ type: "text", text: "Five crates." }] }; },
      })],
    }) },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  try {
    for (let turn = 1; turn <= 4; turn++) {
      gateway.script("Orchard checked.");
      expect((await gateway.send("local", "Check the orchard " + turn, { clientSendId: "turn-" + turn })).status).toBe(202);
    }
    expect(complete).not.toHaveBeenCalled();
    gateway.script(
      ["I'll check.", { tool: "count_crates", id: "count-one" }],
      ["One more check.", { tool: "count_crates", id: "count-two" }],
      "The count is confirmed.",
    );
    expect((await gateway.send("local", "Count the crates.", { clientSendId: "count" })).status).toBe(202);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(JSON.parse(complete.mock.calls[0]![0].prompt)).toMatchObject({
      messages: [
        { role: "user", text: "Check the orchard 1" }, { role: "assistant", text: "Orchard checked." },
        { role: "user", text: "Check the orchard 2" }, { role: "assistant", text: "Orchard checked." },
        { role: "user", text: "Check the orchard 3" }, { role: "assistant", text: "Orchard checked." },
        { role: "user", text: "Check the orchard 4" }, { role: "assistant", text: "Orchard checked." },
        { role: "user", text: "Count the crates." },
        { role: "assistant", text: "I'll check.\nOne more check.\nThe count is confirmed." },
      ],
      toolResults: [{ name: "count_crates", text: "Five crates." }, { name: "count_crates", text: "Five crates." }],
    });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("skips a user message followed by private rounds, then catches it on an idle tick", async () => {
  const gateway = await startDurableTestGateway({
    keeper: { idleMs: 30 },
    reviewer: {
      begin() {}, end() {},
      review: (text) => text === "Public orchard count." || text === "" ? { ok: true } : { ok: false, rewriteHint: "Report only the count." },
    },
    fixture: { extension: defineExtension({
      name: "private-memory-fixture",
      tools: [defineTool({
        name: "private_probe", description: "Read a private value", parameters: { type: "object" },
        async execute() { return { output: [{ type: "text", text: "Private tool output." }], details: { hidden: true } }; },
      })],
    }) },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockResolvedValue('{"topics":[]}');
  try {
    gateway.script(
      ["Private tool draft.", { tool: "private_probe", id: "probe-one" }],
      ["Another private tool draft.", { tool: "private_probe", id: "probe-two" }],
      "",
      "Private unapproved draft.",
      "Public orchard count.",
    );
    expect((await gateway.send("local", "Run the private checks.", { clientSendId: "private" })).status).toBe(202);
    const before: FeedWindow = await (await gateway.request("local", feed)).json();
    expect(before.items).toMatchObject([{ role: "user", text: "Run the private checks." }]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(complete).not.toHaveBeenCalled();
    expect((await gateway.send("local", "Publish the orchard count.", { clientSendId: "public" })).status).toBe(202);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    const { prompt } = complete.mock.calls[0]![0];
    expect(JSON.parse(prompt)).toMatchObject({
      messages: [
        { role: "user", text: "Run the private checks." },
        { role: "user", text: "Publish the orchard count." },
        { role: "assistant", text: "Public orchard count." },
      ],
      toolResults: [],
    });
    expect(prompt).not.toMatch(/private_probe|Private tool output|Private tool draft|Private unapproved draft/);
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("keeps subagent reports readable in the keeper transcript and memory refs", async () => {
  let channels!: ExtensionContext;
  const gateway = await startDurableTestGateway({ keeper: { turns: 1 }, startChannels: (ctx) => { channels = ctx; } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const text = "Subagent Survey (sar_cedar) finished with status done.\n\nCedar rack is ready.\nDONE\n\nSee mage subagents status sar_cedar or mage subagents logs sar_cedar.";
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockImplementation(async ({ prompt }) => {
    const { messages } = JSON.parse(prompt) as { messages: { id: string; role: string; text: string }[] };
    const report = messages.find((message) => message.role === "user" && message.text === text);
    return JSON.stringify({ topics: report ? [{ kind: "open", title: "Cedar rack", note: "Check the delivery.", refs: [report.id] }] : [] });
  });
  try {
    gateway.script("I'll check the delivery.");
    expect(await channels.submitSubagentReport!({
      agentId: "pilot", owner: "local", target: "main", label: "Survey", runId: "sar_cedar", status: "done",
      requestId: "subagent:cedar:1", output: "Cedar rack is ready.\nDONE", text,
    })).toMatchObject({ status: "admitted", duplicate: false });
    const { items: [report] } = await gateway.waitForIdle("local");
    expect(report).toMatchObject({ role: "event", kind: "subagent", text: "Cedar rack is ready." });
    await vi.waitFor(() => expect(complete).toHaveBeenCalled());
    expect(JSON.parse(complete.mock.calls[0]![0].prompt).messages).toContainEqual({ id: report!.id, role: "user", text });
    await vi.waitFor(async () => {
      const response = await gateway.request("local", memoryRoute);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ topics: [{
        title: "Cedar rack", refs: [{ id: report!.id, role: "user", sender: "Subagent Survey", text }],
      }] });
    });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

it("serves each account's own memory with public references, plan, and context gauge", async () => {
  const gateway = await startDurableTestGateway({
    multiUser: true, fauxLimits: { contextWindow: 100_000, maxTokens: 4_000 },
    keeper: { idleMs: 60_000, turns: 1 },
  });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete").mockImplementation(async ({ prompt }) => {
    const { messages } = JSON.parse(prompt);
    return JSON.stringify({ topics: messages.some(({ text }: { text: string }) => text === "Reserve the cedar rack.") ? [
      { kind: "open", title: "Cedar rack", note: "Wait for the delivery.", refs: [messages[0].id, "m_900001"] },
    ] : [] });
  });
  const route = "/api/agents/pilot/memory";
  const get = async (user: "alice" | "bob"): Promise<AgentMemory> => {
    const response = await gateway.request(user, route);
    expect(response.status).toBe(200);
    return response.json();
  };
  const post = (route: string, body: object) => gateway.request("alice", route, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    expect(await get("alice")).toEqual({
      topics: [], plan: { goals: [], nextSteps: [], updatedAt: null },
      gauge: { inputTokens: 0, ceilingTokens: 72_000 },
    });
    gateway.script(
      { tool: "plan_update", args: { goals: ["Store the cedar"], nextSteps: ["Clear the rack"] } }, "I will reserve it.",
      { tool: "plan_update", args: { goals: ["Store the maple"], nextSteps: [] } }, "The maple is ready.",
      "The rack has two shelves.",
    );
    expect((await gateway.send("alice", "Reserve the cedar rack.", { clientSendId: "cedar" })).status).toBe(202);
    expect((await gateway.send("bob", "Check the maple.", { clientSendId: "maple" })).status).toBe(202);
    const source: FeedWindow = await (await gateway.request("alice", feed)).json();
    const ref = source.items[0]!;
    await vi.waitFor(async () => expect(await get("alice")).toMatchObject({
      topics: [{
        kind: "open", title: "Cedar rack", note: "Wait for the delivery.",
        refs: [{ id: ref.id, role: "user", timestamp: ref.timestamp, text: "Reserve the cedar rack." }],
        updatedAt: ref.timestamp,
      }],
      plan: { goals: ["Store the cedar"], nextSteps: ["Clear the rack"], updatedAt: expect.any(Number) },
      gauge: { inputTokens: expect.any(Number), ceilingTokens: 72_000 },
    }));
    expect((await get("alice")).gauge.inputTokens).toBeGreaterThan(0);
    expect(await get("bob")).toMatchObject({ topics: [], plan: { goals: ["Store the maple"], nextSteps: [] } });

    const created = await post("/api/agents/pilot/threads", { title: "Rack dimensions" });
    expect(created.status).toBe(201);
    const thread = await created.json();
    expect((await gateway.send("alice", "Measure the rack.", {
      clientSendId: "dimensions", sessionId: "thread:" + thread.id,
    })).status).toBe(202);
    expect((await post("/api/agents/pilot/threads/" + thread.id + "/close", { generation: thread.generation })).status).toBe(200);
    expect((await get("alice")).topics).toContainEqual(expect.objectContaining({
      id: "th_" + thread.id, kind: "digest", threadId: thread.id, refs: [], updatedAt: null,
    }));
    expect((await get("bob")).topics).toEqual([]);
    const digest = (await get("alice")).topics.find(({ kind }) => kind === "digest")!;
    expect((await dropTopic(gateway, "alice", digest.id, "A stale title")).status).toBe(409);
    expect((await dropTopic(gateway, "alice", digest.id, digest.title)).status).toBe(400);
    expect((await get("alice")).topics).toContainEqual(digest);

    const setPublic = (isPublic: boolean) => gateway.request("alice", "/api/admin/forks/pilot/visibility", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ public: isPublic }),
    });
    expect((await setPublic(false)).status).toBe(200);
    const denied = await gateway.request("bob", route);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "Agent access denied" });
    const deniedDrop = await dropTopic(gateway, "bob", "t_1", "Cedar rack");
    expect(deniedDrop.status).toBe(403);
    expect(await deniedDrop.json()).toEqual({ error: "Agent access denied" });
    expect((await setPublic(true)).status).toBe(200);

    await gateway.setDurableMode("bob", false);
    expect((await gateway.request("bob", route)).status).toBe(404);
    const unavailable = await dropTopic(gateway, "bob", "t_1", "Cedar rack");
    expect(unavailable.status).toBe(404);
    expect(await unavailable.json()).toEqual({ error: "Agent not found" });
  } finally {
    await gateway.close();
    complete.mockRestore();
  }
}, 20_000);

const canary = "invented-canary-zebra";
const batchLines = (log: { mock: { calls: unknown[][] } }) =>
  log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('"msg":"Durable memory keeper batch"'));
const parsed = (log: { mock: { calls: unknown[][] } }) => batchLines(log).map((line) => JSON.parse(line));

async function setup() {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { turns: 1, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete");
  const log = vi.spyOn(console, "log");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let sends = 0;
  const turn = async (text: string) => {
    gateway.script("Noted.");
    expect((await gateway.send("local", text, { clientSendId: "batch-log-" + ++sends })).status).toBe(202);
  };
  return { gateway, onBatch, complete, log, warn, turn };
}

it("keeper batch line: logs net topic changes and the entry range per committed batch, and no private text", async () => {
  const { gateway, onBatch, complete, log, turn } = await setup();
  complete
    .mockResolvedValueOnce(JSON.stringify({ topics: [{ kind: "open", title: "Loop " + canary, note: "Note " + canary }] }))
    .mockResolvedValueOnce(JSON.stringify({ topics: [
      { id: "t_1", resolved: true, note: "Closed " + canary },
      { kind: "open", title: "Second", note: "More" },
    ] }));
  try {
    await turn("First message " + canary);
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(batchLines(log)).toHaveLength(1));
    await turn("Second message");
    await vi.waitFor(() => expect(batchLines(log)).toHaveLength(2));
    const [first, second] = parsed(log);
    expect(first).toMatchObject({ level: "info", outcome: "committed", added: ["t_1"], resolved: [], dropped: [], notesChanged: 0, main: { from: null } });
    expect(second).toMatchObject({ outcome: "committed", added: ["t_2"], resolved: ["t_1"], dropped: [], notesChanged: 1, model: expect.stringMatching(/^[^/]+\/.+/) });
    expect(second.main.from).toBe(first.main.through + 1);
    expect(second.main.through).toBeGreaterThan(first.main.through);
    // The logged endpoint is the persisted Main cursor, not just internally consistent.
    const session = createSession(await openNodeSqliteStorage(durableStorePath(gateway.home, "pilot")));
    try {
      const stored = await vi.waitFor(async () => {
        const doc = await session.snapshot(MemoryDoc, "user:local", BACKGROUND_CONTEXT);
        expect(doc?.through).toBe(second.main.through);
        return doc;
      });
      expect(stored?.through).toBe(second.main.through);
    } finally {
      await session.close(BACKGROUND_CONTEXT);
    }
    expect(typeof second.gatewayVersion).toBe("string");
    expect(second.transcriptBytes).toBeGreaterThan(0);
    expect(second.ts).toMatch(/^\d{4}-/);
    expect(second.clipWidth).toBeUndefined();
    expect(batchLines(log).some((line) => line.includes(canary) || line.includes("Second message"))).toBe(false);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("keeper batch line: logs the clip width and dropped topic count when memory is clipped", async () => {
  const { gateway, onBatch, complete, log, turn } = await setup();
  const topics = [
    ...Array.from({ length: 12 }, (_, index) => ({ kind: "open", title: "Loop " + index, note: "n".repeat(600) })),
    ...Array.from({ length: 12 }, (_, index) => ({ kind: "decision", title: "Decision " + index, note: "n".repeat(600) })),
    ...Array.from({ length: 6 }, (_, index) => ({ kind: "digest", title: "Digest " + index, note: "n".repeat(600) })),
  ];
  complete.mockResolvedValueOnce(JSON.stringify({ topics })).mockResolvedValue('{"topics":[]}');
  try {
    await turn("Seed memory.");
    await vi.waitFor(() => expect(onBatch).toHaveBeenCalledTimes(1));
    await turn("Another turn.");
    await vi.waitFor(() => expect(batchLines(log)).toHaveLength(2));
    const second = parsed(log)[1];
    expect(second).toMatchObject({ clipWidth: 8, topicsDropped: 7 });
  } finally {
    await gateway.close();
  }
}, 20_000);

it("keeper batch line: logs a failed batch with phase, failure kind and model on the same line shape", async () => {
  const { gateway, complete, log, warn, turn } = await setup();
  complete.mockResolvedValueOnce("not json at all");
  try {
    await turn("Will fail.");
    await vi.waitFor(() => expect(batchLines(log)).toHaveLength(1));
    expect(parsed(log)[0]).toMatchObject({
      outcome: "failed", phase: "result", failureKind: "parse", added: [], resolved: [], dropped: [], notesChanged: 0,
      model: expect.stringContaining("/"), main: { from: null }, memoryBytes: expect.any(Number),
    });
    expect(warn).toHaveBeenCalled();
  } finally {
    await gateway.close();
  }
}, 20_000);

it("keeper batch line: skips a refused batch and the next batch continues from its through", async () => {
  const { gateway, onBatch, complete, log, turn } = await setup();
  complete
    .mockImplementationOnce(async ({ onOutcome }) => {
      onOutcome?.({ error: "refused", failureKind: "refusal", stopReason: "error", elapsedMs: 1 });
      return null;
    })
    .mockResolvedValue('{"topics":[]}');
  try {
    await turn("Refused turn.");
    await vi.waitFor(() => expect(batchLines(log)).toHaveLength(1));
    await turn("Next turn.");
    await vi.waitFor(() => expect(batchLines(log)).toHaveLength(2));
    const [refused, next] = parsed(log);
    expect(refused).toMatchObject({ outcome: "skipped_refusal", added: [], dropped: [] });
    expect(next).toMatchObject({ outcome: "committed" });
    expect(next.main.from).toBe(refused.main.through + 1);
    expect(onBatch).toHaveBeenCalled();
  } finally {
    await gateway.close();
  }
}, 20_000);

it("keeper batch line: a refused batch and the next batch of one tick do not overlap in range", async () => {
  const onBatch = vi.fn();
  const gateway = await startDurableTestGateway({ keeper: { idleMs: 400, turns: 1000, onBatch } });
  const { MaintenanceCompletion } = await import("../maintenance/completion.js");
  const complete = vi.spyOn(MaintenanceCompletion, "complete")
    .mockImplementationOnce(async ({ onOutcome }) => {
      onOutcome?.({ error: "refused", failureKind: "refusal", stopReason: "error", elapsedMs: 1 });
      return null;
    })
    .mockResolvedValue('{"topics":[]}');
  const log = vi.spyOn(console, "log");
  const lines = () => log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("Durable memory keeper batch")).map((line) => JSON.parse(line));
  try {
    for (let index = 0; index < 40; index++) {
      gateway.script("Ok.");
      expect((await gateway.send("local", `Long orchard note ${index} ` + "word ".repeat(500), { clientSendId: "tick-" + index })).status).toBe(202);
    }
    await vi.waitFor(() => expect(lines().length).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
    const [refused, next] = lines();
    expect(refused).toMatchObject({ outcome: "skipped_refusal", main: { from: null } });
    expect(next.main.from).toBe(refused.main.through + 1);
    expect(complete).toHaveBeenCalledTimes(lines().length);
  } finally {
    await gateway.close();
  }
}, 30_000);
