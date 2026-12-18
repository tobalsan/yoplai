import { afterEach, describe, expect, it, vi } from "vitest";
import { CliUsageRevoked, createQuotaPollers } from "./pollers.js";
import { QuotaStore } from "./store.js";

const access = `e30.${Buffer.from(
  JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
  })
).toString("base64url")}.fixture`;
const usage = {
  plan_type: "pro",
  rate_limit: {
    primary_window: {
      used_percent: 21,
      limit_window_seconds: 604800,
      reset_at: 1800000000,
    },
    secondary_window: null,
  },
};
const claudeRateLimitBody = JSON.stringify({
  type: "error",
  error: { type: "rate_limit_error", message: "RAW_RESPONSE_TOKEN_SENTINEL" },
});
const claudeWeeklyOnlyUsage = {
  five_hour: null,
  seven_day: { utilization: 50, resets_at: "2026-11-03T06:00:00Z" },
};

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(1790000000000);
  const now = () => Date.now() / 1000;
  const store = new QuotaStore({ now, isLoginActive: () => true });
  const readCredential = vi.fn((provider: string) =>
    provider === "openai-codex" ? { type: "oauth", access } : undefined
  );
  const resolveToken = vi.fn(async () => ({
    status: "ok" as const,
    accessToken: access,
    expiresAt: 1800000000000,
  }));
  const fetcher = vi.fn<typeof fetch>(
    async () => new Response(JSON.stringify(usage))
  );
  const log = vi.fn();
  const pollers = createQuotaPollers({
    store,
    readCredential,
    resolveToken,
    fetch: fetcher,
    now,
    log,
  });
  return { store, readCredential, resolveToken, fetcher, log, pollers };
}

afterEach(() => vi.useRealTimers());

