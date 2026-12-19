import { createRoot, createSignal } from "solid-js";
import { expect, test, vi } from "vitest";
import { qualifiedAgentId } from "../../api/gateway";
import { createArtifactList } from "./artifactList";

test("searches the linked gateway and keeps the unfiltered count on subsequent pages", async () => {
  const request = vi.spyOn(globalThis, "fetch")
    .mockImplementationOnce(async () => Response.json({ items: [], total: 9, agentTotal: 9, nextCursor: null }))
    .mockImplementationOnce(async () => Response.json({ items: [], total: 2, agentTotal: 9, nextCursor: "second" }))
    .mockImplementationOnce(async () => Response.json({ items: [], total: 2, agentTotal: 9, nextCursor: null }));
  const [query, setQuery] = createSignal("");
  const { list, dispose } = createRoot((dispose) => ({
    list: createArtifactList(() => ({ agentId: qualifiedAgentId("pif", "lab"), gateway: "lab" }), query), dispose,
  }));
  try {
    await list.refresh();
    setQuery("report");
    await vi.waitFor(() => expect(list.total()).toBe(2));
    await list.loadMore();
    expect(list.agentTotal()).toBe(9);
    expect(list.hasMore()).toBe(false);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "/api/relay/gateways/lab/api/artifacts?agentId=pif",
      "/api/relay/gateways/lab/api/artifacts?agentId=pif&q=report",
      "/api/relay/gateways/lab/api/artifacts?agentId=pif&q=report&cursor=second",
    ]);
  } finally { dispose(); request.mockRestore(); }
});

test("keeps a debounced query and its appended page when an earlier request resolves late", async () => {
  const item = (id: string) => ({
    id, recordId: id, kind: "file", agentId: "pif", sessionId: "durable-main", toolCallId: id,
    createdAt: 1, title: id, fileId: id, filename: id + ".csv", mimeType: "text/csv", size: 12,
  });
  let finishOld!: (response: Response) => void;
  const old = new Promise<Response>((resolve) => { finishOld = resolve; });
  const request = vi.spyOn(globalThis, "fetch")
    .mockReturnValueOnce(old)
    .mockResolvedValueOnce(Response.json({ items: [item("matched")], total: 2, agentTotal: 7, nextCursor: "second" }))
    .mockResolvedValueOnce(Response.json({ items: [item("older match")], total: 2, agentTotal: 7, nextCursor: null }));
  const [query, setQuery] = createSignal("");
  const { list, dispose } = createRoot((dispose) => ({
    list: createArtifactList(() => ({ agentId: "pif" }), query), dispose,
  }));
  try {
    const initial = list.refresh();
    setQuery("draft");
    setQuery("match");
    expect(request).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(list.items().map((entry) => entry.title)).toEqual(["matched"]));
    await list.loadMore();
    finishOld(Response.json({ items: [item("old query")], total: 7, agentTotal: 7, nextCursor: "wrong-cursor" }));
    await initial;
    expect(list.items().map((entry) => entry.title)).toEqual(["matched", "older match"]);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "/api/artifacts?agentId=pif", "/api/artifacts?agentId=pif&q=match", "/api/artifacts?agentId=pif&q=match&cursor=second",
    ]);
  } finally { dispose(); request.mockRestore(); }
});
