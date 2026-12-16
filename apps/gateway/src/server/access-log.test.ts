import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessLogger, stripAnsi } from "./access-log.js";

const quietPaths = [
  "/api/chat-projects",
  "/api/chat-projects/project-1",
  "/api/skills",
  "/api/skills/skill-1",
  "/d-assets/kit/v1/app.js",
  "/d-assets/styles.css",
  "/api/theme.css",
  "/api/branding/logo",
  "/api/branding/icon",
  "/api/branding/apple-touch-icon",
  "/api/branding/default/icon-192.png",
  "/api/manifest.webmanifest",
];

describe("accessLogger", () => {
  afterEach(() => vi.restoreAllMocks());

  it("suppresses successful polling and health requests", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    app.use("*", accessLogger());
    app.get("/api/agents/sessions", (c) => c.json([]));
    app.get("/api/auth/get-session", (c) => c.json({}));
    app.get("/api/agents/alpha/history", (c) => c.json({}));
    app.get("/health", (c) => c.json({ ok: true }));

    await app.request("/api/agents/sessions");
    await app.request("/api/auth/get-session");
    await app.request("/api/agents/alpha/history");
    await app.request("/health");

    expect(log).not.toHaveBeenCalled();
  });

  it("logs unsuccessful polling requests", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    app.use("*", accessLogger());
    app.get("/api/agents/sessions", (c) => c.json({ error: "nope" }, 401));

    await app.request("/api/agents/sessions");

    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/^--> GET \/api\/agents\/sessions 401 \d+ms$/)
    );
  });

  it.each(["/hooks", "/api/hooks"])("redacts %s URL secrets in access logs", async (prefix) => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.post("*", (c) => c.text("ok"));
    const url = `${prefix}/sales/incoming/sample-log-key?label=sample`;
    await app.request(url, { method: "POST" }, { incoming: { url } });
    expect(log.mock.calls).toEqual([[`--> POST ${prefix}/sales/incoming/[redacted]?label=sample 200 0ms`]]);
  });

  it.each([
    ["/hooks/agent%2Fname", "/hooks"],
    ["/api/hooks/agent%2fname", "/api/hooks"],
    ["/hooks%2Fsales/incoming", "/hooks"],
    ["/d-assets/..%2Fhooks/sales/incoming", "/hooks"],
    ["/%68ooks/sales/incoming", "/hooks"],
    ["/api/%68ooks/sales/incoming", "/api/hooks"],
    ["/hooks%ZZ/fixture-agent/fixture-hook", "/hooks"],
    ["/api/hooks%2/fixture-agent/fixture-hook", "/api/hooks"],
  ])("hides noncanonical webhook targets under %s", async (prefix, namespace) => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    await app.request(`${prefix}/sample-log-key?label=sample`);
    expect(log.mock.calls).toEqual([[`--> GET ${namespace}/[redacted] 404 0ms`]]);
  });

  it.each([
    [String.raw`/hooks\fixture-agent\fixture-hook`, "/hooks"],
    [String.raw`/api/hooks\fixture-agent\fixture-hook`, "/api/hooks"],
    [String.raw`/hooks/fixture-agent\fixture-hook`, "/hooks"],
    ["/api/hooks/fixture-agent%5Cfixture-hook", "/api/hooks"],
    [String.raw`/api\hooks/fixture-agent/fixture-hook`, "/api/hooks"],
    ["/api%5chooks/fixture-agent/fixture-hook", "/api/hooks"],
  ])("hides webhook targets with backslash separators in %s", async (prefix, namespace) => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    const url = `${prefix}/sample-log-key?label=sample`;
    await app.request(url, undefined, { incoming: { url } });
    expect(log.mock.calls).toEqual([[`--> GET ${namespace}/[redacted] 404 0ms`]]);
  });

  it.each([
    ["original", "/hooks/team/../../name/sample-log-key", "/name/sample-log-key", "/hooks"],
    ["routed", "/adapter/path/sample-log-key", "/api/hooks/agent/name/sample-log-key", "/api/hooks"],
  ])("fully redacts when only the %s path is in a webhook namespace", async (_source, original, routed, namespace) => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    await app.request(`${routed}?label=example`, undefined, { incoming: { url: `${original}?label=example` } });
    expect(log.mock.calls).toEqual([[`--> GET ${namespace}/[redacted] 404 0ms`]]);
  });

  it("uses the shared redacted target in a polling error record", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    const path = "/d-assets/..%2Fapi/model-access/oauth/synthetic-attempt";
    app.use("*", accessLogger());

    const response = await app.request(`${path}?x=synthetic-query`);

    expect(response.status).toBe(404);
    expect(log.mock.calls).toEqual([["--> GET /api/model-access/[redacted] 404 0ms"]]);
  });

  it.each(quietPaths)(
    "suppresses fast successful GET %s with a query",
    async (path) => {
      const app = new Hono();
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(Date, "now").mockReturnValue(0);
      app.use("*", accessLogger());
      app.get("*", (c) => c.text("ok"));

      const response = await app.request(`${path}?v=1`);

      expect(response.status).toBe(200);
      expect(log).not.toHaveBeenCalled();
    }
  );

  describe.each(quietPaths)("quiet GET %s", (path) => {
    it.each([302, 404, 500] as const)(
      "logs one completion for status %i",
      async (status) => {
        const app = new Hono();
        const log = vi
          .spyOn(console, "log")
          .mockImplementation(() => undefined);
        vi.spyOn(Date, "now").mockReturnValue(0);
        app.use("*", accessLogger());
        app.get("*", (c) => c.body(null, status));

        const response = await app.request(`${path}?v=1`);

        expect(response.status).toBe(status);
        expect(log.mock.calls).toEqual([[`--> GET ${path} ${status} 0ms`]]);
      }
    );

    it.each([
      [500, false],
      [501, true],
    ] as const)("at %i ms logs: %s", async (elapsed, logs) => {
      const app = new Hono();
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      let now = 0;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      app.use("*", accessLogger());
      app.get("*", (c) => {
        now = elapsed;
        return c.text("ok");
      });

      const response = await app.request(`${path}?v=1`);

      expect(response.status).toBe(200);
      expect(log.mock.calls).toEqual(
        logs ? [[`--> GET ${path} 200 501ms`]] : []
      );
    });

    it.each(["POST", "PUT", "PATCH", "DELETE"])(
      "logs one completion for %s",
      async (method) => {
        const app = new Hono();
        const log = vi
          .spyOn(console, "log")
          .mockImplementation(() => undefined);
        vi.spyOn(Date, "now").mockReturnValue(0);
        app.use("*", accessLogger());
        app.all("*", (c) => c.text("ok"));

        const response = await app.request(path, { method });

        expect(response.status).toBe(200);
        expect(log.mock.calls).toEqual([[`--> ${method} ${path} 200 0ms`]]);
      }
    );
  });

  it("redacts the whole target of a dashboard viewer request", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.all("*", (c) => c.text("ok"));
    const grant = "g".repeat(43);
    const id = "i".repeat(32);

    await app.request(`/api/relay/dashboard-views/${grant}/${id}/?region=emea`);
    await app.request(`/api/relay/dashboard-views/${grant}/${id}/edit`, { method: "POST" });
    await app.request(`/api/relay/dashboard-views/${grant}/current`);

    const text = log.mock.calls.map((call) => String(call[0])).join("\n");
    expect(text).not.toContain(grant);
    expect(text).not.toContain(id);
    expect(text).not.toContain("emea");
    expect(log.mock.calls.map((call) => String(call[0]))).toEqual([
      "--> GET /api/relay/dashboard-views/[redacted] 200 0ms",
      "--> POST /api/relay/dashboard-views/[redacted] 200 0ms",
      "--> GET /api/relay/dashboard-views/[redacted] 200 0ms",
    ]);
  });

  it.each([
    "/api/relay/link/status/{id}",
    "/api/relay/link%2Fstatus%2F{id}",
    "/api/Relay/Link/status/{id}",
    "/api/relay/link/status/{id}?x=1",
  ])("redacts the attempt ID of a link request %s", async (template) => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.all("*", (c) => c.text("ok"));
    const id = "SyntheticAttemptNotReal0123456789abcdefghi";

    await app.request(template.replace("{id}", id));

    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines.join("\n")).not.toContain(id);
    expect(lines).toEqual(["--> GET /api/relay/link/[redacted] 200 0ms"]);
  });

  it.each([
    "/api/auth/gateway-link/requests/{id}",
    "/api/auth/gateway-link/token?verifier={id}",
    "/api/auth/gateway-link/requests/{id}?code={id}&state={id}",
    "/api/auth/gateway%2Dlink/token?verifier={id}",
    "/api/auth%2Fgateway-link%2Frequests%2F{id}",
    "/api/auth/gateway-link%2Frequests%2F{id}",
    "/api/auth/gateway-link%252Frequests%252F{id}",
    "/api/auth/gateway-link%3Fverifier={id}",
    "/API/Auth/Gateway-Link/requests/{id}",
    "/api/auth/gateway-link/requests/{id}%zz",
  ])("redacts the whole target of a remote link request %s", async (template) => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.all("*", (c) => c.text("ok", 404));
    const id = "SyntheticRequestNotReal0123456789abcdefghi";

    await app.request(template.replaceAll("{id}", id));

    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines.join("\n")).not.toContain(id);
    expect(lines).toEqual(["--> GET /api/auth/gateway-link/[redacted] 404 0ms"]);
  });

  it("hides a verifier in the query of any request, and keeps other paths readable", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.all("*", (c) => c.text("ok"));

    await app.request("/api/agents?verifier=SyntheticVerifierNotReal&agent=pom");
    await app.request("/api/auth/gateway-links-extra");

    expect(log.mock.calls.map((call) => String(call[0]))).toEqual([
      "--> GET /api/agents?verifier=[redacted]&agent=pom 200 0ms",
      "--> GET /api/auth/gateway-links-extra 200 0ms",
    ]);
  });

  it.each([
    "/api/relay/dashboard-views%2F{grant}/{id}/",
    "/api/relay/dashboard-views%252F{grant}/{id}/",
    "/api/relay/dashboard%2Dviews/{grant}/{id}/",
    "/api/relay/dashboard%2dviews%2F{grant}/{id}/?x=1",
    "/api/Relay/Dashboard-Views/{grant}/{id}/",
    "/api/relay/dashboard-views/{grant}%zz/{id}/",
    "/api/relay/dashboard-views/%20{grant}/{id}/",
    "/api/relay/dashboard-views/{grant}/{id}/edit%2Fx",
    "/api/relay/dashboard-views/{grant}/{id}/other",
    "/api/relay/dashboard-viewsX/{grant}",
  ])("redacts an encoded, mixed case, or malformed alias %s", async (template) => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.all("*", (c) => c.text("ok"));
    const grant = "SyntheticGrantNotReal0123456789abcdefghijk";
    const id = "i".repeat(32);

    for (const method of ["GET", "POST"]) {
      await app.request(template.replace("{grant}", grant).replace("{id}", id), { method });
    }

    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toContain(grant);
      expect(line).not.toContain(id);
      expect(line).toMatch(/^--> (?:GET|POST) \/api\/relay\/dashboard-views\/\[redacted\] \d{3} \d+ms$/);
    }
  });

  it("does not redact a path outside the viewer namespace", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.all("*", (c) => c.text("ok"));

    await app.request("/api/relay/gateways/ams/api/agents");
    await app.request("/api/relay/oauth/start", { method: "POST" });

    expect(log.mock.calls.map((call) => String(call[0]))).toEqual([
      "--> GET /api/relay/gateways/ams/api/agents 200 0ms",
      "--> POST /api/relay/oauth/start 200 0ms",
    ]);
  });

  it.each([
    "/api/relay/extension-views",
    "/API/Relay/Extension-Views",
    "/api%2Frelay%2Fextension%252Dviews",
    "/api//relay//extension-views",
    "/api/relay/extension-views%zz",
  ])("redacts extension handles and page paths under %s", async (namespace) => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.all("*", (c) => c.text("ok"));

    await app.request(`${namespace}/synthetic-handle/x/interview/private-form/submit?query=synthetic`, { method: "POST" });

    expect(log.mock.calls).toEqual([["--> POST /api/relay/extension-views/[redacted] 200 0ms"]]);
  });

  it.each([
    "/api/agents/sessions/search?q=hello",
    "/api/skills/import-token?v=1",
    "/api/skills/recipients",
    "/api/chat-projects/project-1/files",
    "/api/chat-projects/",
    "/api/chat-projects-extra",
    "/api/skills/skill-1/versions",
    "/api/skills/",
    "/api/skills-extra",
    "/d-assets",
    "/d-assets-extra/app.js",
    "/api/theme.css/extra",
    "/api/branding/logo/extra",
    "/api/branding/icon-extra",
    "/api/branding/default/icon-192.png/extra",
    "/api/manifest.webmanifest/extra",
    "/api/agents/alpha",
    "/api/agents/alpha/extensions",
    "/api/agents/alpha/history/extra",
    "/api/mcp/servers",
    "/api/capabilities",
    "/api/tool-labels",
  ])("keeps GET %s logged", async (path) => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.get("*", (c) => c.text("ok"));

    const response = await app.request(path);

    expect(response.status).toBe(200);
    expect(log.mock.calls).toEqual([[`--> GET ${path} 200 0ms`]]);
  });

  it("logs slow polling requests", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValueOnce(501);
    app.use("*", accessLogger());
    app.get("/api/agents/sessions", (c) => c.json([]));

    await app.request("/api/agents/sessions");

    expect(log).toHaveBeenCalledWith("--> GET /api/agents/sessions 200 501ms");
  });

  it("prints one completion line free of ANSI escapes per normal request", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    app.use("*", accessLogger());
    app.post("/hooks/test", (c) => c.json({ ok: true }));

    await app.request("/hooks/test", { method: "POST" });

    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/^--> POST \/hooks\/\[redacted\] 200 \d+ms$/)
    );
    expect(log.mock.calls.flat().join("")).not.toContain(
      String.fromCharCode(27)
    );
  });

  it("removes ANSI escape codes", () => {
    expect(stripAnsi("--> GET /hooks/test \u001B[32m200\u001B[0m 5ms")).toBe(
      "--> GET /hooks/test 200 5ms"
    );
  });

  it.each([
    [
      "/api/auth/callback/google?state=signin-state&code=signin-code&returnTo=%2Fagents",
      "/api/auth/callback/google?state=[redacted]&code=[redacted]&returnTo=%2Fagents",
    ],
    [
      "/api/oauth/google/callback?state=connector-state&code=connector-code&agent=sales&scope=email%20profile",
      "/api/oauth/google/callback?state=[redacted]&code=[redacted]&agent=sales&scope=email%20profile",
    ],
    [
      "/api/mcp/oauth/callback?code=mcp-code&state=mcp-state&agent=support",
      "/api/mcp/oauth/callback?code=[redacted]&state=[redacted]&agent=support",
    ],
    [
      "/api/oauth/zendesk/callback?code=zendesk-code&state=zendesk-state&returnTo=%2Fagents%3Ftab%3Dconnections",
      "/api/oauth/zendesk/callback?code=[redacted]&state=[redacted]&returnTo=%2Fagents%3Ftab%3Dconnections",
    ],
  ])("redacts OAuth callback credentials in %s", async (target, expected) => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.get("*", (c) => c.text("ok"));

    const response = await app.request(target);

    expect(response.status).toBe(200);
    expect(log.mock.calls).toEqual([[`--> GET ${expected} 200 0ms`]]);
  });

  it("redacts all secret query names on arbitrary routes, regardless of casing or encoding", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.post("/test", (c) => c.text("ok"));

    await app.request(
      "/test?Access_Token=secret-a&refresh_token=secret-b&id_token=secret-c&client_secret=secret-d&password=secret-e&api_key=secret-f&apikey=secret-g&signature=secret-h&sig=secret-i&CODE=secret-j&%63ode=secret-k&STATE=secret-l&token=secret-m",
      { method: "POST" }
    );

    expect(log.mock.calls).toEqual([
      [
        "--> POST /test?Access_Token=[redacted]&refresh_token=[redacted]&id_token=[redacted]&client_secret=[redacted]&password=[redacted]&api_key=[redacted]&apikey=[redacted]&signature=[redacted]&sig=[redacted]&CODE=[redacted]&%63ode=[redacted]&STATE=[redacted]&token=[redacted] 200 0ms",
      ],
    ]);
  });

  it("drops malformed queries without failing or losing the completion line", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.get("/test", (c) => c.text("ok"));

    const response = await app.request(
      "/test?%E0%A4%A=1&code=malformed-secret"
    );

    expect(response.status).toBe(200);
    expect(log.mock.calls).toEqual([["--> GET /test 200 0ms"]]);
  });

  it("preserves non-secret pairs byte-for-byte and redacts every repeated secret value", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(0);
    app.use("*", accessLogger());
    app.get("/test", (c) => c.text("ok"));

    await app.request(
      "/test?codex=public-code&statement=public-state&tag=a%20b&tag=a+b&co+de=public&&flag&code=first=part&code=second&state=&note=x=y?z"
    );

    expect(log.mock.calls).toEqual([
      [
        "--> GET /test?codex=public-code&statement=public-state&tag=a%20b&tag=a+b&co+de=public&&flag&code=[redacted]&code=[redacted]&state=[redacted]&note=x=y?z 200 0ms",
      ],
    ]);
  });

  it.each(["/test", "/test?", "/test?code"])(
    "keeps %s unchanged without throwing",
    async (target) => {
      const app = new Hono();
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(Date, "now").mockReturnValue(0);
      app.use("*", accessLogger());
      app.get("/test", (c) => c.text("ok"));

      const response = await app.request(target);

      expect(response.status).toBe(200);
      expect(log.mock.calls).toEqual([[`--> GET ${target} 200 0ms`]]);
    }
  );

  it("redacts dashboard preview tokens in the completion line", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    app.use("*", accessLogger());
    app.get("/internal/dashboards/:slug/html", (c) => c.html("preview"));

    await app.request(
      "/internal/dashboards/clients.html/html?%74oken=secret-value&token=second-secret&theme=dark&id=7"
    );

    expect(log).toHaveBeenCalledTimes(1);
    for (const [message] of log.mock.calls) {
      expect(message).not.toContain("secret");
      expect(message).toContain(
        "%74oken=[redacted]&token=[redacted]&theme=dark&id=7"
      );
    }
  });
});
