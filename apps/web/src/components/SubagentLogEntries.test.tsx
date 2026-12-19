// @vitest-environment jsdom
import { getByText } from "@testing-library/dom";
import { render } from "solid-js/web";
import { expect, it } from "vitest";
import { SubagentLogEntries } from "./SubagentLogEntries";

it("shows readable tool calls, local times, and named log entries", () => {
  const root = document.createElement("div");
  const dispose = render(() => <SubagentLogEntries events={[
    { type: "tool_call", ts: new Date(2026, 11, 1, 9, 1, 4).toISOString(),
      text: '{"path":"cron/bank-sync.log"}', tool: { name: "read" } },
    { type: "tool_output", text: "Sync complete" },
    { type: "user", text: "Check the sync" },
    { type: "assistant", text: "**All clear.**" },
    { type: "error", text: "File missing" },
  ]} />, root);
  try {
    expect(getByText(root, "Tool call")).toBeTruthy();
    expect(getByText(root, "read cron/bank-sync.log")).toBeTruthy();
    expect(getByText(root, /^0?9:01:04$/)).toBeTruthy();
    expect(root.querySelectorAll("time")).toHaveLength(1);
    expect(getByText(root, "Tool output")).toBeTruthy();
    expect(getByText(root, "Task")).toBeTruthy();
    expect(getByText(root, "Message")).toBeTruthy();
    expect(getByText(root, "All clear.")).toBeTruthy();
    expect(getByText(root, "Error")).toBeTruthy();
  } finally {
    dispose();
  }
});
