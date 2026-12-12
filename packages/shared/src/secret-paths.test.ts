import { describe, expect, it } from "vitest";
import {
  LINK_NAMESPACE,
  ownsDashboardViewPath,
  ownsExtensionViewPath,
  ownsLinkPath,
  ownsRedactedPath,
  ownsRemoteLinkPath,
  redactedWebhookTarget,
} from "./secret-paths.js";

describe.each(["/hooks", "/api/hooks"])("redactedWebhookTarget under %s", (namespace) => {
  it("preserves labels and the query only on a canonical delivery path when requested", () => {
    const target = `${namespace}/agent/name/sample-key?label=example`;
    expect(redactedWebhookTarget(target, true)).toBe(`${namespace}/agent/name/[redacted]?label=example`);
    expect(redactedWebhookTarget(target)).toBe(`${namespace}/[redacted]`);
  });

  it.each(["/agent%2Fname/sample-key", "/agent%2fname/sample-key", "/agent%252Fname/sample-key", "/agent/%2e%2e/sample-key", "/agent/../sample-key", "/agent//name/sample-key", "/test", ""])(
    "hides the entire noncanonical target %s",
    (suffix) => {
      expect(redactedWebhookTarget(`${namespace}${suffix}?label=example`, true)).toBe(`${namespace}/[redacted]`);
    },
  );

  it.each(["%ZZ", "%2", "%25ZZ"])("hides the entire target at an ambiguous %s boundary", (escape) => {
    const target = `${namespace}${escape}/fixture-agent/fixture-hook/fixture-key?label=example`;
    expect(redactedWebhookTarget(target, true)).toBe(`${namespace}/[redacted]`);
    expect(redactedWebhookTarget(target)).toBe(`${namespace}/[redacted]`);
  });

  it.each([
    String.raw`\agent\name\fixture-key`,
    String.raw`/agent\name/fixture-key`,
    "%5cagent/name/fixture-key",
    "%5Cagent/name/fixture-key",
    "/agent%5cname/fixture-key",
    "/agent%5Cname/fixture-key",
  ])("hides the entire target with ambiguous backslash separators in %s", (suffix) => {
    const target = `${namespace}${suffix}?label=example`;
    expect(redactedWebhookTarget(target, true)).toBe(`${namespace}/[redacted]`);
    expect(redactedWebhookTarget(target)).toBe(`${namespace}/[redacted]`);
  });

  it("matches a namespace with encoded separators", () => {
    expect(redactedWebhookTarget(`${namespace.replaceAll("/", "%2F")}%2Fagent/name/sample-key`, true)).toBe(`${namespace}/[redacted]`);
  });
});

describe("webhook namespace normalization", () => {
  it.each([
    [String.raw`/api\hooks`, "/api/hooks"],
    ["/api%5chooks", "/api/hooks"],
    ["/api%255chooks", "/api/hooks"],
    [String.raw`/api/foo/..\hooks`, "/api/hooks"],
    [String.raw`\hooks`, "/hooks"],
    [String.raw`/api\hooks%ZZ`, "/api/hooks"],
    ["/api/ho\to\rk\ns", "/api/hooks"],
    ["/api/ho%09oks", "/api/hooks"],
  ])("fully redacts %s", (prefix, namespace) => {
    const target = `${prefix}/agent/name/fixture-key?token=1`;
    expect(redactedWebhookTarget(target)).toBe(`${namespace}/[redacted]`);
    expect(redactedWebhookTarget(target, true)).toBe(`${namespace}/[redacted]`);
  });

  it.each(["/api//../hooks", "//localhost/api/hooks"])("agrees with WHATWG path resolution for %s", (prefix) => {
    const target = `${prefix}/agent/name/fixture-key?token=1`;
    expect(new URL(target, "http://localhost").pathname).toBe("/api/hooks/agent/name/fixture-key");
    expect(redactedWebhookTarget(target, true)).toBe("/api/hooks/[redacted]");
  });

  it("leaves a similarly named non-webhook namespace alone", () => {
    expect(redactedWebhookTarget(String.raw`/api\hooksettings/agent`)).toBeUndefined();
  });
});

describe("ownsRemoteLinkPath", () => {
  it.each([
    "/api/auth/gateway-link",
    "/api/auth/gateway-link/requests/abc",
    "/api/auth/gateway-link/token",
    "/API/AUTH/Gateway-Link/token",
    "/api/auth/gateway%2Dlink/token",
    "/api/auth%2Fgateway-link%2Ftoken",
    "/api/auth/gateway-link%252Ftoken",
    "/api/auth/gateway-link%3Fverifier=x",
    "/api/auth/./gateway-link/token",
    "/api/auth/x/../gateway-link/token",
    "/api//auth//gateway-link//token",
    "/api/auth/gateway-link/token%zz",
  ])("owns %s", (path) => {
    expect(ownsRemoteLinkPath(path)).toBe(true);
  });

  it.each(["/", "/api/auth/get-session", "/api/auth/gateway-links", "/api/auth/gateway-linkage/x", "/api/relay/link/start", "/api/auth/x/../get-session"])(
    "does not own %s",
    (path) => {
      expect(ownsRemoteLinkPath(path)).toBe(false);
    }
  );

  it("leaves the local link namespace to its own test", () => {
    expect(ownsLinkPath("/api/relay/link/status/abc")).toBe(true);
    expect(ownsLinkPath("/api/auth/gateway-link/token")).toBe(false);
  });
});

describe("ownsDashboardViewPath", () => {
  it.each([
    "/api/relay/dashboard-views",
    "/api/relay/dashboard-views/abc/shell",
    "/API/Relay/Dashboard-Views/abc",
    "/api/relay/dashboard%2Dviews/abc",
    "/api%2Frelay%2Fdashboard-views%2Fabc",
    "/api/relay/dashboard%252Dviews/abc",
    "/api/relay/dashboard-views/abc%zz",
  ])("owns %s", (path) => {
    expect(ownsDashboardViewPath(path)).toBe(true);
  });

  it.each(["/", "/api/relay/gateways", "/api/relay/link/start", "/api/dashboards"])("does not own %s", (path) => {
    expect(ownsDashboardViewPath(path)).toBe(false);
  });
});

describe("ownsExtensionViewPath", () => {
  it.each([
    "/api/relay/extension-views",
    "/api/relay/extension-views/abc/x/interview/form",
    "/API/Relay/Extension-Views/abc",
    "/api%2Frelay%2Fextension%252Dviews%2Fabc",
    "/api//relay/./extension-views/abc",
    "/api/relay/extension-views%zz/abc",
  ])("owns %s", (path) => {
    expect(ownsExtensionViewPath(path)).toBe(true);
  });

  it.each(["/api/relay/gateways", "/api/relay/dashboard-views", "/api/relay/link/start", "/x/interview/form"])("leaves %s alone", (path) => {
    expect(ownsExtensionViewPath(path)).toBe(false);
  });
});

describe("link namespace tests", () => {
  it("keeps strict routing apart from broad redaction", () => {
    // Routing never sees these spellings as the namespace, but a log must still hide them.
    for (const path of ["/api/relay/./link/status/abc", "/api//relay//link/status/abc", "/api/relay/x/../link/status/abc"]) {
      expect(ownsLinkPath(path)).toBe(false);
      expect(ownsRedactedPath(path, LINK_NAMESPACE)).toBe(true);
    }
    expect(ownsRedactedPath("/api/relay/linkage", LINK_NAMESPACE)).toBe(false);
    expect(ownsRedactedPath("/api/relay/link", LINK_NAMESPACE)).toBe(true);
  });
});
