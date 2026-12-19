// @vitest-environment jsdom
import { MemoryRouter, Route, createMemoryHistory } from "@solidjs/router";
import { findByRole, fireEvent, getByRole, queryByRole } from "@testing-library/dom";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { Artifacts } from "./Artifacts";

it("keeps local artifacts reachable while a linked computer is down, then merges its results on Retry", async () => {
  const history = createMemoryHistory();
  history.set({ value: "/artifacts" });
  let eastReady = false;
  const app = (title: string, agentId: string) => ({
    kind: "app", id: "shared-id", title, agentId, toolCallId: "call", sessionId: "main",
    createdAt: Date.now(), server: "reports", tool: "display", resourceUri: "ui://reports/report",
  });
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/api/relay/gateways") return Response.json({ gateways: [{ name: "east" }] });
    if (path === "/api/artifacts?limit=200") return Response.json({ items: [app("Local report", "sage")], nextCursor: null });
    if (path === "/api/relay/gateways/east/api/artifacts?limit=200") return eastReady
      ? Response.json({ items: [app("East report", "sage@east")], nextCursor: null })
      : new Response(null, { status: 502 });
    if (path === "/api/agents") return Response.json([]);
    return new Response(null, { status: 404 });
  });
  const dispose = render(() => <MemoryRouter history={history}><Route path="/artifacts" component={Artifacts} /></MemoryRouter>, document.body);
  try {
    expect(getByRole(document.body, "status", { name: "Loading artifacts" })).toBeTruthy();
    await findByRole(document.body, "button", { name: "Preview Local report" });
    const preview = getByRole(document.body, "region", { name: "Artifact preview" });
    expect(getByRole(preview, "link", { name: "Show in sage's chat" })).toBeTruthy();
    expect(queryByRole(document.body, "link", { name: "Download Local report" })).toBeNull();
    expect(queryByRole(document.body, "button", { name: "Download Local report" })).toBeNull();
    const warning = await findByRole(document.body, "alert");
    expect(warning.textContent).toContain("Couldn't reach east");
    eastReady = true;
    fireEvent.click(getByRole(warning, "button", { name: "Retry" }));
    await findByRole(document.body, "button", { name: "Preview East report" });
    expect(queryByRole(document.body, "alert")).toBeNull();

    fireEvent.input(getByRole(document.body, "searchbox", { name: "Search all artifacts" }), { target: { value: "zzz" } });
    expect(document.body.textContent).toContain('No artifacts match "zzz"');
    fireEvent.click(getByRole(document.body, "button", { name: "Clear filters" }));
    expect(getByRole(document.body, "button", { name: "Preview Local report" })).toBeTruthy();
  } finally {
    dispose();
    network.mockRestore();
  }
});

it("keeps the previous inline room preview visible while checking a deleted file", async () => {
  const history = createMemoryHistory();
  history.set({ value: "/artifacts" });
  let finish: (value: Response) => void = () => {};
  const deleted = new Promise<Response>((resolve) => { finish = resolve; });
  const file = (id: string, title: string, createdAt: number) => ({
    kind: "room-file", id, title, createdAt, roomId: "studio", roomName: "Studio",
    fileId: id, filename: id + ".txt", size: 12, mimeType: "text/plain",
  });
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/api/relay/gateways") return Response.json({ gateways: [] });
    if (path === "/api/agents") return Response.json([]);
    if (path === "/api/artifacts?limit=200") return Response.json({
      items: [file("first", "First notes", 20), file("deleted", "Deleted notes", 10)], nextCursor: null,
    });
    if (path.endsWith("/files/first")) return new Response("Original notes stay visible");
    if (path.endsWith("/files/deleted")) return deleted;
    return new Response(null, { status: 404 });
  });
  const dispose = render(() => <MemoryRouter history={history}><Route path="/artifacts" component={Artifacts} /></MemoryRouter>, document.body);
  try {
    await findByRole(document.body, "button", { name: "Preview First notes" });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Original notes stay visible"));
    expect(queryByRole(document.body, "dialog")).toBeNull();
    fireEvent.click(getByRole(document.body, "button", { name: "Preview Deleted notes" }));
    expect(document.body.textContent).toContain("Original notes stay visible");
    finish(new Response(null, { status: 404 }));
    await vi.waitFor(() => expect(document.body.textContent).toContain("This file is no longer available"));
    const preview = getByRole(document.body, "region", { name: "Artifact preview" });
    expect(preview.textContent).not.toContain("Original notes stay visible");
    expect(getByRole(preview, "button", { name: "Download Deleted notes" }).getAttribute("aria-disabled")).toBe("true");
    expect(getByRole(preview, "link", { name: "Show in Studio" }).getAttribute("href")).toBe("/rooms/studio");

    fireEvent.click(getByRole(document.body, "button", { name: "Preview First notes" }));
    expect(getByRole(preview, "status").textContent).toContain("Deleted notes");
    await vi.waitFor(() => expect(preview.textContent).toContain("Original notes stay visible"));
  } finally {
    dispose();
    network.mockRestore();
  }
});