describe("host quota polling lifecycle", () => {
  it.each([401, 403, 503])(
    "logs HTTP %s without response body values",
    async (httpStatus) => {
      const { fetcher, pollers, log } = setup();
      fetcher.mockResolvedValue(
        new Response("RAW_RESPONSE_TOKEN_SENTINEL", { status: httpStatus })
      );
      await pollers.start(true);
      expect(log).toHaveBeenCalledWith({
        provider: "openai-codex",
        source: "wham-usage",
        outcome: "error",
        errorKind: "http_error",
        httpStatus,
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(
        "RAW_RESPONSE_TOKEN_SENTINEL"
      );
      pollers.stop();
    }
  );

  it("bounds shape keys and excludes long or prototype names", async () => {
    const { fetcher, pollers, log } = setup();
    const payload = Object.fromEntries([
      ["__proto__", "RAW_RESPONSE_TOKEN_SENTINEL"],
      ["constructor", "RAW_RESPONSE_TOKEN_SENTINEL"],
      ["prototype", "RAW_RESPONSE_TOKEN_SENTINEL"],
      ["a".repeat(65), "RAW_RESPONSE_TOKEN_SENTINEL"],
      ...Array.from({ length: 25 }, (_, i) => [
        `field${i}`,
        "RAW_RESPONSE_TOKEN_SENTINEL",
      ]),
    ]);
    fetcher.mockResolvedValue(new Response(JSON.stringify(payload)));
    await pollers.start(true);
    const event = log.mock.calls[0][0];
    expect(event).toMatchObject({
      httpStatus: 200,
      reason: "shape",
      shape: { type: "object", keys: { field0: "string", field19: "string" } },
    });
    expect(Object.keys(event.shape.keys)).toHaveLength(20);
    expect(Object.keys(event.shape.keys)).not.toContain("field20");
    expect(JSON.stringify(event)).not.toContain("RAW_RESPONSE_TOKEN_SENTINEL");
    expect(JSON.stringify(event)).not.toContain("__proto__");
    expect(JSON.stringify(event)).not.toContain("a".repeat(65));
    pollers.stop();
  });

  it("keeps Claude quota fresh with a null five-hour window on repeated polls", async () => {
    const { store, readCredential, fetcher, pollers } = setup();
    readCredential.mockImplementation((provider) =>
      provider === "anthropic" ? { type: "oauth", access } : undefined
    );
    fetcher.mockImplementation(
      async () => new Response(JSON.stringify(claudeWeeklyOnlyUsage))
    );
    await pollers.start(true);
    await vi.advanceTimersByTimeAsync(2400000);
    expect(store.list()).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        status: "known",
        stale: false,
        updatedAt: 1790002400,
        windows: [
          {
            kind: "weekly",
            usedPercent: 50,
            resetAt: 1793685600,
            windowSeconds: 604800,
          },
        ],
      }),
    ]);
    pollers.stop();
  });

  it("uses prior header observations for stale age and re-arms from fresh headers during back-off", async () => {
    const { store, readCredential, fetcher, pollers, log } = setup();
    const identity = { provider: "anthropic", accountRef: "host" };
    const windows = [
      {
        kind: "weekly" as const,
        usedPercent: 50,
        resetAt: 1800000000,
        windowSeconds: 604800,
      },
    ];
    store.record(identity, "headers", windows, 1789996400);
    readCredential.mockImplementation((provider) =>
      provider === "anthropic" ? { type: "oauth", access } : undefined
    );
    fetcher.mockImplementation(
      async () =>
        new Response(claudeRateLimitBody, {
          status: 429,
          headers: { "Retry-After": "3600" },
        })
    );
    await pollers.start(true);
    expect(log.mock.calls.filter(([event]) => event.level === "error")).toEqual(
      [
        [
          expect.objectContaining({
            provider: "anthropic",
            ageSeconds: 3600,
            errorKind: "rate_limited",
          }),
        ],
      ]
    );
    store.record(identity, "headers", windows, Date.now() / 1000);
    await vi.advanceTimersByTimeAsync(1800000);
    expect(
      log.mock.calls.filter(([event]) => event.level === "error")
    ).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(300000);
    expect(log.mock.calls.filter(([event]) => event.level === "error")).toEqual(
      [
        [expect.objectContaining({ ageSeconds: 3600 })],
        [
          expect.objectContaining({
            provider: "anthropic",
            ageSeconds: 2100,
            errorKind: "rate_limited",
          }),
        ],
      ]
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain("accountRef");
    expect(fetcher).toHaveBeenCalledTimes(1);
    pollers.stop();
  });

  it("alerts once after thirty minutes without a reading, including during back-off, and re-arms after recovery", async () => {
    const { store, fetcher, pollers, log } = setup();
    fetcher.mockImplementation(
      async () =>
        new Response("ignored", {
          status: 429,
          headers: { "Retry-After": "3600" },
        })
    );
    await pollers.start(true);
    await vi.advanceTimersByTimeAsync(1800000);
    expect(log.mock.calls.filter(([event]) => event.level === "error")).toEqual(
      []
    );
    await vi.advanceTimersByTimeAsync(300000);
    expect(log.mock.calls.filter(([event]) => event.level === "error")).toEqual(
      [
        [
          {
            level: "error",
            provider: "openai-codex",
            source: "wham-usage",
            outcome: "stale",
            ageSeconds: 2100,
            errorKind: "rate_limited",
          },
        ],
      ]
    );
    await vi.advanceTimersByTimeAsync(1200000);
    expect(
      log.mock.calls.filter(([event]) => event.level === "error")
    ).toHaveLength(1);
    fetcher.mockImplementation(async () => new Response(JSON.stringify(usage)));
    await vi.advanceTimersByTimeAsync(300000);
    expect(store.list()[0].status).toBe("known");
    fetcher.mockImplementation(
      async () => new Response("ignored", { status: 503 })
    );
    await vi.advanceTimersByTimeAsync(2100000);
    expect(log.mock.calls.filter(([event]) => event.level === "error")).toEqual(
      [
        [
          expect.objectContaining({
            errorKind: "rate_limited",
            ageSeconds: 2100,
          }),
        ],
        [
          expect.objectContaining({
            errorKind: "http_error",
            ageSeconds: 2100,
          }),
        ],
      ]
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain("fixture-account");
    expect(JSON.stringify(log.mock.calls)).not.toContain(access);
    pollers.stop();
  });

  it.each([
    ["not_json", "RAW_RESPONSE_TOKEN_SENTINEL", undefined],
    [
      "shape",
      JSON.stringify({
        five_hour: {
          utilization: "RAW_RESPONSE_TOKEN_SENTINEL",
          resets_at: "RAW_RESPONSE_TOKEN_SENTINEL",
        },
        seven_day: null,
        extra_usage: "RAW_RESPONSE_TOKEN_SENTINEL",
        "hostile-key-RAW_RESPONSE_TOKEN_SENTINEL": "ignored",
      }),
      {
        type: "object",
        keys: { five_hour: "object", seven_day: "null", extra_usage: "string" },
        issues: [
          { path: ["five_hour", "utilization"], code: "invalid_type" },
          { path: ["five_hour", "resets_at"], code: "invalid_string" },
          { path: ["five_hour", "resets_at"], code: "custom" },
        ],
      },
    ],
  ])(
    "logs safe %s diagnostics for a 200 Claude payload",
    async (reason, body, shape) => {
      const { readCredential, fetcher, pollers, log } = setup();
      readCredential.mockImplementation((provider) =>
        provider === "anthropic" ? { type: "oauth", access } : undefined
      );
      fetcher.mockResolvedValue(new Response(body));
      await pollers.start(true);
      expect(log).toHaveBeenCalledWith({
        provider: "anthropic",
        source: "usage-endpoint",
        outcome: "error",
        errorKind: "invalid_payload",
        httpStatus: 200,
        reason,
        ...(shape ? { shape } : {}),
      });
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).not.toContain("RAW_RESPONSE_TOKEN_SENTINEL");
      expect(logged).not.toContain(access);
      expect(logged).not.toContain("fixture-account");
      pollers.stop();
    }
  );

  it("ignores a late 429 from a request that timed out before a newer success", async () => {
    const { store, fetcher, pollers } = setup();
    let release!: (response: Response) => void;
    fetcher.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const starting = pollers.start(true);
    await vi.advanceTimersByTimeAsync(10000);
    await starting;
    await vi.advanceTimersByTimeAsync(290000);
    expect(store.list()[0].status).toBe("known");
    release(
      new Response("ignored", {
        status: 429,
        headers: { "Retry-After": "3600" },
      })
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(300000);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(store.list()[0].status).toBe("known");
    pollers.stop();
  });

  it("polls immediately and every five minutes with account and snapshot from the same token", async () => {
    const { store, fetcher, pollers } = setup();
    await pollers.start(true);
    expect(fetcher).toHaveBeenCalledWith(
      "https://chatgpt.com/backend-api/wham/usage",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `Bearer ${access}`,
          "ChatGPT-Account-Id": "fixture-account",
        }),
      })
    );
    expect(store.list()).toEqual([
      expect.objectContaining({
        provider: "openai-codex",
        planLabel: "pro",
        source: "wham-usage",
        status: "known",
        windows: [
          {
            kind: "weekly",
            usedPercent: 21,
            resetAt: 1800000000,
            windowSeconds: 604800,
          },
        ],
      }),
    ]);
    await vi.advanceTimersByTimeAsync(300000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    pollers.stop();
    await vi.advanceTimersByTimeAsync(300000);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("bounds a hung request at ten seconds and allows the next poll to recover", async () => {
    const { store, fetcher, pollers, log } = setup();
    fetcher.mockImplementationOnce(async () => new Promise<Response>(() => {}));
    const starting = pollers.start(true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(store.list()).toEqual([
      expect.objectContaining({
        status: "unknown",
        stale: true,
        errorKind: "timeout",
      }),
    ]);
    await starting;
    expect(log).toHaveBeenCalledWith({
      provider: "openai-codex",
      source: "wham-usage",
      outcome: "error",
      errorKind: "timeout",
    });
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(290000);
    expect(store.list()[0]).toMatchObject({ status: "known", stale: false });
    pollers.stop();
  }, 500);

  it.each(["900", new Date(1790000900000).toUTCString()])(
    "honors Retry-After %s before polling again",
    async (retryAfter) => {
      const { store, fetcher, pollers } = setup();
      fetcher.mockResolvedValueOnce(
        new Response(claudeRateLimitBody, {
          status: 429,
          headers: { "Retry-After": retryAfter },
        })
      );
      await pollers.start(true);
      expect(store.list()[0]).toMatchObject({
        status: "unknown",
        errorKind: "rate_limited",
      });
      await vi.advanceTimersByTimeAsync(600000);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(300000);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(store.list()[0]).toMatchObject({ status: "known" });
      pollers.stop();
    }
  );

  it("backs off 5, 10, 20, 40, 60 minutes without Retry-After and resets on success", async () => {
    const { store, fetcher, pollers } = setup();
    fetcher.mockImplementation(
      async () => new Response("ignored", { status: 429 })
    );
    await pollers.start(true);
    for (const [delay, count] of [
      [300000, 2],
      [600000, 3],
      [1200000, 4],
      [2400000, 5],
      [3600000, 6],
    ]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(fetcher).toHaveBeenCalledTimes(count - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetcher).toHaveBeenCalledTimes(count);
    }
    fetcher.mockImplementation(async () => new Response(JSON.stringify(usage)));
    await vi.advanceTimersByTimeAsync(3600000);
    expect(store.list()[0].status).toBe("known");
    fetcher.mockImplementation(
      async () => new Response("ignored", { status: 429 })
    );
    await vi.advanceTimersByTimeAsync(600000);
    expect(fetcher).toHaveBeenCalledTimes(9);
    pollers.stop();
  });

  it.each([
    ["network", "network"],
    ["http", "http_error"],
    ["json", "invalid_payload"],
    ["shape", "invalid_payload"],
  ])(
    "keeps %s failures out of chat and logs while marking only quota stale",
    async (failure, errorKind) => {
      const { store, fetcher, pollers, log } = setup();
      await pollers.start(true);
      const secret = "RAW_RESPONSE_TOKEN_SENTINEL";
      if (failure === "network") fetcher.mockRejectedValue(new Error(secret));
      if (failure === "http")
        fetcher.mockResolvedValue(new Response(secret, { status: 503 }));
      if (failure === "json") fetcher.mockResolvedValue(new Response(secret));
      if (failure === "shape")
        fetcher.mockResolvedValue(new Response(JSON.stringify({ secret })));
      await vi.advanceTimersByTimeAsync(300000);
      expect(store.list()[0]).toMatchObject({
        status: "unknown",
        stale: true,
        errorKind,
      });
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).not.toContain(secret);
      expect(logged).not.toContain(access);
      expect(logged).not.toContain("fixture-account");
      pollers.stop();
    }
  );

  // ALG-658: a token_error log carries the refresh error text (cause chain
  // included) so a dead login is told apart from a blip, but never a token.
  // Testing Decisions approved at grooming by Thinh ("Groom: GO").
  it("logs the refresh error text, without tokens, on a token_error", async () => {
    const { store, pollers, log, resolveToken } = setup();
    await pollers.start(true);
    resolveToken.mockRejectedValue(
      new Error("OAuth refresh failed for openai-codex", {
        cause: new Error(
          `Token refresh failed. body={"error":"invalid_grant","access_token":"${access}","refresh_token":"fake-refresh-canary"}`
        ),
      })
    );
    await vi.advanceTimersByTimeAsync(300000);
    expect(store.list()[0]).toMatchObject({ errorKind: "token_error" });
    const event = log.mock.calls
      .map(([entry]) => entry)
      .find((entry) => entry.errorKind === "token_error");
    expect(event).toMatchObject({
      provider: "openai-codex",
      outcome: "error",
      error: expect.stringContaining("OAuth refresh failed for openai-codex"),
    });
    expect(event.error).toContain('"error":"invalid_grant"');
    expect(JSON.stringify(log.mock.calls)).not.toContain(access);
    expect(JSON.stringify(log.mock.calls)).not.toContain("fake-refresh-canary");
    pollers.stop();
  });

  it("polls Claude only without recent headers, using its OAuth usage headers", async () => {
    const { store, readCredential, fetcher, pollers } = setup();
    readCredential.mockReturnValue({ type: "oauth", access });
    fetcher.mockImplementation(
      async (url) =>
        new Response(
          JSON.stringify(
            String(url).includes("anthropic")
              ? {
                  five_hour: {
                    utilization: 66,
                    resets_at: "2026-11-01T19:00:00Z",
                  },
                  seven_day: {
                    utilization: 50,
                    resets_at: "2026-11-03T06:00:00Z",
                  },
                }
              : usage
          )
        )
    );
    await pollers.start(true);
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.anthropic.com/api/oauth/usage",
      expect.objectContaining({
        headers: expect.objectContaining({
          "anthropic-beta": "oauth-2025-04-20",
          Accept: "application/json",
          "User-Agent": expect.stringMatching(/^claude-cli\//),
        }),
      })
    );
    const claude = store
      .list()
      .find((snapshot) => snapshot.provider === "anthropic")!;
    expect(claude).toMatchObject({
      source: "usage-endpoint",
      windows: [{ usedPercent: 66 }, { usedPercent: 50 }],
    });
    store.record(claude, "headers", claude.windows, Date.now() / 1000);
    await vi.advanceTimersByTimeAsync(600000);
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).includes("anthropic"))
    ).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(300000);
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).includes("anthropic"))
    ).toHaveLength(2);
    const headerAt = Date.now() / 1000;
    store.record(claude, "headers", claude.windows, headerAt);
    fetcher.mockImplementationOnce(async () => Response.json({
      five_hour: { utilization: 100, resets_at: "2026-11-01T19:00:00Z" },
    }));
    await pollers.refresh("anthropic");
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("anthropic"))).toHaveLength(3);
    expect(store.get(claude)?.windows).toContainEqual(expect.objectContaining({ kind: "five-hour", usedPercent: 100 }));
    pollers.stop();
  });

  it("warns without polling or storing a Codex token that has no account claim", async () => {
    const { store, fetcher, pollers, log, resolveToken } = setup();
    resolveToken.mockResolvedValue({
      status: "ok",
      accessToken: "e30.e30.fixture",
      expiresAt: 1800000000000,
    });
    await pollers.start(true);
    expect(fetcher).not.toHaveBeenCalled();
    expect(store.list()).toEqual([]);
    expect(log).toHaveBeenCalledWith({
      provider: "openai-codex",
      source: "wham-usage",
      outcome: "error",
      errorKind: "no_account",
    });
    pollers.stop();
  });

  it.each(["disabled", "missing", "api-key"])(
    "makes no vendor calls when %s",
    async (mode) => {
      const { store, fetcher, pollers, resolveToken, readCredential } = setup();
      if (mode === "missing") readCredential.mockReturnValue(undefined);
      if (mode === "api-key")
        readCredential.mockReturnValue({
          type: "api_key",
          access: "not-a-token",
        });
      await pollers.start(mode !== "disabled");
      await vi.advanceTimersByTimeAsync(900000);
      expect(fetcher).not.toHaveBeenCalled();
      expect(resolveToken).not.toHaveBeenCalled();
      expect(store.list()).toEqual([]);
      if (mode === "disabled") expect(vi.getTimerCount()).toBe(0);
      pollers.stop();
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("bounds a stalled token resolver and does not fetch when its late token arrives", async () => {
    const { store, fetcher, pollers, resolveToken } = setup();
    let release!: (token: Awaited<ReturnType<typeof resolveToken>>) => void;
    resolveToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const starting = pollers.start(true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(store.list()[0]).toMatchObject({
      status: "unknown",
      errorKind: "timeout",
    });
    await starting;
    release({ status: "ok", accessToken: access, expiresAt: 1800000000000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(290000);
    expect(store.list()[0].status).toBe("known");
    pollers.stop();
  });
});

describe("API-key provider polling (OpenCode Go)", () => {
  const KEY_A = "sk-test-fixture-a";
  const KEY_B = "sk-test-fixture-b";
  const goUsage = (percent: number) => ({
    usage: { rolling: { status: "ok", percent, resetsAt: new Date(1790000000000 + 3 * 3600 * 1000).toISOString() } },
  });
  function goSetup(keys: string[] = [KEY_A]) {
    vi.useFakeTimers();
    vi.setSystemTime(1790000000000);
    const now = () => Date.now() / 1000;
    const store = new QuotaStore({ now, isLoginActive: () => true });
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(goUsage(30))));
    const log = vi.fn();
    const listApiKeys = vi.fn(async () => keys);
    const pollers = createQuotaPollers({
      store,
      readCredential: () => undefined,
      listApiKeys,
      resolveToken: vi.fn(),
      fetch: fetcher,
      now,
      log,
    });
    return { store, fetcher, log, pollers, listApiKeys };
  }

  it("polls the usage endpoint with the bearer key and records a known snapshot", async () => {
    const { store, fetcher, pollers, log } = goSetup();
    await pollers.start(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe("https://opencode.ai/zen/go/v1/usage");
    expect(init?.headers).toEqual({ Authorization: `Bearer ${KEY_A}`, Accept: "application/json" });
    expect(init?.redirect).toBe("error");
    const [snapshot] = store.list();
    expect(snapshot).toMatchObject({ provider: "opencode-go", status: "known", source: "opencode-go-usage" });
    expect(snapshot.windows).toMatchObject([{ kind: "five-hour", usedPercent: 30 }]);
    expect(JSON.stringify([log.mock.calls, store.list()])).not.toContain(KEY_A);
    pollers.stop();
  });

  it("tracks two keys as two logins", async () => {
    const { store, fetcher, pollers } = goSetup([KEY_A, KEY_B]);
    await pollers.start(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(store.list()).toHaveLength(2);
    pollers.stop();
  });

  it.each([401, 403, 404])("shows nothing, logs once and waits an hour for a never-seen key on HTTP %s", async (status) => {
    const { store, fetcher, pollers, log } = goSetup();
    fetcher.mockResolvedValue(new Response("RAW_BODY", { status }));
    await pollers.start(true);
    expect(store.list()).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      provider: "opencode-go",
      source: "opencode-go-usage",
      outcome: "error",
      errorKind: "http_error",
      httpStatus: status,
    });
    await vi.advanceTimersByTimeAsync(55 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(store.list()).toEqual([]);
    pollers.stop();
  });

  it("marks a login that had a reading as error on 403 and still backs off an hour", async () => {
    const { store, fetcher, pollers } = goSetup();
    await pollers.start(true);
    fetcher.mockResolvedValue(new Response("no", { status: 403 }));
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(store.list()[0]).toMatchObject({ errorKind: "http_error" });
    await vi.advanceTimersByTimeAsync(50 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    pollers.stop();
  });

  it("backs off 429 per login, honouring Retry-After", async () => {
    const { fetcher, pollers } = goSetup([KEY_A, KEY_B]);
    fetcher.mockImplementation(async (_url, init) =>
      (init?.headers as Record<string, string>).Authorization.includes(KEY_A)
        ? new Response("", { status: 429, headers: { "Retry-After": "1200" } })
        : new Response(JSON.stringify(goUsage(5)))
    );
    await pollers.start(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // key B polled again, key A held back
    expect(fetcher).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(7); // B at 10, 15 and 20 min; A retried once at 20 min
    pollers.stop();
  });

  it("drops a login whose key is no longer listed", async () => {
    const { pollers, listApiKeys } = goSetup();
    await pollers.start(true);
    const identity = { provider: "opencode-go", accountRef: "" };
    const { apiKeyIdentity } = await import("./identity.js");
    const ref = apiKeyIdentity("opencode-go", KEY_A);
    expect(pollers.loginActive(ref)).toBe(true);
    listApiKeys.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(pollers.loginActive(ref)).toBe(false);
    expect(pollers.loginActive({ ...identity, provider: "anthropic" })).toBeUndefined();
    pollers.stop();
  });
});

describe("CLI-login provider polling (Grok)", () => {
  const T0 = 1790000000000;
  const KEY_A = "dummy-grok-key-a";
  const KEY_B = "dummy-grok-key-b";
  const REF = "c6c289e49e9c05b2"; // sha256("user-1")[:16]
  const billing = (percent: number) => ({
    config: { creditUsagePercent: percent, currentPeriod: { start: new Date(T0 - 5 * 86400000).toISOString(), end: new Date(T0 + 2 * 86400000).toISOString() } },
  });
  type Login = { key: string; userId: string; expired: boolean; billing: boolean };
  function grokSetup(
    initial: Partial<Login> | null = {},
    readCliUsage?: (provider: "grok", signal: AbortSignal) => Promise<unknown>
  ) {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const now = () => Date.now() / 1000;
    const store = new QuotaStore({ now, isLoginActive: () => true });
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(billing(30))));
    const log = vi.fn();
    const state: { login: Login | undefined } = {
      login: initial ? { key: KEY_A, userId: "user-1", expired: false, billing: true, ...initial } : undefined,
    };
    const pollers = createQuotaPollers({
      store,
      readCredential: () => undefined,
      readCliLogin: () => state.login,
      ...(readCliUsage ? { readCliUsage } : {}),
      resolveToken: vi.fn(),
      fetch: fetcher,
      now,
      log,
    });
    return { store, fetcher, log, pollers, state };
  }

  it("sends the three headers and records one grok-billing reading", async () => {
    const { store, fetcher, pollers, log } = grokSetup();
    await pollers.start(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
    expect(init?.headers).toEqual({ Authorization: `Bearer ${KEY_A}`, "x-xai-token-auth": "xai-grok-cli", Accept: "application/json" });
    expect(init?.redirect).toBe("error");
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({ provider: "grok", accountRef: REF, status: "known", source: "grok-billing" });
    expect(store.list()[0].windows).toMatchObject([{ kind: "weekly", usedPercent: 30 }]);
    expect(JSON.stringify([log.mock.calls, store.list()])).not.toContain(KEY_A);
    pollers.stop();
  });

  it("keeps one ring across a key rotation for the same user", async () => {
    const { store, state, pollers } = grokSetup();
    await pollers.start(true);
    state.login = { key: KEY_B, userId: "user-1", expired: false, billing: true };
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(store.list()).toHaveLength(1);
    pollers.stop();
  });

  it("makes no request and shows no ring for an expired login without a reading", async () => {
    const { store, fetcher, log, pollers } = grokSetup({ expired: true });
    await pollers.start(true);
    expect(fetcher).not.toHaveBeenCalled();
    expect(store.list()).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    pollers.stop();
  });

  it("marks token_error, keeps the ring and makes no request once the login expires", async () => {
    const { store, fetcher, state, pollers } = grokSetup();
    await pollers.start(true);
    state.login = { key: KEY_A, userId: "user-1", expired: true, billing: true };
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(store.list()[0]).toMatchObject({ errorKind: "token_error" });
    expect(pollers.loginActive({ provider: "grok", accountRef: REF })).toBe(true);
    pollers.stop();
  });

  it.each([401, 403])("shows nothing, logs once without error text, and waits an hour on HTTP %s before a first reading", async (status) => {
    const { store, fetcher, pollers, log } = grokSetup();
    fetcher.mockResolvedValue(new Response("RAW_BODY", { status }));
    await pollers.start(true);
    expect(store.list()).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({ provider: "grok", source: "grok-billing", outcome: "error", errorKind: "token_error", httpStatus: status });
    await vi.advanceTimersByTimeAsync(55 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    pollers.stop();
  });

  it("marks token_error after a reading on 401 and backs off an hour", async () => {
    const { store, fetcher, pollers } = grokSetup();
    await pollers.start(true);
    fetcher.mockResolvedValue(new Response("no", { status: 401 }));
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(store.list()[0]).toMatchObject({ errorKind: "token_error" });
    await vi.advanceTimersByTimeAsync(50 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    pollers.stop();
  });

  it("treats 404 as a plain http_error with an hour of backoff", async () => {
    const { fetcher, pollers, log } = grokSetup();
    fetcher.mockResolvedValue(new Response("", { status: 404 }));
    await pollers.start(true);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ errorKind: "http_error", httpStatus: 404 }));
    await vi.advanceTimersByTimeAsync(55 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    pollers.stop();
  });

  it("backs off 429 honouring Retry-After", async () => {
    const { fetcher, pollers } = grokSetup();
    fetcher.mockResolvedValue(new Response("", { status: 429, headers: { "Retry-After": "1200" } }));
    await pollers.start(true);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    pollers.stop();
  });

  it("makes no request when there is no login (gate closed)", async () => {
    const { store, fetcher, log, pollers } = grokSetup(null);
    await pollers.start(true);
    expect(fetcher).not.toHaveBeenCalled();
    expect(store.list()).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    pollers.stop();
  });

  it("drops the ring when the login disappears or the user changes", async () => {
    const { state, pollers } = grokSetup();
    await pollers.start(true);
    const ref = { provider: "grok", accountRef: REF };
    expect(pollers.loginActive(ref)).toBe(true);
    state.login = { key: KEY_B, userId: "user-2", expired: false, billing: true };
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(pollers.loginActive(ref)).toBe(false);
    state.login = undefined;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(pollers.loginActive({ provider: "grok", accountRef: "x" })).toBe(false);
    pollers.stop();
  });

  it("logs an unreadable payload without the key", async () => {
    const { fetcher, pollers, log } = grokSetup();
    fetcher.mockResolvedValue(new Response(JSON.stringify({ config: {} })));
    await pollers.start(true);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ errorKind: "invalid_payload" }));
    expect(JSON.stringify(log.mock.calls)).not.toContain(KEY_A);
    expect(log.mock.calls[0][0]).not.toHaveProperty("error");
    pollers.stop();
  });
});

