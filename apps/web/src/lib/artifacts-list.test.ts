// @vitest-environment jsdom
import { createRoot } from "solid-js";
import { expect, it, vi } from "vitest";
import { createArtifactsList } from "./artifacts-list";

it("merges paginated local and linked rows, keeping equal IDs and already-qualified agents distinct", async () => {
  const file = (id: string, agentId: string, createdAt: number) => ({
    kind: "file", id, recordId: id, agentId, createdAt, title: "Budget", sessionId: "main",
    toolCallId: "call", fileId: "same-file", filename: "budget.txt", size: 12, mimeType: "text/plain",
  });
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    switch (path) {
      case "/api/relay/gateways": return Response.json({ gateways: [{ name: "east" }] });
      case "/api/artifacts?limit=200": return Response.json({ items: [file("same", "sage", 20)], nextCursor: "page 2" });
      case "/api/artifacts?limit=200&cursor=page+2": return Response.json({ items: [file("old", "sage", 10)], nextCursor: null });
      case "/api/relay/gateways/east/api/artifacts?limit=200":
        return Response.json({ items: [file("same", "sage@east", 30)], nextCursor: null });
      default: return Response.json([]);
    }
  });
  vi.stubGlobal("fetch", fetcher);
  const { dispose, list } = createRoot((dispose) => {
    const list = createArtifactsList();
    list.load(undefined);
    return { dispose, list };
  });
  try {
    await vi.waitFor(() => expect(list.read(undefined).complete).toBe(true));
    const result = list.read(undefined);
    expect(result.items.map(({ item }) => item.createdAt)).toEqual([30, 20, 10]);
    expect(new Set(result.items.map(({ key }) => key)).size).toBe(3);
    const filtered = list.filter(result.items, { source: { kind: "agent", id: "sage@east" } }, "BUDGET");
    expect(filtered.items.map(({ item }) => item.id)).toEqual(["same"]);
    expect(filtered.agents.map(({ id, count }) => [id, count]).sort()).toEqual([["sage", 2], ["sage@east", 1]]);
    expect(filtered.counts.file).toBe(1);
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});

it("drops a prior visit's late response when the same gateway is reopened", async () => {
  let answerOld: (result: Response) => void = () => {};
  const old = new Promise<Response>((resolve) => { answerOld = resolve; });
  let eastRequests = 0;
  let oldJsonRead = false;
  const item = (title: string) => ({
    kind: "app", id: "record", agentId: "sage@east", sessionId: "main", title,
    toolCallId: "app", createdAt: 10, server: "reports", tool: "view", resourceUri: "ui://reports/view",
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    switch (String(input)) {
      case "/api/relay/gateways": return Response.json({ gateways: [{ name: "east" }] });
      case "/api/relay/gateways/east/api/artifacts?limit=200":
        return ++eastRequests === 1 ? old : Response.json({ items: [item("Current report")], nextCursor: null });
      default: return Response.json([]);
    }
  }));
  const list = createArtifactsList();
  const open = () => createRoot((dispose) => { list.load("east"); return dispose; });
  const closeFirst = open();
  let closeSecond: (() => void) | undefined;
  try {
    await vi.waitFor(() => expect(eastRequests).toBe(1));
    closeFirst();
    closeSecond = open();
    await vi.waitFor(() => expect(list.read("east").items.map(({ item }) => item.title)).toEqual(["Current report"]));

    const response = Response.json({ items: [item("Stale report")], nextCursor: null });
    const parse = response.json.bind(response);
    response.json = async () => { const result = await parse(); oldJsonRead = true; return result; };
    answerOld(response);
    await vi.waitFor(() => expect(oldJsonRead).toBe(true));
    expect(list.read("east").items.map(({ item }) => item.title)).toEqual(["Current report"]);
  } finally {
    closeFirst();
    closeSecond?.();
    vi.unstubAllGlobals();
  }
});
