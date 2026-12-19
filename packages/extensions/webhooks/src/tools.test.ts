import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentConfig, ExtensionAgentToolContext, ExtensionContext, GatewayConfig } from "@mage/shared";
import { webhooksExtension } from "./index.js";

const agent = { id: "sales", name: "Sales", workspace: "/tmp/fixture-sales", model: { provider: "test", model: "test" }, queueMode: "queue" } as AgentConfig;
const singleUser: GatewayConfig = { version: 3, agents: [agent] } as GatewayConfig;
const multiUser: GatewayConfig = { ...singleUser, extensions: { multiUser: { enabled: true, sessionSecret: "test-session-secret" } } } as GatewayConfig;
const created = { name: "github-push", enabled: false, pendingApproval: true, url: "https://hooks.example.com/hooks/sales/github-push/0f0f", hasSigningSecret: true };

async function start(manage: ExtensionContext["manageAgentWebhooks"], config = singleUser) {
  await webhooksExtension.start({
    getConfig: () => config,
    getAgents: () => [],
    getDataDir: () => "/tmp",
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    manageAgentWebhooks: manage,
  } as unknown as ExtensionContext);
}

function tool(name: string, config = singleUser) {
  const found = (webhooksExtension.getAgentTools!(agent, { config }) as { name: string; execute: (args: unknown, context: ExtensionAgentToolContext) => Promise<unknown> }[])
    .find((candidate) => candidate.name === name);
  if (!found) throw new Error(`missing ${name}`);
  return found;
}

const webChat = (overrides: Partial<ExtensionAgentToolContext> = {}): ExtensionAgentToolContext => ({
  agent, config: singleUser, sessionId: "main", run: { source: "web", sender: { kind: "web" }, background: false }, ...overrides,
});

describe("webhooks agent tools", () => {
  afterEach(async () => {
    await webhooksExtension.stop();
  });

  it("offers list, create, update, delete and rotate_secret unless webhooks are turned off", () => {
    expect((webhooksExtension.getAgentTools!(agent, { config: singleUser }) as { name: string }[]).map(({ name }) => name))
      .toEqual(["webhooks.list", "webhooks.create", "webhooks.update", "webhooks.delete", "webhooks.rotate_secret"]);
    expect(webhooksExtension.getAgentTools!(agent, { config: { ...singleUser, extensions: { webhooks: { enabled: false } } } as GatewayConfig })).toEqual([]);
  });

  it("creates through the host as the requesting user and returns the URL with the approval note", async () => {
    const manage = vi.fn(async () => created);
    await start(manage);
    const result = await tool("webhooks.create").execute({ name: "github-push", prompt: "Summarise $WEBHOOK_PAYLOAD", signingSecret: "whsec-arg" }, webChat({ userId: "alice" }));
    expect(manage).toHaveBeenCalledWith("sales", { userId: "alice", conversation: undefined, source: "web" }, { action: "create", input: { name: "github-push", prompt: "Summarise $WEBHOOK_PAYLOAD", signingSecret: "whsec-arg" } });
    expect(result).toMatchObject({ ok: true, webhook: { url: created.url, enabled: false, pendingApproval: true } });
    expect((result as { note: string }).note).toMatch(/Webhooks page/);
    expect(JSON.stringify(result)).not.toContain("whsec-arg");
  });

  it("passes update, delete and rotate to the host by name, and reports host errors", async () => {
    const manage = vi.fn(async (_agent: string, _actor: unknown, request: { action: string }) => {
      if (request.action === "delete") throw new Error("Webhook not found");
      return created;
    });
    await start(manage as never);
    expect(await tool("webhooks.update").execute({ name: "github-push", verification: null, signingSecret: "" }, webChat())).toMatchObject({ ok: true });
    expect(manage).toHaveBeenLastCalledWith("sales", { userId: undefined, conversation: undefined, source: "web" }, { action: "update", name: "github-push", patch: { verification: null, signingSecret: "" } });
    expect(await tool("webhooks.rotate_secret").execute({ name: "github-push" }, webChat())).toMatchObject({ ok: true, webhook: { url: created.url } });
    expect(await tool("webhooks.delete").execute({ name: "gone" }, webChat())).toEqual({ ok: false, error: "Webhook not found" });
  });

  it("passes a legacy Slack turn to the host with its surface and no conversation", async () => {
    const manage = vi.fn(async () => created);
    await start(manage);
    const input = { name: "github-push", prompt: "Summarise the push" };
    const context = webChat({ userId: "alice", run: { source: "slack", sender: { kind: "slack" } } });
    expect(await tool("webhooks.create").execute(input, context)).toMatchObject({ ok: true });
    expect(manage).toHaveBeenCalledWith("sales", { userId: "alice", source: "slack", conversation: undefined }, { action: "create", input });
  });

  it("refuses runs no person started", async () => {
    const manage = vi.fn(async () => []);
    await start(manage);
    const refused = [
      webChat({ run: { source: "webhook" } }),
      webChat({ run: { source: "scheduler", sender: { kind: "scheduler" } } }),
      webChat({ run: { source: "heartbeat" } }),
      webChat({ run: { source: "web", sender: { kind: "web" }, background: true } }),
      webChat({ run: { source: "web", sender: { kind: "agent" } } }),
      webChat({ sessionId: "compact:main" }),
      webChat({ run: { source: "web", sender: { kind: "web" }, background: false, nonHumanInput: true } }),
      webChat({ run: undefined }),
    ];
    for (const context of refused) {
      expect(await tool("webhooks.list").execute({}, context)).toMatchObject({ ok: false });
    }
    expect(manage).not.toHaveBeenCalled();
    expect(await tool("webhooks.list").execute({}, webChat())).toEqual({ ok: true, webhooks: [] });
    expect(await tool("webhooks.list").execute({}, webChat({ run: { source: "telegram", sender: { kind: "telegram" } } }))).toEqual({ ok: true, webhooks: [] });
  });

  it("needs a signed-in user in multi-user mode", async () => {
    const manage = vi.fn(async () => []);
    await start(manage, multiUser);
    expect(await tool("webhooks.list", multiUser).execute({}, webChat({ config: multiUser }))).toMatchObject({ ok: false });
    expect(await tool("webhooks.list", multiUser).execute({}, webChat({ config: multiUser, userId: "alice" }))).toEqual({ ok: true, webhooks: [] });
  });
});
