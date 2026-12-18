import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { Extension } from "@mage/shared";
import { getExtensionRuntime, stopCurrentExtensions } from "./registry.js";

it("reports each stop in reverse order and continues after the stalled extension throws", async () => {
  let rejectStop!: (error: Error) => void;
  const stalled = new Promise<void>((_resolve, reject) => { rejectStop = reject; });
  let enteredStop!: () => void;
  const started = new Promise<void>((resolve) => { enteredStop = resolve; });
  const firstStop = vi.fn(async () => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const fixture = (id: string, stop: Extension["stop"]): Extension => ({
    id, stop, displayName: id, description: id, dependencies: [], routePrefixes: [],
    configSchema: z.object({}), validateConfig: () => ({ valid: true, errors: [] }),
    registerRoutes() {}, async start() {}, capabilities: () => [],
  });
  const runtime = getExtensionRuntime();
  runtime.publish([
    fixture("first", firstStop),
    fixture("second", () => { enteredStop(); return stalled; }),
  ]);
  const progress = vi.fn();
  const shutdown = stopCurrentExtensions(progress);

  try {
    await started;
    expect(progress.mock.calls).toEqual([["second"]]);
    expect(firstStop).not.toHaveBeenCalled();
  } finally {
    rejectStop(new Error("fixture stop failure"));
    await shutdown;
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Could not stop extension second"));
    runtime.publish([]);
    error.mockRestore();
  }

  expect(progress.mock.calls).toEqual([["second"], ["first"]]);
  expect(firstStop).toHaveBeenCalledOnce();
});
