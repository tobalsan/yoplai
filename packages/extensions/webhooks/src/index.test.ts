import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentConfigSchema, type ExtensionContext } from "@yoplai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getGatewayBaseUrl, saveWebhookSecrets, webhooksExtension } from "./index.js";

function context(config: unknown): ExtensionContext {
  return {
    getConfig: () => config,
  } as ExtensionContext;
}

describe("webhooks extension", () => {
  const originalDev = process.env.YOPLAI_DEV;
  const originalGatewayPort = process.env.YOPLAI_GATEWAY_PORT;

  afterEach(() => {
    if (originalDev === undefined) delete process.env.YOPLAI_DEV;
    else process.env.YOPLAI_DEV = originalDev;
    if (originalGatewayPort === undefined) delete process.env.YOPLAI_GATEWAY_PORT;
    else process.env.YOPLAI_GATEWAY_PORT = originalGatewayPort;
  });

  it("redacts webhook URLs at startup and after rotation", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "webhook-start-"));
    const info = vi.fn();
    const agent = AgentConfigSchema.parse({
      id: "sales", name: "Sales", workspace: dataDir, model: { model: "default" },
      webhooks: { incoming: { prompt: "Handle sample" } },
    });
    try {
      saveWebhookSecrets(dataDir, { "sales:incoming": "sample-startup-key" });
      await webhooksExtension.start({
        ...context({ server: { baseUrl: "https://example.test" } }),
        getDataDir: () => dataDir, getAgents: () => [agent],
        logger: { info, warn: vi.fn(), error: vi.fn() },
      });
      saveWebhookSecrets(dataDir, { "sales:incoming": "sample-rotated-key" });
      await webhooksExtension.onConfigReload?.();
      const line = "[webhooks] sales/incoming -> https://example.test/hooks/sales/incoming/[redacted]";
      expect(info.mock.calls).toEqual([[line], [line]]);
    } finally {
      await webhooksExtension.stop?.();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("prefers configured server baseUrl even in dev", () => {
    process.env.YOPLAI_DEV = "1";
    process.env.YOPLAI_GATEWAY_PORT = "4003";

    expect(
      getGatewayBaseUrl(
        context({
          server: { baseUrl: "http://localhost:3003" },
          gateway: { host: "0.0.0.0", port: 4000 },
        })
      )
    ).toBe("http://localhost:3003");
  });

  it("falls back to the dev gateway URL in dev without server baseUrl", () => {
    process.env.YOPLAI_DEV = "1";
    process.env.YOPLAI_GATEWAY_PORT = "4003";

    expect(
      getGatewayBaseUrl(context({ gateway: { host: "0.0.0.0", port: 4000 } }))
    ).toBe("http://127.0.0.1:4003");
  });

  it("falls back to gateway host and port outside dev without server baseUrl", () => {
    delete process.env.YOPLAI_DEV;
    delete process.env.YOPLAI_GATEWAY_PORT;

    expect(
      getGatewayBaseUrl(context({ gateway: { host: "10.0.0.5", port: 4003 } }))
    ).toBe("http://10.0.0.5:4003");
  });

  it("uses configured server baseUrl outside dev", () => {
    delete process.env.YOPLAI_DEV;
    delete process.env.YOPLAI_GATEWAY_PORT;

    expect(
      getGatewayBaseUrl(
        context({
          server: { baseUrl: "https://example.test/" },
          gateway: { port: 4003 },
        })
      )
    ).toBe("https://example.test");
  });
});
