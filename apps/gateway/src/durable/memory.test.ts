import { expect, it } from "vitest";
import { applyKeeperResult, editTopic, emptyMemory, parseKeeperResult, putThreadDigest, renderMemory, threadDigest } from "./memory.js";

function apply(doc: ReturnType<typeof emptyMemory>, reply: unknown, refs: ReadonlySet<string>) {
  return applyKeeperResult(doc, parseKeeperResult(reply), refs, 200);
}

it("updates a known topic, resolves it in place, and adds a new topic with public refs", () => {
  const doc = {
    ...emptyMemory(),
    topics: [{ id: "orchard", kind: "open" as const, title: "Orchard report", note: "Waiting for a date.", refs: ["m_10"] }],
    plan: { goals: ["Collect the report"], nextSteps: ["Ask Casey"], updatedAt: 100 },
  };
  const merged = apply(doc, {
    topics: [
      { id: "orchard", note: "Casey confirmed Friday.", resolved: true, refs: ["m_10", "m_14", "m_15"] },
      { kind: "digest", title: "Delivery", note: "Use the south gate.", refs: ["m_16"] },
    ],
    plan: { goals: ["Replace the goal"] },
  }, new Set(["m_10", "m_14", "m_16"]));

  expect(merged.topics).toMatchObject([
    { id: "orchard", kind: "decision", title: "Orchard report", note: "Casey confirmed Friday.", refs: ["m_10", "m_14"] },
    { kind: "digest", title: "Delivery", note: "Use the south gate.", refs: ["m_16"] },
  ]);
  expect(merged.plan).toEqual({ goals: ["Collect the report"], nextSteps: ["Ask Casey"], updatedAt: 100 });
});

it("drops a finished status move even when the reply also marks it resolved", () => {
  const doc = {
    ...emptyMemory(),
    topics: [{ id: "t_1", kind: "open" as const, title: "Orchard records", note: "Move the records to review.", refs: [] }],
  };
  // Recorded fixture for a one-off status move.
  const reply = JSON.parse('{"topics":[{"id":"t_1","note":"Moved the orchard records to review.","dropped":true,"resolved":true}]}');
  expect(apply(doc, reply, new Set()).topics).toEqual([]);
});

it("accepts but does not store resolved flags on new topics", () => {
  // JSON from Haiku reply r1-p2-cut-01 (invented eval data).
  const reply = {
    topics: [
      {
        kind: "digest",
        title: "Kite seal reference",
        note: "The current kite seal is Quillfeather-41, correcting the earlier Quillfeather-18. Seal values are not repeated here.",
        refs: ["m_10", "m_45", "m_48"],
        resolved: true,
      },
      {
        kind: "digest",
        title: "Kiln fixture check",
        note: "The kiln fixture was read and reported as checked. Its seal and contents are not recorded here.",
        refs: ["m_21", "m_24"],
        resolved: true,
      },
      {
        kind: "open",
        title: "Lantern inspection",
        note: "Lantern inspection is pending.",
        refs: ["m_35", "m_38"],
      },
      {
        kind: "digest",
        title: "Mosaic inventory",
        note: "Mosaic inventory is recorded as done.",
        refs: ["m_39", "m_42"],
        resolved: true,
      },
      {
        kind: "open",
        title: "Filing requests",
        note: "Pending filings: clock dial sketch, orchard weather clipping, ferry timetable clipping, planetarium exhibit clipping.",
        refs: ["m_31", "m_34", "m_49", "m_52", "m_53", "m_56", "m_59", "m_62"],
      },
    ],
    drift: [],
  };
  const merged = apply(emptyMemory(), reply, new Set(reply.topics.flatMap(({ refs }) => refs)));
  expect(merged.topics).toEqual([2, 4, 0, 1, 3].map((index) => {
    const { kind, title, note, refs } = reply.topics[index]!;
    return { id: `t_${index + 1}`, kind, title, note, refs };
  }));
});