describe("Grok polling with grok usage --json", () => {
  const T0 = 1790000000000;
  const REF = "c6c289e49e9c05b2"; // sha256("user-1")[:16]
  const RESET = "2026-12-18T17:05:53Z";
  const usage = (usedPercent: number) => ({
    status: "ok", plan: "Premium", period: "weekly", usedPercent, resetsAt: RESET,
    payAsYouGo: { mode: "unlimited", usedCents: 0 }, partialFailure: null,
  });
  type Login = { key: string; userId: string; expired: boolean; billing: boolean };
  const CURSOR: Login = { key: "dummy-cursor-key", userId: "user-1", expired: false, billing: false };
  const XAI: Login = { key: "dummy-xai-key", userId: "user-1", expired: false, billing: true };
  const billing = { config: { creditUsagePercent: 30, currentPeriod: { start: new Date(T0 - 5 * 86400000).toISOString(), end: new Date(T0 + 2 * 86400000).toISOString() } } };
  function setup(login: Login, cli: (signal: AbortSignal) => Promise<unknown>) {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const now = () => Date.now() / 1000;
    const store = new QuotaStore({ now, isLoginActive: () => true });
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(billing)));
    const log = vi.fn();
    const state = { login: login as Login | undefined };
    const readCliUsage = vi.fn(async (_provider: "grok", signal: AbortSignal) => cli(signal));
    const pollers = createQuotaPollers({
      store, readCredential: () => undefined, readCliLogin: () => state.login, readCliUsage,
      resolveToken: vi.fn(), fetch: fetcher, now, log,
    });
    return { store, fetcher, log, pollers, state, readCliUsage };
  }

  it("shows the ring for a Cursor sign-in from the CLI's weekly limit, with no billing request", async () => {
    const { store, fetcher, log, pollers, readCliUsage } = setup(CURSOR, async () => usage(6.63));
    await pollers.start(true);
    expect(readCliUsage).toHaveBeenCalledWith("grok", expect.any(AbortSignal));
    expect(fetcher).not.toHaveBeenCalled();
    expect(store.list()).toMatchObject([{
      provider: "grok", accountRef: REF, status: "known", source: "grok-usage", planLabel: "Premium",
      windows: [{ kind: "weekly", usedPercent: 6.63, resetAt: Date.parse(RESET) / 1000, windowSeconds: 604800 }],
    }]);
    expect(log).toHaveBeenCalledWith({ provider: "grok", source: "grok-usage", outcome: "success" });
    expect(JSON.stringify([log.mock.calls, store.list()])).not.toContain(CURSOR.key);
    pollers.stop();
  });

  it("still reads the CLI's limit when the saved login has expired, since the CLI refreshes it", async () => {
    const { store, fetcher, pollers } = setup({ ...XAI, expired: true }, async () => usage(10));
    await pollers.start(true);
    expect(fetcher).not.toHaveBeenCalled();
    expect(store.list()).toMatchObject([{ status: "known", source: "grok-usage" }]);
    pollers.stop();
  });

  it("falls back to the billing endpoint for an xAI login when the CLI fails, and logs the CLI failure once", async () => {
    const { store, fetcher, log, pollers } = setup(XAI, async () => { throw new Error("cli_error"); });
    await pollers.start(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(store.list()).toMatchObject([{ status: "known", source: "grok-billing" }]);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(log.mock.calls.filter(([event]) => event.source === "grok-usage")).toEqual([
      [{ provider: "grok", source: "grok-usage", outcome: "error", errorKind: "cli_error" }],
    ]);
    pollers.stop();
  });

  it("falls back to the billing endpoint when the CLI is not available", async () => {
    const { store, fetcher, log, pollers } = setup(XAI, async () => undefined);
    await pollers.start(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(store.list()).toMatchObject([{ source: "grok-billing" }]);
    expect(log).not.toHaveBeenCalledWith(expect.objectContaining({ source: "grok-usage" }));
    pollers.stop();
  });

  it("never sends a Cursor key to the billing endpoint: no ring before a reading, an error after one", async () => {
    let fail = true;
    const { store, fetcher, pollers } = setup(CURSOR, async () => {
      if (fail) throw new Error("cli_error");
      return usage(20);
    });
    await pollers.start(true);
    expect(fetcher).not.toHaveBeenCalled();
    expect(store.list()).toEqual([]);
    fail = false;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(store.list()).toMatchObject([{ status: "known" }]);
    fail = true;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetcher).not.toHaveBeenCalled();
    expect(store.list()).toMatchObject([{ status: "unknown", errorKind: "cli_error", source: "grok-usage" }]);
    pollers.stop();
  });

  it("logs an unreadable CLI report with its shape and falls back for an xAI login", async () => {
    const { fetcher, log, pollers } = setup(XAI, async () => ({ status: "error", detail: "x" }));
    await pollers.start(true);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      source: "grok-usage", outcome: "error", errorKind: "invalid_payload", reason: "shape",
      shape: expect.objectContaining({ keys: { status: "string", detail: "string" } }),
    }));
    expect(fetcher).toHaveBeenCalledTimes(1);
    pollers.stop();
  });

  it("times out a hung CLI after 30 seconds, plus a 5 second grace for one that ignores its signal", async () => {
    const { log, pollers, readCliUsage } = setup(CURSOR, () => new Promise(() => {}));
    const started = pollers.start(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(readCliUsage.mock.calls[0][1].aborted).toBe(true);
    expect(log).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    await started;
    expect(readCliUsage.mock.calls[0][1].aborted).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ source: "grok-usage", errorKind: "timeout" }));
    pollers.stop();
  });

  it("drops the CLI result and sends nothing when the login stops being allowed during the run", async () => {
    let state: { login: Login | undefined } = { login: XAI };
    const t = setup(XAI, async () => {
      state.login = undefined; // multi-user switch or runtime removal: no CLI login any more
      return usage(10);
    });
    state = t.state;
    await t.pollers.start(true);
    expect(t.fetcher).not.toHaveBeenCalled();
    expect(t.store.list()).toEqual([]);
    t.pollers.stop();
  });

  it("does not fall back with the old key when the login stops being allowed during a failed run", async () => {
    let state: { login: Login | undefined } = { login: XAI };
    const t = setup(XAI, async () => {
      state.login = undefined;
      throw new Error("cli_error");
    });
    state = t.state;
    await t.pollers.start(true);
    expect(t.fetcher).not.toHaveBeenCalled();
    t.pollers.stop();
  });

  it("drops the CLI result when the account changes during the run", async () => {
    let state: { login: Login | undefined } = { login: XAI };
    const t = setup(XAI, async () => {
      state.login = { ...XAI, userId: "user-2", key: "dummy-other-key" };
      return usage(10);
    });
    state = t.state;
    await t.pollers.start(true);
    expect(t.store.list()).toEqual([]);
    expect(t.fetcher).not.toHaveBeenCalled();
    t.pollers.stop();
  });

  it("falls back with the current key when the same account's key rotates during the run", async () => {
    let state: { login: Login | undefined } = { login: XAI };
    const t = setup(XAI, async () => {
      state.login = { ...XAI, key: "dummy-rotated-key" };
      throw new Error("cli_error");
    });
    state = t.state;
    await t.pollers.start(true);
    expect(t.fetcher).toHaveBeenCalledTimes(1);
    expect(new Headers(t.fetcher.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer dummy-rotated-key");
    t.pollers.stop();
  });

  it("does not keep showing an old CLI reading when both the CLI and the billing fallback fail", async () => {
    let fail = false;
    const t = setup(XAI, async () => {
      if (fail) throw new Error("cli_error");
      return usage(20);
    });
    await t.pollers.start(true);
    expect(t.store.list()).toMatchObject([{ status: "known", source: "grok-usage" }]);
    fail = true;
    t.fetcher.mockImplementation(async () => new Response("", { status: 401 }));
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(t.store.list()).toMatchObject([{ status: "unknown", errorKind: "token_error" }]);
    t.pollers.stop();
  });

  it("shows the billing reading when the CLI fails after an earlier CLI reading", async () => {
    let fail = false;
    const t = setup(XAI, async () => {
      if (fail) throw new Error("cli_error");
      return usage(20);
    });
    await t.pollers.start(true);
    fail = true;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(t.store.list()).toMatchObject([{ status: "known", source: "grok-billing" }]);
    t.pollers.stop();
  });

  it("runs the CLI again right after a stop and start, and the stopped run sends nothing", async () => {
    const pending: Array<(value: unknown) => void> = [];
    const t = setup(XAI, (signal) => new Promise((resolve, reject) => {
      pending.push(resolve);
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    void t.pollers.start(true);
    await vi.advanceTimersByTimeAsync(0);
    t.pollers.stop();
    void t.pollers.start(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.readCliUsage).toHaveBeenCalledTimes(2);
    expect(t.fetcher).not.toHaveBeenCalled();
    pending[1](usage(5));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.store.list()).toMatchObject([{ status: "known", source: "grok-usage" }]);
    expect(t.fetcher).not.toHaveBeenCalled();
    t.pollers.stop();
  });

  it("raises no stale alert after a polling gap when the billing fallback succeeds", async () => {
    const t = setup(XAI, async () => undefined);
    await t.pollers.start(true);
    expect(t.store.list()).toMatchObject([{ status: "known", source: "grok-billing" }]);
    vi.setSystemTime(Date.now() + 40 * 60 * 1000); // the Mac slept
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(t.log).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: "stale" }));
    t.pollers.stop();
  });

  it("ends the cycle with no reading and no fallback when the CLI run is revoked", async () => {
    const t = setup(XAI, async () => { throw new CliUsageRevoked(); });
    await t.pollers.start(true);
    expect(t.fetcher).not.toHaveBeenCalled();
    expect(t.store.list()).toEqual([]);
    expect(t.log).not.toHaveBeenCalled();
    t.pollers.stop();
  });

  it("does not fall back when a timed-out run reports it was revoked", async () => {
    const t = setup(XAI, (signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => setTimeout(() => reject(new CliUsageRevoked()), 100));
    }));
    const started = t.pollers.start(true);
    await vi.advanceTimersByTimeAsync(30_100);
    await started;
    expect(t.fetcher).not.toHaveBeenCalled();
    expect(t.log).not.toHaveBeenCalled();
    t.pollers.stop();
  });

  it("falls back after a plain timeout of an xAI login's CLI run", async () => {
    const t = setup(XAI, (signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    const started = t.pollers.start(true);
    await vi.advanceTimersByTimeAsync(30_000);
    await started;
    expect(t.fetcher).toHaveBeenCalledTimes(1);
    expect(t.log).toHaveBeenCalledWith(expect.objectContaining({ source: "grok-usage", errorKind: "timeout" }));
    t.pollers.stop();
  });

  it("ignores a value that arrives after the timeout", async () => {
    const t = setup(CURSOR, (signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve(usage(5)));
    }));
    const started = t.pollers.start(true);
    await vi.advanceTimersByTimeAsync(30_000);
    await started;
    expect(t.store.list()).toEqual([]);
    expect(t.log).toHaveBeenCalledWith(expect.objectContaining({ source: "grok-usage", errorKind: "timeout" }));
    t.pollers.stop();
  });

  it("aborts the CLI run on stop", async () => {
    const { readCliUsage, pollers, store } = setup(CURSOR, () => new Promise(() => {}));
    void pollers.start(true);
    await vi.advanceTimersByTimeAsync(0);
    pollers.stop();
    expect(readCliUsage.mock.calls[0][1].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.list()).toEqual([]);
  });
});

