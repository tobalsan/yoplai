import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSchedule, runScheduleNow, ScheduleAlreadyRunningError, fetchSchedules, fetchScheduleRuns, fetchScheduleRunTrace } from "./schedules";

describe("fetchScheduleRuns", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("uses the agent/job route, authenticates, and unwraps runs", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ runs: [{ id: "run-1" }] })));
    expect(await fetchScheduleRuns("agent/a", "job/b")).toEqual([{ id: "run-1" }]);
    expect(fetchMock).toHaveBeenCalledWith("/api/schedules/agent%2Fa/job%2Fb/runs", {
      credentials: "include", signal: expect.any(AbortSignal),
    });
  });

  it("loads the authenticated schedules list with encoded agent ID", async () => {
    const jobs = [{ id: "job", state: { runningForMs: 0 } }];
    fetchMock.mockResolvedValue(new Response(JSON.stringify(jobs)));
    expect(await fetchSchedules("agent/a")).toEqual(jobs);
    expect(fetchMock).toHaveBeenCalledWith("/api/schedules?agent=agent%2Fa", {
      credentials: "include", signal: expect.any(AbortSignal),
    });
  });

  it("times out a hung schedules poll and permits the next request", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    const pending = expect(fetchSchedules("scribe")).rejects.toThrow("Loading scheduled jobs timed out. Try again.");
    await vi.advanceTimersByTimeAsync(15_000);
    await pending;
    expect(fetchMock.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    fetchMock.mockResolvedValue(new Response("[]"));
    expect(await fetchSchedules("scribe")).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports failed or inaccessible history", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "not_found" }), { status: 404 }));
    await expect(fetchScheduleRuns("scribe", "missing")).rejects.toThrow("Failed to load run history.");
  });

  it("aborts hung requests after 15 seconds and allows the next request", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    const pending = expect(fetchScheduleRuns("scribe", "once-job")).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(15_000);
    await pending;
    const signal = fetchMock.mock.calls[0]![1]!.signal!;
    expect(signal.aborted).toBe(true);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ runs: [] })));
    expect(await fetchScheduleRuns("scribe", "once-job")).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("loads an authenticated trace using encoded identifiers", async () => {
    const trace = { run: { id: "run/c" }, messages: [] };
    fetchMock.mockResolvedValue(new Response(JSON.stringify(trace)));
    expect(await fetchScheduleRunTrace("agent/a", "job/b", "run/c")).toEqual(trace);
    expect(fetchMock).toHaveBeenCalledWith("/api/schedules/agent%2Fa/job%2Fb/runs/run%2Fc/trace", {
      credentials: "include", signal: expect.any(AbortSignal),
    });
  });

  it("reports inaccessible traces", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 404 }));
    await expect(fetchScheduleRunTrace("scribe", "job", "missing")).rejects.toThrow("Failed to load run trace.");
  });

  it("times out a hung trace and permits retry", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    const pending = expect(fetchScheduleRunTrace("scribe", "job", "run")).rejects.toThrow("Loading run trace timed out. Try again.");
    await vi.advanceTimersByTimeAsync(15_000);
    await pending;
    expect(fetchMock.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ run: { id: "run" }, messages: [] })));
    await expect(fetchScheduleRunTrace("scribe", "job", "run")).resolves.toHaveProperty("messages", []);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("createSchedule", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("creates a job on the linked agent's gateway and returns it", async () => {
    const job = { id: "job-1", name: "Morning brief" };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(job, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(createSchedule("scribe", {
      name: "Morning brief", schedule: { cron: "0 9 * * *", tz: "Europe/Paris" }, payload: { message: "Summarize updates" },
    }, "test bridge")).resolves.toEqual(job);
    expect(fetchMock).toHaveBeenCalledWith("/api/relay/gateways/test%20bridge/api/schedules", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      agentId: "scribe", name: "Morning brief", schedule: { cron: "0 9 * * *", tz: "Europe/Paris" }, payload: { message: "Summarize updates" },
    });
  });
});

it("starts a run on the linked gateway, with encoded path IDs and no body", async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ status: "accepted" }, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    await runScheduleNow("agent/a", "job/b", "test bridge");
    expect(fetchMock).toHaveBeenCalledWith("/api/relay/gateways/test%20bridge/api/schedules/agent%2Fa/job%2Fb/run", {
      method: "POST", credentials: "include", signal: expect.any(AbortSignal),
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("schedule mutations", () => {
  const input = {
    name: "Brief", schedule: { cron: "0 9 * * *", tz: "Europe/Paris" }, payload: { message: "Summarize updates" },
  };
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    [403, "unknown agent", "You don't have access to this agent."],
    [404, "Owner credentials require an authenticated user", "Owner credentials need a signed-in user. This gateway did not confirm one for you."],
    [400, "internal parser details", "Could not create the job. Check its schedule."],
    [404, "internal parser details", "Could not create the job. Check its schedule."],
    [500, "internal gateway details", "Failed to create scheduled job."],
  ])("maps create status %s to a fixed error", async (status, error, expected) => {
    fetchMock.mockResolvedValue(Response.json({ error }, { status }));
    await expect(createSchedule("scribe", input)).rejects.toThrow(expected);
  });

  it.each([
    [403, "Could not start this job. It belongs to another user or no longer exists."],
    [404, "Scheduled job not found."],
    [500, "Failed to start the job."],
  ])("maps run status %s to a fixed error", async (status, expected) => {
    fetchMock.mockResolvedValue(Response.json({ error: "internal gateway details" }, { status }));
    await expect(runScheduleNow("scribe", "brief")).rejects.toThrow(expected);
  });

  it("reports an already running job with a typed error", async () => {
    fetchMock.mockResolvedValue(Response.json({}, { status: 409 }));
    await expect(runScheduleNow("scribe", "brief")).rejects.toBeInstanceOf(ScheduleAlreadyRunningError);
  });

  it.each([
    ["Creating scheduled job timed out. Try again.", () => createSchedule("scribe", input)],
    ["Starting scheduled job timed out. Try again.", () => runScheduleNow("scribe", "brief")],
  ] as const)("reports a hung request as %s", async (message, send) => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    const rejected = expect(send()).rejects.toThrow(message);
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
  });
});
