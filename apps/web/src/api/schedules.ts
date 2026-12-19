import type { CreateScheduleRequest, ScheduleAlert, ScheduleJob as StoredScheduleJob, ScheduleRun, ScheduleRunTrace } from "@mage/shared/types";
import { API_BASE, apiFetch } from "./core";
import { gatewayApiPath, type GatewayName } from "./gateway";

export type ScheduleJob = StoredScheduleJob & { createdByDisplayName?: string; ownerDisplayName?: string; state?: { nextRunAtMs?: number; lastStatus?: "ok" | "error"; lastRunAtMs?: number; runningForMs?: number } };

export async function fetchScheduleAlerts(gateway?: GatewayName): Promise<ScheduleAlert[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await apiFetch(gatewayApiPath(gateway, `${API_BASE}/schedule-alerts`), { signal: controller.signal });
    if (!res.ok) throw Object.assign(new Error("Failed to load schedule alerts."), { status: res.status });
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchScheduleRunTrace(agentId: string, jobId: string, runId: string, gateway?: GatewayName): Promise<ScheduleRunTrace> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await apiFetch(
      gatewayApiPath(gateway, `${API_BASE}/schedules/${encodeURIComponent(agentId)}/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(runId)}/trace`),
      { signal: controller.signal }
    );
    if (!res.ok) throw new Error("Failed to load run trace.");
    return await res.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Loading run trace timed out. Try again.");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchScheduleRuns(agentId: string, jobId: string, gateway?: GatewayName): Promise<ScheduleRun[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await apiFetch(
      gatewayApiPath(gateway, `${API_BASE}/schedules/${encodeURIComponent(agentId)}/${encodeURIComponent(jobId)}/runs`),
      { signal: controller.signal }
    );
    if (!res.ok) throw new Error("Failed to load run history.");
    const data: { runs: ScheduleRun[] } = await res.json();
    return data.runs;
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Loading run history timed out. Try again.");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchSchedules(agentId: string, gateway?: GatewayName): Promise<ScheduleJob[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await apiFetch(gatewayApiPath(gateway, `${API_BASE}/schedules?agent=${encodeURIComponent(agentId)}`), { signal: controller.signal });
    if (!res.ok) throw new Error("Failed to fetch scheduled jobs");
    return await res.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Loading scheduled jobs timed out. Try again.");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export const OWNER_REQUIRES_USER_MESSAGE = "Owner credentials need a signed-in user. This gateway did not confirm one for you.";

export async function updateSchedule(
  agentId: string,
  jobId: string,
  patch: { credentialMode?: "owner" | "team"; enabled?: boolean },
  gateway?: GatewayName
): Promise<ScheduleJob> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await apiFetch(gatewayApiPath(gateway, `${API_BASE}/schedules/${encodeURIComponent(agentId)}/${encodeURIComponent(jobId)}`), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
      signal: controller.signal,
    });
    if (res.status === 403) {
      const body = await res.json().catch(() => ({}));
      if (body.error === "team_requires_admin") throw new Error("Only admins can pause or resume Team jobs.");
      // The gateway sends a fixed safe message for this refusal.
      if (body.error === "owner_requires_user") throw new Error(OWNER_REQUIRES_USER_MESSAGE);
    }
    if (!res.ok) throw new Error("Failed to update scheduled job");
    return await res.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Updating scheduled job timed out. Try again.");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function deleteSchedule(agentId: string, jobId: string, gateway?: GatewayName): Promise<void> {
  const res = await apiFetch(gatewayApiPath(gateway, `${API_BASE}/schedules/${encodeURIComponent(agentId)}/${encodeURIComponent(jobId)}`), {
    method: "DELETE",
  });
  if (res.status === 403 && (await res.json().catch(() => ({}))).error === "team_requires_admin") {
    throw new Error("Only admins can delete Team jobs.");
  }
  if (!res.ok) throw new Error("Failed to delete scheduled job");
}

export type NewSchedule = Pick<CreateScheduleRequest, "name" | "schedule" | "payload" | "credentialMode">;

export async function createSchedule(agentId: string, input: NewSchedule, gateway?: GatewayName): Promise<ScheduleJob> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const failed = "Failed to create scheduled job.";
  try {
    let res: Response;
    try {
      res = await apiFetch(gatewayApiPath(gateway, `${API_BASE}/schedules`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, agentId }),
        signal: controller.signal,
      });
    } catch {
      throw new Error(failed);
    }
    if (res.status === 403) throw new Error("You don't have access to this agent.");
    if (res.status === 404 && (await res.json().catch(() => null))?.error === "Owner credentials require an authenticated user") {
      throw new Error(OWNER_REQUIRES_USER_MESSAGE);
    }
    if (res.status === 400 || res.status === 404) throw new Error("Could not create the job. Check its schedule.");
    if (!res.ok) throw new Error(failed);
    return await res.json().catch(() => { throw new Error(failed); });
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Creating scheduled job timed out. Try again.");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export class ScheduleAlreadyRunningError extends Error {
  constructor() {
    super("Scheduled job is already running.");
    this.name = "ScheduleAlreadyRunningError";
  }
}

export async function runScheduleNow(agentId: string, jobId: string, gateway?: GatewayName): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const failed = "Failed to start the job.";
  try {
    let res: Response;
    try {
      res = await apiFetch(gatewayApiPath(gateway, `${API_BASE}/schedules/${encodeURIComponent(agentId)}/${encodeURIComponent(jobId)}/run`), {
        method: "POST",
        signal: controller.signal,
      });
    } catch {
      throw new Error(failed);
    }
    if (res.status === 409) throw new ScheduleAlreadyRunningError();
    if (res.status === 403) throw Object.assign(new Error("Could not start this job. It belongs to another user or no longer exists."), { status: 403 });
    if (res.status === 404) throw new Error("Scheduled job not found.");
    if (!res.ok) throw new Error(failed);
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Starting scheduled job timed out. Try again.");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
