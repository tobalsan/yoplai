import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchAgentStatuses } from "./client";

type FetchResponse = {
  ok: boolean;
  json: () => Promise<unknown>;
};

describe("api client (agent status)", () => {
  const fetchMock = vi.fn<() => Promise<FetchResponse>>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches agent statuses", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ statuses: { cto: "streaming" } }),
    });

    const res = await fetchAgentStatuses();

    expect(fetchMock).toHaveBeenCalledWith("/api/agents/status", {
      credentials: "include",
    });
    expect(res.statuses.cto).toBe("streaming");
  });
});