describe("Antigravity quota polling", () => {
  const w = (kind: "five-hour" | "weekly", usedPercent: number) => ({
    kind,
    usedPercent,
    resetAt: 1790003600,
    windowSeconds: kind === "weekly" ? 604800 : 18000,
  });
  const report = {
    groups: [
      { id: "gemini", label: "Gemini", windows: [w("five-hour", 10), w("weekly", 20)] },
      { id: "claude-gpt", label: "Claude/GPT", windows: [w("weekly", 5)] },
    ],
  };
  function agy(initial: unknown = report) {
    vi.useFakeTimers();
    vi.setSystemTime(1790000000000);
    const now = () => Date.now() / 1000;
    const store = new QuotaStore({ now, isLoginActive: () => true });
    const quota = vi.fn<(signal?: AbortSignal) => Promise<unknown>>(async () => initial);
    let runtime: { quota?: typeof quota } | undefined = { quota };
    const log = vi.fn();
    const pollers = createQuotaPollers({
      store,
      readCredential: () => undefined,
      resolveToken: vi.fn(),
      fetch: vi.fn<typeof fetch>(),
      now,
      log,
      agentRuntime: (id) => (id === "antigravity" ? (runtime as never) : undefined),
    });
    return { store, quota, log, pollers, setRuntime: (r: typeof runtime) => (runtime = r) };
  }
  const logins = (store: QuotaStore) =>
    store.list().map((s) => [s.accountRef, s.planLabel, s.source, s.windows.length]);

  it("records one login per reported group", async () => {
    const { store, pollers } = agy();
    await pollers.start(true);
    expect(logins(store)).toEqual([
      ["gemini", "Gemini", "agy-usage", 2],
      ["claude-gpt", "Claude/GPT", "agy-usage", 1],
    ]);
    pollers.stop();
  });

  it("removes a group that is no longer reported", async () => {
    const { store, quota, pollers } = agy();
    await pollers.start(true);
    quota.mockResolvedValue({ groups: [report.groups[0]] });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(logins(store).map((l) => l[0])).toEqual(["gemini"]);
    pollers.stop();
  });

  it("clears the logins on failure and backs off before the next call", async () => {
    const { store, quota, pollers, log } = agy();
    await pollers.start(true);
    quota.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(store.list()).toEqual([]);
    expect(quota).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(quota).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(quota).toHaveBeenCalledTimes(3);
    // one line when the ring appears, one when it disappears; none per failed poll
    expect(log.mock.calls.filter(([e]) => e.provider === "antigravity")).toHaveLength(2);
    pollers.stop();
  });

  it("treats a throw like no report, then recovers and resets the backoff", async () => {
    const { store, quota, pollers } = agy();
    quota.mockRejectedValue(new Error("boom"));
    await pollers.start(true);
    expect(store.list()).toEqual([]);
    quota.mockResolvedValue(report);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(store.list()).toHaveLength(2);
    quota.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(store.list()).toEqual([]);
    quota.mockResolvedValue(report);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(store.list()).toHaveLength(2);
    pollers.stop();
  });

  it("times out a hung hook, aborts it and clears the logins", async () => {
    const { store, quota, pollers } = agy();
    let aborted = false;
    quota.mockImplementation((signal) => new Promise(() => signal?.addEventListener("abort", () => (aborted = true))));
    const started = pollers.start(true);
    await vi.advanceTimersByTimeAsync(100_000);
    await started;
    expect(aborted).toBe(true);
    expect(store.list()).toEqual([]);
    pollers.stop();
  });

  it("makes no call and clears the logins when the runtime is removed or has no hook", async () => {
    const { store, quota, pollers, setRuntime } = agy();
    await pollers.start(true);
    setRuntime(undefined);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(store.list()).toEqual([]);
    setRuntime({});
    await vi.advanceTimersByTimeAsync(300_000);
    expect(quota).toHaveBeenCalledTimes(1);
    pollers.stop();
  });

  it("does not poll when polling is disabled", async () => {
    const { quota, pollers } = agy();
    await pollers.start(false);
    expect(quota).not.toHaveBeenCalled();
  });

  it("does not call the hook concurrently", async () => {
    const { quota, pollers } = agy();
    quota.mockImplementation(() => new Promise(() => {}));
    void pollers.start(true);
    await vi.advanceTimersByTimeAsync(299_000);
    expect(quota).toHaveBeenCalledTimes(1);
    pollers.stop();
  });

  it("keeps the logins active while the poller owns them", async () => {
    const { pollers } = agy();
    expect(pollers.loginActive({ provider: "antigravity", accountRef: "gemini" })).toBe(true);
    pollers.stop();
  });
});

