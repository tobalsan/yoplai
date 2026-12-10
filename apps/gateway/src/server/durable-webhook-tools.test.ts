import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { webhooksExtension } from "@yoplai/extension-webhooks";
import { Hono } from "hono";
import { beforeAll, expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

beforeAll(async () => {
  await import("./index.js");
  await import("../config/index.js");
  await import("../extensions/registry.js");
  await import("../durable/faux.js");
});

const sign = (body: string, secret: string) => `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;

it("lets an agent create, list, update, rotate and delete a webhook in chat; it answers only after a person turns it on, with no restart", async () => {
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
    // An accepted call starts a webhook run; answer it before the next chat turn reuses the model.
    gateway.script("Noted the push.");
    const callsBefore = gateway.callCount();
    expect((await post(sign(body, "whsec-chat-test"))).status).toBeLessThan(300);
    await vi.waitFor(() => expect(gateway.callCount()).toBeGreaterThan(callsBefore));

    const chatTool = async (tool: string, args: Record<string, string>, clientSendId: string) => {
      gateway.script({ tool, args }, "Done.");
      expect((await gateway.send("local", `Please run ${tool}.`, { clientSendId })).status).toBe(202);
      await gateway.waitForIdle("local");
      const results = (await gateway.history("local", "?view=full")).messages
        .filter((message: { role: string; toolName?: string }) => message.role === "toolResult" && message.toolName === tool) as { content: { text: string }[] }[];
      const text = results.at(-1)!.content[0].text;
      expect(text).not.toContain("whsec-chat-test");
      return JSON.parse(text) as { ok: boolean; error?: string; webhooks?: { name: string; url: string; prompt?: string }[]; webhook?: { url: string; prompt?: string; enabled: boolean } };
    };

    const listed = await chatTool("webhooks_list", {}, "list-hooks");
    expect(listed).toMatchObject({ ok: true, webhooks: [{ name: "github-push", url: result.webhook.url, prompt: "Summarise $WEBHOOK_PAYLOAD", hasSigningSecret: true }] });

    const updated = await chatTool("webhooks_update", { name: "github-push", prompt: "Post a summary of $WEBHOOK_PAYLOAD" }, "update-hook");
    expect(updated).toMatchObject({ ok: true, webhook: { prompt: "Post a summary of $WEBHOOK_PAYLOAD", enabled: true, url: result.webhook.url } });
    expect(await fs.readFile(path.join(gateway.home, "agents", "pilot", "agent.yaml"), "utf8")).toContain("Post a summary of $WEBHOOK_PAYLOAD");

    const rotated = await chatTool("webhooks_rotate_secret", { name: "github-push" }, "rotate-hook");
    expect(rotated.ok).toBe(true);
    const newPath = new URL(rotated.webhook!.url).pathname;
    expect(newPath).not.toBe(hookPath);
    expect((await post(sign(body, "whsec-chat-test"))).status).toBe(401);
    const postTo = (pathname: string) => hooks.request(pathname, {
      method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sign(body, "whsec-chat-test") }, body,
    });
    gateway.script("Noted the push.");
    const callsBeforeNewUrl = gateway.callCount();
    expect((await postTo(newPath)).status).toBeLessThan(300);
    await vi.waitFor(() => expect(gateway.callCount()).toBeGreaterThan(callsBeforeNewUrl));

    expect(await chatTool("webhooks_delete", { name: "github-push" }, "delete-hook")).toEqual({ ok: true });
    expect((await postTo(newPath)).status).toBe(404);
    const after = await fs.readFile(path.join(gateway.home, "agents", "pilot", "agent.yaml"), "utf8");
    expect(after).not.toContain("github-push");
    expect(await chatTool("webhooks_list", {}, "list-after-delete")).toEqual({ ok: true, webhooks: [] });
  } finally {
    await gateway.close();
  }
});
