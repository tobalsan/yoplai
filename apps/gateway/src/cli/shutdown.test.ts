import { afterEach, expect, it, vi } from "vitest";
import { runShutdown } from "./shutdown.js";

afterEach(() => vi.useRealTimers());

it("exits once and reports the active step when shutdown stalls", async () => {
  vi.useFakeTimers();
  const exit = vi.fn();
  const logError = vi.fn();
  const later = vi.fn();
  let resume!: () => void;
  const stalled = new Promise<void>((resolve) => { resume = resolve; });

  const shutdown = runShutdown([
    ["stopCurrentExtensions", (nameStep) => {
      nameStep("extension.stop(example)");
      return stalled;
    }],
    ["closeDurableHosts", later],
  ], { deadlineMs: 20, exit, logError });

  await vi.advanceTimersByTimeAsync(19);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(logError.mock.calls).toEqual([
    ["[gateway] Shutdown did not finish within 20 ms; stalled at extension.stop(example)"],
  ]);
  expect(exit.mock.calls).toEqual([[1]]);
  resume();
  await shutdown;
  expect(later).not.toHaveBeenCalled();
  expect(exit.mock.calls).toEqual([[1]]);
});

it("logs a failed step, continues, and clears the watchdog on exit", async () => {
  vi.useFakeTimers();
  const exit = vi.fn();
  const logError = vi.fn();
  const later = vi.fn();
  const error = new Error("fixture shutdown failure");

  await runShutdown([
    ["stopDreamTimers", () => { throw error; }],
    ["closeDurableHosts", later],
  ], { deadlineMs: 20, exit, logError });

  expect(logError.mock.calls).toEqual([
    ["[gateway] Shutdown step failed: stopDreamTimers", error],
  ]);
  expect(later).toHaveBeenCalledOnce();
  expect(exit.mock.calls).toEqual([[0]]);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(20);
  expect(exit.mock.calls).toEqual([[0]]);
});

it("reports the previous extension if it blocks past the deadline", async () => {
  vi.useFakeTimers();
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const exit = vi.fn();
  const logError = vi.fn();
  const nextExtension = vi.fn();

  try {
    await runShutdown([
      ["stopCurrentExtensions", (nameStep) => {
        nameStep("extension.stop(first)");
        // Simulate elapsed time while the timer callback cannot run.
        elapsed = 25;
        nameStep("extension.stop(second)");
        nextExtension();
      }],
    ], { deadlineMs: 20, exit, logError });

    expect(logError.mock.calls).toEqual([
      ["[gateway] Shutdown did not finish within 20 ms; stalled at extension.stop(first)"],
    ]);
    expect(exit.mock.calls).toEqual([[1]]);
    expect(nextExtension).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});
