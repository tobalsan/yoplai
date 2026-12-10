import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { webhooksExtension } from "@yoplai/extension-webhooks";
import { Hono } from "hono";
import { beforeAll, expect, it } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

beforeAll(async () => {
  await import("./index.js");
  await import("../config/index.js");
  await import("../extensions/registry.js");
  await import("../durable/faux.js");
});

const sign = (body: string, secret: string) => `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;

it("lets an agent create a signed webhook in chat that answers only after a person turns it on, with no restart", async () => {
  const { bindExtensionContext } = await import("../extensions/context.js");
  const gateway = await startDurableTestGateway({
    extraYaml: "toolDeferral: { enabled: false }",
    fixtureExtensions: [webhooksExtension],
    // Start the extension the way the gateway does, with its bound host context.
    async startChannels(ctx) {
      await webhooksExtension.start(bindExtensionContext(ctx, webhooksExtension));
      return () => webhooksExtension.stop();
    },
  });
  try {
    gateway.script(
      { tool: "webhooks_create", args: { name: "github-push", prompt: "Summarise $WEBHOOK_PAYLOAD", signingSecret: "whsec-chat-test" } },
      "Created it; please turn it on.",
    );
    expect((await gateway.send("local", "Set up a GitHub push webhook.", { clientSendId: "create-hook" })).status).toBe(202);
    await gateway.waitForIdle("local");
    const toolResult = (await gateway.history("local", "?view=full")).messages
      .find((message: { role: string; toolName?: string }) => message.role === "toolResult" && message.toolName === "webhooks_create") as { content: { text: string }[] } | undefined;
    const result = JSON.parse(toolResult!.content[0].text) as { ok: boolean; webhook: { url: string; enabled: boolean; pendingApproval: boolean } };
    expect(result).toMatchObject({ ok: true, webhook: { enabled: false, pendingApproval: true } });
    expect(toolResult!.content[0].text).not.toContain("whsec-chat-test");

    const yaml = await fs.readFile(path.join(gateway.home, "agents", "pilot", "agent.yaml"), "utf8");
    expect(yaml).toContain("signingSecret: $env:WEBHOOK_GITHUB_PUSH_SIGNING_SECRET");
    expect(yaml).not.toContain("whsec-chat-test");

    const hookPath = new URL(result.webhook.url).pathname;
    const body = JSON.stringify({ ref: "refs/heads/main" });
    // The harness serves /api only; mount the extension's public /hooks routes as the gateway does.
    const hooks = new Hono();
    webhooksExtension.registerRoutes(hooks);
    const post = (signature: string) => hooks.request(hookPath, {
      method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body,
    });
    expect((await post(sign(body, "whsec-chat-test"))).status).toBe(404);

    const approved = await gateway.request("local", "/api/agents/pilot/webhooks/github-push", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }),
    });
    expect(await approved.json()).toMatchObject({ enabled: true, pendingApproval: false });
    expect((await post(sign(body, "wrong-secret"))).status).toBe(401);
    expect((await post(sign(body, "whsec-chat-test"))).status).toBeLessThan(300);
  } finally {
    await gateway.close();
  }
});