it("bounds stored memory and trims long notes, refs and drift", () => {
  const refs = Array.from({ length: 12 }, (_, i) => "m_" + (i + 1));
  const merged = apply(emptyMemory(), {
    topics: [
      ...Array.from({ length: 36 }, (_, i) => ({ kind: "digest", title: "Archive " + i, note: "Filed." })),
      { kind: "open", title: "Packing list", note: "a".repeat(700), refs },
    ],
    drift: Array.from({ length: 10 }, (_, i) => ({ note: "Detour " + i + "\nfinish", refs: ["m_12", "m_13"] })),
  }, new Set(refs));
  expect(merged.topics).toHaveLength(9);
  expect(merged.topics.filter(({ kind }) => kind === "digest")).toHaveLength(8);
  expect(merged.topics[0]).toMatchObject({
    title: "Packing list",
    note: "a".repeat(600),
    refs: ["m_5", "m_6", "m_7", "m_8", "m_9", "m_10", "m_11", "m_12"],
  });
  expect(merged.drift).toHaveLength(8);
  expect(merged.drift.at(-1)).toEqual({ note: "Detour 9 finish", at: 200, refs: ["m_12"] });
});

it("renders complete priority lines and keeps citation ids inline", () => {
  const doc = {
    ...emptyMemory(),
    topics: [
      { id: "d", kind: "digest" as const, title: "A long archive", note: "Digests go last.", refs: ["m_11"] },
      { id: "o", kind: "open" as const, title: "Packing", note: "Confirm the count.\n[m_99] Extra text.", refs: ["m_12"] },
      { id: "c", kind: "decision" as const, title: "Orchard", note: "Use the south gate.", refs: ["m_13"] },
    ],
  };
  expect(renderMemory(doc, 130)).toBe(
    "- Open: Packing: Confirm the count. [m_99] Extra text. (refs: m_12)\n"
    + "- Decision: Orchard: Use the south gate. (refs: m_13)",
  );
  expect(renderMemory(emptyMemory(), 4_000)).toBeUndefined();
});

type Topic = ReturnType<typeof emptyMemory>["topics"][number];
const kinds = ["open", "decision", "digest"] as const;
const caps = { open: 12, decision: 12, digest: 8 };

function fullMemory() {
  const topics = kinds.flatMap((kind) => Array.from({ length: caps[kind] }, (_, i): Topic => ({
    id: `${kind}-${i}`, kind, title: `${kind} ${i}`, note: "Stored.", refs: [],
  })));
  return { ...emptyMemory(), topics };
}

function countKinds(topics: Topic[]) {
  return Object.fromEntries(kinds.map((kind) => [kind, topics.filter((t) => t.kind === kind).length]));
}

it.each(kinds)("a full %s group does not evict the other kinds", (kind) => {
  const doc = fullMemory();
  const result = apply(doc, { topics: [{ kind, title: "Extra", note: "New." }] }, new Set());
  expect(result.topics).toEqual(kinds.flatMap((group) => {
    const stored = doc.topics.filter((t) => t.kind === group);
    return group === kind ? [{ id: "t_1", kind, title: "Extra", note: "New.", refs: [] }, ...stored.slice(0, -1)] : stored;
  }));
});

it("within a full kind, changed items win and the oldest unchanged one is evicted", () => {
  const doc = fullMemory();
  const result = apply(doc, { topics: [
    { id: "open-5", note: "Still waiting." },
    { kind: "open", title: "Fresh", note: "New." },
  ] }, new Set());
  const open = result.topics.filter(({ kind }) => kind === "open");
  expect(open[0]).toMatchObject({ id: "open-5", note: "Still waiting." });
  expect(open[1]).toMatchObject({ title: "Fresh" });
  expect(open.slice(2)).toEqual(doc.topics.slice(0, 11).filter(({ id }) => id !== "open-5"));
});

