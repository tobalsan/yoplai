import { randomUUID } from "node:crypto";

const MAX_FAILURES = 256;
const MAX_MESSAGE_LENGTH = 2_000;
const failures = new Map<string, string>();

export function rememberRuntimeFailure(message: string): string {
  const detail = `The runtime request failed (reference ${randomUUID()}).`;
  failures.set(detail, message.slice(0, MAX_MESSAGE_LENGTH));
  if (failures.size > MAX_FAILURES) {
    const oldest = failures.keys().next().value;
    if (oldest !== undefined) failures.delete(oldest);
  }
  return detail;
}

export function runtimeFailureMessage(detail: unknown): string | undefined {
  // A generation can settle multiple submissions and each waiter needs the same message.
  return typeof detail === "string" ? failures.get(detail) : undefined;
}
