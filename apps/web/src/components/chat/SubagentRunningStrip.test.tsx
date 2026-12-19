import { fireEvent, getByRole, getByText, queryByRole, waitFor, within } from "@testing-library/dom";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { SubagentRun } from "@mage/shared/types";
import { fetchChatSubagents } from "../../api/subagents";
import { createChatSubagents } from "./chat-subagents";
import { SubagentRunningStrip } from "./SubagentRunningStrip";

vi.mock("../../api/subagents", () => ({ fetchChatSubagents: vi.fn() }));

it.each([1, 3])("jumps to a selected run when %s async runs are active", async (count) => {
  const startedAt = new Date(Date.now() - 42_000).toISOString();
  const items = ["Survey", "Draft", "Audit"].slice(0, count).map((label, index): SubagentRun => ({
    id: `run-${index}`, toolCallId: `tool-${index}`, label, status: "running", mode: "async", startedAt,
    cwd: "/tmp", prompt: "Check the sample.",
    updates: index === 1 ? [{ at: startedAt, kind: "text", text: "Comparing drafts" }] : [],
  }));
  vi.mocked(fetchChatSubagents).mockResolvedValue({ items });
  const root = document.createElement("div");
  document.body.append(root);
  const jump = vi.fn();
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const dispose = render(() => {
    const chat = createChatSubagents("orchard", "main", () => {});
    return <SubagentRunningStrip chat={chat} onShow={jump} />;
  }, root);
  try {
    const show = await waitFor(() => getByRole(root, "button", { name: "Show" }));
    if (count === 1) {
      expect(getByText(root, "Survey")).toBeTruthy();
      expect(getByText(root, "running")).toBeTruthy();
      expect(getByText(root, "0:42")).toBeTruthy();
      fireEvent.click(show);
      expect(jump).toHaveBeenCalledWith("tool-0");
    } else {
      expect(getByText(root, "3 subagents")).toBeTruthy();
      fireEvent.click(show);
      const popover = getByRole(root, "dialog", { name: "Running subagents" });
      expect(within(popover).getAllByText("Working")).toHaveLength(2);
      fireEvent.keyDown(document, { key: "Escape" });
      expect(queryByRole(root, "dialog")).toBeNull();
      fireEvent.click(show);
      fireEvent.click(within(getByRole(root, "dialog")).getByRole("button", { name: /Draft Comparing drafts/ }));
      expect(queryByRole(root, "dialog")).toBeNull();
      expect(jump).toHaveBeenCalledWith("tool-1");
    }
  } finally {
    dispose();
    root.remove();
    canvas.mockRestore();
  }
});
