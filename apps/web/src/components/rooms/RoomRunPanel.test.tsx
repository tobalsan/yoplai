// @vitest-environment jsdom
import { fireEvent, within } from "@testing-library/dom";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import type { RoomRunStatus } from "@mage/shared/types";
import { expect, it, vi } from "vitest";
import { RoomRunPanel } from "./RoomRunPanel";

it.each(["feed then 404", "404 alone"])("discards held thinking when a room run ends without a reply (%s)", async (end) => {
  const multiUser = end === "feed then 404";
  const run = { agentId: "pilot", messageId: "r_7", runId: "run-1", startedBy: { id: "local", name: "Morgan" } };
  const requestUrl = "/api/rooms/orchard/feed/messages/r_7";
  const runUrl = "/api/rooms/orchard/agents/pilot/run";
  const confirmed = "Checked the ledger.";
  const held = "Unreviewed conclusion.";
  let ended = false;
  const fetch = vi.fn(async (url: string) => {
    if (url === runUrl) return ended ? Response.json({ error: "No active run" }, { status: 404 }) : Response.json({
      runId: run.runId,
      items: [{ id: "m_1", text: "", reasoning: [confirmed], toolCalls: [] }],
      live: { text: "", reasoning: [held], toolCalls: [] },
    });
    if (url === requestUrl) return Response.json({
      id: run.messageId, role: "user", sender: "Morgan", timestamp: Date.now(), text: "@pilot check this",
      mentions: [{ agentId: run.agentId, state: ended ? "ended" : "working" }],
    });
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const root = document.body.appendChild(document.createElement("div"));
  const [roomRuns, setRoomRuns] = createSignal<RoomRunStatus[]>([run]);
  const onBack = vi.fn();
  let dispose: (() => void) | undefined;
  try {
    dispose = render(() => <RoomRunPanel room={{ id: "orchard" }}
      selection={{ agentId: run.agentId, messageId: run.messageId, runId: run.runId, name: "Pilot" }}
      status={{ roomRuns: roomRuns() }} owner={true} singleUser={!multiUser} onBack={multiUser ? onBack : undefined} onClose={() => {}} />, root);
    const panel = within(root);
    if (multiUser) {
      fireEvent.click(panel.getByRole("button", { name: "Back to room" }));
      expect(onBack).toHaveBeenCalledOnce();
    } else {
      expect(panel.queryByRole("button", { name: "Back to room" })).toBeNull();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(Boolean(panel.queryByText("Everyone in this room can see this run."))).toBe(multiUser);
    expect(panel.getByText(confirmed)).toBeTruthy();
    expect(panel.getByText(held)).toBeTruthy();

    ended = true;
    if (end === "feed then 404") {
      setRoomRuns([]);
      expect(panel.queryByText(held)).toBeNull();
      expect(panel.getByText(confirmed)).toBeTruthy();
    }
    await vi.advanceTimersByTimeAsync(3_000);
    expect(panel.getByText("Run ended.")).toBeTruthy();
    expect(panel.queryByText(held)).toBeNull();
    expect(panel.getByText(confirmed)).toBeTruthy();
    expect(fetch.mock.calls.filter(([url]) => url === requestUrl)).toHaveLength(2);
  } finally {
    dispose?.();
    root.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