describe("CLI OAuth login fallback", () => {
  const CLI_TOKEN = "dummy-cli-access";
  const claudeUsage = { five_hour: { utilization: 10, resets_at: "2026-11-03T06:00:00Z" }, seven_day: null };
  function cliSetup(options: {
    mage?: string[];
    cli?: Record<string, { accessToken: string; expired: boolean } | undefined>;
  }) {
    vi.useFakeTimers();
    vi.setSystemTime(1790000000000);
    const now = () => Date.now() / 1000;
    const state = { mage: new Set(options.mage ?? []), cli: { ...options.cli } };
    const store = new QuotaStore({ now, isLoginActive: (identity) => pollers.loginActive(identity) ?? state.mage.has(identity.provider) });
    const resolveToken = vi.fn(async () => ({ status: "ok" as const, accessToken: access, expiresAt: 1800000000000 }));
    const readCliOAuthLogin = vi.fn(async (provider: string) => state.cli[provider]);
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      new Response(JSON.stringify(String(url).includes("anthropic") ? claudeUsage : usage))
    );
    const log = vi.fn();
    const pollers = createQuotaPollers({
      store,
      readCredential: (provider) => (state.mage.has(provider) ? { type: "oauth", access } : undefined),
      readCliOAuthLogin,
      resolveToken,
      fetch: fetcher,
      now,
      log,
    });
    return { store, state, fetcher, log, pollers, resolveToken, readCliOAuthLogin };
  }
  const callsTo = (fetcher: ReturnType<typeof vi.fn>, host: string) =>
    fetcher.mock.calls.filter(([url]) => String(url).includes(host));

  it("prefers Mage's own login and never reads the CLI login", async () => {
    const { fetcher, pollers, readCliOAuthLogin, resolveToken } = cliSetup({
      mage: ["openai-codex"],
      cli: { "openai-codex": { accessToken: CLI_TOKEN, expired: false } },
    });
    await pollers.start(true);
    expect(readCliOAuthLogin).not.toHaveBeenCalledWith("openai-codex");
    expect(resolveToken).toHaveBeenCalledWith("openai-codex", ["openai-codex"]);
    const [[, init]] = callsTo(fetcher, "chatgpt.com");
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${access}`);
    pollers.stop();
  });

  it("polls Codex usage with the CLI token and its ChatGPT account", async () => {
    const { store, fetcher, log, pollers, resolveToken } = cliSetup({
      cli: { "openai-codex": { accessToken: access, expired: false } },
    });
    await pollers.start(true);
    expect(resolveToken).not.toHaveBeenCalled();
    const [[url, init]] = callsTo(fetcher, "chatgpt.com");
    expect(url).toBe("https://chatgpt.com/backend-api/wham/usage");
    expect(init?.headers).toMatchObject({ Authorization: `Bearer ${access}`, "ChatGPT-Account-Id": "fixture-account" });
    expect(init?.redirect).toBe("error");
    expect(store.list()).toEqual([expect.objectContaining({ provider: "openai-codex", status: "known", source: "wham-usage" })]);
    expect(JSON.stringify([log.mock.calls, store.list()])).not.toContain(access);
    pollers.stop();
  });

  it("polls Claude usage with the Claude Code token under its own login, never Mage's host login", async () => {
    const { store, fetcher, pollers } = cliSetup({ cli: { anthropic: { accessToken: CLI_TOKEN, expired: false } } });
    await pollers.start(true);
    const [[url, init]] = callsTo(fetcher, "anthropic");
    expect(url).toBe("https://api.anthropic.com/api/oauth/usage");
    expect(init?.headers).toMatchObject({ Authorization: `Bearer ${CLI_TOKEN}`, "anthropic-beta": "oauth-2025-04-20" });
    expect(store.list()).toEqual([expect.objectContaining({ provider: "anthropic", accountRef: "claude-code", status: "known" })]);
    // Routing reads Mage's host login, so the CLI account's quota never steers it.
    expect(store.get({ provider: "anthropic", accountRef: "host" }).status).toBe("unknown");
    pollers.stop();
  });

  it("sends no CLI request and keeps Mage's host reading when Mage signs in during the lookup", async () => {
    const { fetcher, pollers, readCliOAuthLogin, store, state } = cliSetup({});
    let release!: (login: { accessToken: string; expired: boolean }) => void;
    readCliOAuthLogin.mockImplementation(async (provider: string) =>
      provider === "anthropic" ? new Promise((resolve) => { release = resolve; }) : undefined);
    const started = pollers.start(true);
    await Promise.resolve();
    // Mage signs in and a Claude run records a fresh header reading on its host login.
    state.mage.add("anthropic");
    const host = { provider: "anthropic", accountRef: "host" };
    store.record(host, "headers", [{ kind: "five-hour", usedPercent: 20, resetAt: 1790003600, windowSeconds: 18000 }], Date.now() / 1000);
    release({ accessToken: CLI_TOKEN, expired: false });
    await started;
    const sent = callsTo(fetcher, "anthropic").map(([, init]) => (init?.headers as Record<string, string>).Authorization);
    expect(sent).not.toContain(`Bearer ${CLI_TOKEN}`);
    expect(store.get(host).status).toBe("known");
    pollers.stop();
  });

  it("never hides Mage's host reading while the Claude Code login stands in", async () => {
    const { pollers, store, state } = cliSetup({ cli: { anthropic: { accessToken: CLI_TOKEN, expired: false } } });
    await pollers.start(true);
    const host = { provider: "anthropic", accountRef: "host" };
    state.mage.add("anthropic");
    store.record(host, "headers", [{ kind: "five-hour", usedPercent: 20, resetAt: 1790003600, windowSeconds: 18000 }], Date.now() / 1000);
    expect(pollers.loginActive(host)).toBeUndefined();
    expect(store.get(host).status).toBe("known");
    pollers.stop();
  });

  it("sends nothing when stopped while the CLI login lookup is pending", async () => {
    const { fetcher, pollers, readCliOAuthLogin, store } = cliSetup({});
    let release!: (login: { accessToken: string; expired: boolean }) => void;
    readCliOAuthLogin.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const started = pollers.start(true);
    await Promise.resolve();
    pollers.stop();
    await pollers.start(true);
    pollers.stop();
    release({ accessToken: CLI_TOKEN, expired: false });
    await started;
    expect(callsTo(fetcher, "anthropic")).toEqual([]);
    expect(store.list()).toEqual([]);
  });

  it("shows no ring and makes no request without a CLI login", async () => {
    const { store, fetcher, pollers } = cliSetup({});
    await pollers.start(true);
    expect(callsTo(fetcher, "chatgpt.com")).toEqual([]);
    expect(callsTo(fetcher, "anthropic")).toEqual([]);
    expect(store.list()).toEqual([]);
    pollers.stop();
  });

  it("makes no request for an expired CLI token and keeps a seen ring as token_error", async () => {
    const { store, fetcher, state, pollers } = cliSetup({ cli: { anthropic: { accessToken: CLI_TOKEN, expired: true } } });
    await pollers.start(true);
    expect(fetcher).not.toHaveBeenCalled();
    expect(store.list()).toEqual([]);
    state.cli.anthropic = { accessToken: CLI_TOKEN, expired: false };
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(store.list()).toHaveLength(1);
    state.cli.anthropic = { accessToken: CLI_TOKEN, expired: true };
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(store.list()[0]).toMatchObject({ errorKind: "token_error" });
    pollers.stop();
  });

  it("shows no ring for a refused CLI token and reports it as token_error", async () => {
    const { store, fetcher, log, pollers } = cliSetup({ cli: { anthropic: { accessToken: CLI_TOKEN, expired: false } } });
    fetcher.mockResolvedValue(new Response("nope", { status: 401 }));
    await pollers.start(true);
    expect(store.list()).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ provider: "anthropic", errorKind: "token_error", httpStatus: 401 }));
    expect(log.mock.calls[0][0]).not.toHaveProperty("error");
    pollers.stop();
  });

  it("drops the CLI ring when the CLI signs out and follows Mage once it signs in", async () => {
    const { store, state, pollers } = cliSetup({ cli: { anthropic: { accessToken: CLI_TOKEN, expired: false } } });
    await pollers.start(true);
    const cli = { provider: "anthropic", accountRef: "claude-code" };
    const host = { provider: "anthropic", accountRef: "host" };
    expect(pollers.loginActive(cli)).toBe(true);
    state.cli.anthropic = undefined;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(pollers.loginActive(cli)).toBe(false);
    expect(store.list()).toEqual([]);
    state.cli.anthropic = { accessToken: CLI_TOKEN, expired: false };
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(store.list()).toHaveLength(1);
    // Mage signs in: its host login takes over and the CLI ring goes, even with the CLI signed in.
    state.mage.add("anthropic");
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(pollers.loginActive(host)).toBeUndefined();
    expect(pollers.loginActive(cli)).toBe(false);
    expect(store.list().map((login) => login.accountRef)).toEqual(["host"]);
    pollers.stop();
  });
});

it("refreshes only the requested OAuth provider immediately", async () => {
  const { store, readCredential, fetcher, pollers } = setup();
  readCredential.mockReturnValue({ type: "oauth", access });
  await pollers.refresh("openai-codex");
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(store.list()).toEqual([expect.objectContaining({
    provider: "openai-codex", status: "known", windows: [expect.objectContaining({ usedPercent: 21 })],
  })]);
});


it("shares scheduled polling's in-flight guard and backoff with forced refresh", async () => {
  const { fetcher, pollers } = setup();
  let complete!: (response: Response) => void;
  let entered!: () => void;
  const fetching = new Promise<void>((resolve) => { entered = resolve; });
  fetcher.mockImplementationOnce(() => {
    entered();
    return new Promise((resolve) => { complete = resolve; });
  });
  const start = pollers.start(true);
  try {
    await fetching;
    await pollers.refresh("openai-codex");
    expect(fetcher).toHaveBeenCalledTimes(1);

    complete(new Response(null, { status: 429, headers: { "Retry-After": "60" } }));
    await start;
    await pollers.refresh("openai-codex");
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await pollers.refresh("openai-codex");
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    pollers.stop();
  }
});
