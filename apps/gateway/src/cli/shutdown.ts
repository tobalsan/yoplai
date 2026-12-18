type ShutdownStep = [
  name: string,
  run: (nameStep: (name: string) => void) => void | Promise<void>,
];

type ShutdownOptions = {
  deadlineMs?: number;
  exit: (code: number) => void;
  logError: (message: string, error?: unknown) => void;
};

export async function runShutdown(
  steps: ShutdownStep[],
  { deadlineMs = 10_000, exit, logError }: ShutdownOptions,
): Promise<void> {
  const startedAt = performance.now();
  let activeStep = "startup";
  let expired = false;
  const forceExit = () => {
    expired = true;
    clearTimeout(watchdog);
    logError(`[gateway] Shutdown did not finish within ${deadlineMs} ms; stalled at ${activeStep}`);
    exit(1);
  };
  // A stalled promise alone does not keep Node alive.
  const watchdog = setTimeout(forceExit, deadlineMs);

  // Synchronous work can overrun the deadline before the timer callback runs.
  const deadlineReached = () => {
    if (!expired && performance.now() - startedAt >= deadlineMs) forceExit();
    return expired;
  };
  const nameStep = (name: string) => {
    if (deadlineReached()) throw new Error("Shutdown deadline exceeded");
    activeStep = name;
  };

  for (const [name, run] of steps) {
    activeStep = name;
    try {
      await run(nameStep);
    } catch (error) {
      if (!expired) logError(`[gateway] Shutdown step failed: ${activeStep}`, error);
    }
    if (deadlineReached()) return;
  }

  clearTimeout(watchdog);
  exit(0);
}
