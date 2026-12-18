import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeadlineBashTool } from "../bash-deadline.js";
import { createToolContext } from "./tool-context.js";

const context = createToolContext();
const execute = vi.hoisted(() => vi.fn());
vi.mock("@earendil-works/pi-coding-agent", () => ({
  createBashToolDefinition: () => ({ name: "bash", execute }),
}));

afterEach(() => {
  vi.useRealTimers();
  execute.mockReset();
});

describe("native bash turn deadline", () => {
  it("clamps to remaining time and reports the native timeout with the reduction", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const tool = createDeadlineBashTool("/workspace", 900_000);
    vi.setSystemTime(300_000);
    execute.mockRejectedValue(new Error("Command timed out after 599 seconds"));
    await expect(
      tool.execute(
        "id",
        { command: "sleep 900", timeout: 900 },
        undefined,
        undefined,
        context
      )
    ).rejects.toThrow("timeout reduced to 599s: turn time limit");
    expect(execute.mock.calls[0][1].timeout).toBe(599);
    expect(execute.mock.calls[0][4]).toBe(context);
  });

  it("preserves a 900s budget with ample runtime", async () => {
    const tool = createDeadlineBashTool("/workspace", Date.now() + 1800_000);
    execute.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    await tool.execute(
      "id",
      { command: "sleep 900", timeout: 900 },
      undefined,
      undefined,
      context
    );
    expect(execute.mock.calls[0][1].timeout).toBe(900);
  });

  it.each([
    ["omitted", { command: "true" }],
    ["zero", { command: "true", timeout: 0 }],
    ["negative", { command: "true", timeout: -5 }],
    ["non-finite", { command: "true", timeout: NaN }],
  ] as const)("uses 300s with ample runtime when the timeout is %s", async (_label, params) => {
    const tool = createDeadlineBashTool("/workspace", Date.now() + 1800_000);
    const content = [{ type: "text", text: "ok" }];
    execute.mockResolvedValue({ content });

    const result = await tool.execute("id", params, undefined, undefined, context);

    expect(execute.mock.calls[0][1].timeout).toBe(300);
    expect(result.content).toEqual(content);
  });

  it("includes the reduction on successful output and does not renew the deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const tool = createDeadlineBashTool("/workspace", 10_000);
    execute.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    const result = await tool.execute(
      "id",
      { command: "true" },
      undefined,
      undefined,
      context
    );
    expect(result.content).toContainEqual({
      type: "text",
      text: "timeout reduced to 9s: turn time limit",
    });
    expect(execute.mock.calls[0][1].timeout).toBe(9);
    vi.setSystemTime(10_000);
    await expect(
      tool.execute(
        "other",
        { command: "true", timeout: 900 },
        undefined,
        undefined,
        context
      )
    ).rejects.toThrow("timeout reduced to 0s: turn time limit");
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
