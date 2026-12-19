// @vitest-environment jsdom
import { fireEvent, getByRole, getByText } from "@testing-library/dom";
import { createSignal, onMount } from "solid-js";
import { render } from "solid-js/web";
import { expect, test, vi } from "vitest";
import { ArtifactsPanel } from "./ArtifactsPanel";
import { createArtifactList } from "./artifactList";

test("searches on the server and clearing restores the actionable rows", async () => {
  const file = {
    kind: "file", id: "one", recordId: "one", agentId: "pif", sessionId: "thread:x", toolCallId: "call",
    title: "Lighthouse report", filename: "report.csv", fileId: "file", mimeType: "text/csv", size: 3072,
    createdAt: Date.now(), threadTitle: "Harbor",
  };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const matches = !path.includes("q=");
    return Response.json({ items: matches ? [file] : [], total: matches ? 1 : 0, agentTotal: 9, nextCursor: null });
  }));
  const open = vi.fn();
  const dispose = render(() => {
    const [query, setQuery] = createSignal("");
    const list = createArtifactList(() => ({ agentId: "pif" }), query);
    onMount(() => void list.refresh());
    return <ArtifactsPanel agentName="Pif" list={list} query={query()} setQuery={setQuery} onOpen={open} onShowInChat={() => {}} />;
  }, document.body);
  try {
    const search = () => getByRole(document.body, "searchbox", { name: "Search Pif's artifacts" });
    await vi.waitFor(() => expect(search().getAttribute("placeholder")).toBe("Search 9 artifacts"));
    expect(getByText(document.body, "CSV · 3.0 KB · Harbor")).toBeTruthy();
    fireEvent.input(search(), { target: { value: "xyz" } });
    await vi.waitFor(() => expect(getByText(document.body, 'No artifacts match "xyz"')).toBeTruthy());
    fireEvent.click(getByRole(document.body, "button", { name: "Clear search" }));
    await vi.waitFor(() => fireEvent.click(getByRole(document.body, "button", { name: "Open Lighthouse report" })));
    expect(open).toHaveBeenCalledWith(file);
  } finally { dispose(); vi.unstubAllGlobals(); }
});

test("keeps the existing row focused and preserves its thumbnail fallback when older items arrive", async () => {
  const png = {
    kind: "file", id: "chart", recordId: "chart", agentId: "pif",
    sessionId: "durable-main", toolCallId: "chart-call", title: "Dock chart",
    filename: "dock.png", fileId: "dock", mimeType: "image/png", size: 1024, createdAt: Date.now(),
  };
  const svg = {
    ...png, id: "map", recordId: "map", toolCallId: "map-call", title: "Dock map",
    filename: "dock.svg", fileId: "map", mimeType: "image/svg+xml", createdAt: png.createdAt - 1000,
  };
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ items: [png], total: 2, agentTotal: 2, nextCursor: "next" }))
    .mockResolvedValueOnce(Response.json({ items: [svg], total: 2, agentTotal: 2, nextCursor: null }));
  vi.stubGlobal("fetch", fetch);
  const dispose = render(() => {
    const list = createArtifactList(() => ({ agentId: "pif" }), () => "");
    onMount(() => void list.refresh());
    return <ArtifactsPanel agentName="Pif" list={list} query="" setQuery={() => {}} onOpen={() => {}} onShowInChat={() => {}} />;
  }, document.body);
  try {
    expect(getByRole(document.body, "status", { name: "Loading artifacts" })).toBeTruthy();
    const first = await vi.waitFor(() => getByRole(document.body, "button", { name: "Open Dock chart" }));
    const thumbnail = first.closest("li")!.querySelector("img")!;
    expect(thumbnail.getAttribute("loading")).toBe("lazy");
    expect(thumbnail.getAttribute("src")).toBe("/api/media/download/dock");
    fireEvent.error(thumbnail);
    first.focus();
    fireEvent.click(getByRole(document.body, "button", { name: "Load more" }));
    const older = await vi.waitFor(() => getByRole(document.body, "button", { name: "Open Dock map" }));
    expect(document.activeElement).toBe(first);
    expect(first.closest("li")!.querySelector("img")).toBeNull();
    expect(older.closest("li")!.querySelector("img")).toBeNull();
  } finally { dispose(); vi.unstubAllGlobals(); }
});