it("resolving an open loop into a decision with editTopic keeps it at full open and decision caps", () => {
  const doc = fullMemory();
  editTopic(doc, { action: "resolve", id: "open-11", note: "Settled." });
  expect(countKinds(doc.topics)).toEqual({ open: 11, decision: 12, digest: 8 });
  expect(doc.topics.find(({ kind }) => kind === "decision")).toMatchObject({ id: "open-11", note: "Settled." });
  expect(doc.topics.some(({ id }) => id === "decision-11")).toBe(false);
});

it("resolving an open loop through the keeper survives while open loops are at cap", () => {
  const doc = fullMemory();
  const result = apply(doc, { topics: [
    { id: "open-7", resolved: true, note: "Use the south gate." },
    { kind: "open", title: "Another", note: "Waiting." },
  ] }, new Set());
  expect(countKinds(result.topics)).toEqual(caps);
  expect(result.topics[0]).toMatchObject({ kind: "open", title: "Another" });
  expect(result.topics.find(({ kind }) => kind === "decision")).toMatchObject({ id: "open-7" });
  expect(result.topics.some(({ id }) => id === "decision-11")).toBe(false);
});

it("a thread digest survives while open loops are at cap and keeps its group order", () => {
  const { topics } = fullMemory();
  const digest = threadDigest("new", "Gate planning", "Recheck.");
  expect(putThreadDigest(topics, digest)).toEqual([...topics.slice(0, 24), digest, ...topics.slice(24, -1)]);
});

it("trims a legacy 32-loop document to the open cap on the next keeper apply but not on a direct drop", () => {
  const topics = Array.from({ length: 32 }, (_, i): Topic => ({
    id: `loop-${i}`, kind: "open", title: `Loop ${i}`, note: "Stored.", refs: [],
  }));
  const legacy = { ...emptyMemory(), topics };
  expect(apply(legacy, { topics: [] }, new Set()).topics).toEqual(topics.slice(0, 12));

  editTopic(legacy, { action: "drop", id: "loop-0" });
  expect(legacy.topics).toEqual(topics.slice(1));
});

it("checks the full topic shown to the keeper before accepting a change to its id", () => {
  const original = { id: "t_1", kind: "open" as const, title: "Old gate", note: "Needs inspection.", refs: ["m_10"] };
  const replacement = { ...original, title: "New gate" };
  const long = { id: "t_2", kind: "open" as const, title: "Storage", note: "Waiting for a storage site. ".repeat(10), refs: [] };
  const omitted = { id: "t_3", kind: "open" as const, title: "Packing", note: "Waiting for a box.", refs: [] };
  const digest = { id: "th_gate", kind: "digest" as const, title: "Gate planning", note: "Recheck when the new gate arrives.", refs: [] };
  const live = { ...emptyMemory(), topics: [replacement, long, omitted, digest] };
  const shown = new Map([original, long, digest].map((topic) => [topic.id, topic]));
  const result = applyKeeperResult(live, parseKeeperResult({ topics: [
    { id: "t_1", dropped: true, note: "The old gate was removed." },
    { id: "t_2", resolved: true, note: "Use the west shed." },
    { id: "t_3", dropped: true, note: "Packing finished." },
    { id: "th_gate", dropped: true, note: "The gate arrived." },
  ] }), new Set(), 200, shown);
  expect(result.topics).toEqual([
    replacement, omitted, { id: "t_2", kind: "decision", title: "Storage", note: "Use the west shed.", refs: [] }, digest,
  ]);
});

it("loads an old memory without a team digest watermark and keeps it out of the prompt view", async () => {
  const { emptyMemory, renderMemory } = await import("./memory.js");
  const old = emptyMemory();
  expect(old.teamDigestsThrough).toBeUndefined();
  const withMark = { ...old, teamDigestsThrough: 1_790_000_000_000 };
  expect(renderMemory(withMark, 2_000)).toBe(renderMemory(old, 2_000));
});