it("opens a linked artifact with its captured thread session and keeps its source action on failure", async () => {
  const history = createMemoryHistory();
  history.set({ value: "/artifacts?gateway=east" });
  const calls: [string, string | undefined][] = [];
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    calls.push([path, init?.method]);
    if (path === "/api/relay/gateways") return Response.json({ gateways: [{ name: "east" }] });
    if (path === "/api/agents") return Response.json([{ id: "sage@east", name: "East Sage" }]);
    if (path === "/api/relay/gateways/east/api/artifacts?limit=200") return Response.json({
      items: [{
        kind: "file", id: "record", recordId: "record", agentId: "sage@east", createdAt: 10,
        title: "Quarterly report", sessionId: "thread:launch", toolCallId: "from-thread", entryId: "entry#9",
        fileId: "report", filename: "report.html", size: 12, mimeType: "text/html",
      }],
      nextCursor: null,
    });
    if (path === "/api/media/download/report") return new Response("report");
    return new Response(null, { status: 404 });
  });
  const dispose = render(() => <MemoryRouter history={history}><Route path="/artifacts" component={Artifacts} /></MemoryRouter>, document.body);
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain("This file is no longer available"));
    expect(calls).toContainEqual(["/api/media/download/report", "GET"]);
    expect(calls).toContainEqual(["/api/agents/sage%40east/sessions/thread%3Alaunch/mcp-apps/from-thread/view", "POST"]);
    const preview = getByRole(document.body, "region", { name: "Artifact preview" });
    expect(getByRole(preview, "link", { name: "Show in East Sage's chat" }).getAttribute("href"))
      .toBe("/chat/sage%40east?thread=launch#m=entry%239");
    expect(getByRole(preview, "button", { name: "Download Quarterly report" }).getAttribute("aria-disabled")).toBe("true");
  } finally {
    dispose();
    network.mockRestore();
  }
});

it("uses the phone chips and returns from a preview to the same list", async () => {
  const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation(() =>
    Object.assign(new EventTarget(), { matches: true }) as MediaQueryList);
  const history = createMemoryHistory();
  history.set({ value: "/artifacts" });
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/api/relay/gateways") return Response.json({ gateways: [] });
    if (path === "/api/agents") return Response.json([]);
    if (path === "/api/artifacts?limit=200") return Response.json({
      items: [{
        kind: "room-file", id: "room-artifact", title: "Meeting notes", createdAt: 10, roomId: "studio",
        roomName: "Studio", fileId: "notes", filename: "notes.txt", size: 12, mimeType: "text/plain",
      }], nextCursor: null,
    });
    if (path.endsWith("/files/notes")) return new Response("Meeting notes body");
    return new Response(null, { status: 404 });
  });
  const dispose = render(() => <MemoryRouter history={history}><Route path="/artifacts" component={Artifacts} /></MemoryRouter>, document.body);
  try {
    await findByRole(document.body, "button", { name: "Preview Meeting notes" });
    fireEvent.click(getByRole(document.body, "button", { name: "Room files" }));
    await vi.waitFor(() => expect(history.get()).toBe("/artifacts?type=room-file"));
    const row = getByRole(document.body, "button", { name: "Preview Meeting notes" });
    expect(queryByRole(document.body, "region", { name: "Artifact preview" })).toBeNull();
    fireEvent.click(row);
    expect(queryByRole(document.body, "button", { name: "Preview Meeting notes" })).toBeNull();
    fireEvent.click(getByRole(document.body, "button", { name: "Back to the list" }));
    expect(getByRole(document.body, "button", { name: "Preview Meeting notes" })).toBe(row);
    await vi.waitFor(() => expect(document.activeElement).toBe(row));
  } finally {
    dispose();
    network.mockRestore();
    matchMedia.mockRestore();
  }
});
