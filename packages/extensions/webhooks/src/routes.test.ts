import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentConfig,
  ExtensionContext,
  RunAgentParams,
  RunAgentResult,
  WebhookConfig,
} from "@mage/shared";
import { AgentConfigSchema, AgentSandboxConfigSchema, GatewayConfigSchema } from "@mage/shared";
import { ScriptExecutionError } from "@mage/shared/node/script";
import {
  clearWebhooksRuntime,
  registerWebhookRoutes,
  setWebhooksRuntime,
} from "./routes.js";
import { getWebhookSecretsPath, loadWebhookSecrets, saveWebhookSecrets } from "./secrets.js";
import { webhooksExtension } from "./index.js";
import { getWebhookCallStore } from "./calls.js";

function createContext(params: {
  agent?: AgentConfig;
  dataDir?: string;
  onEmit?: (event: string, payload: unknown) => void;
  onRunAgent?: (params: RunAgentParams) => Promise<RunAgentResult>;
  multiUser?: boolean;
}): ExtensionContext {
  return {
    getConfig: () =>
      GatewayConfigSchema.parse({
        agents: params.agent ? [params.agent] : [],
        extensions: params.multiUser ? {
          multiUser: { enabled: true, emailAndPassword: { enabled: true }, sessionSecret: "test-session-secret" },
        } : {},
      }),
    getDataDir: () => params.dataDir ?? "/tmp",
    reloadConfig: () => undefined,
    getAgent: (id) => (params.agent?.id === id ? params.agent : undefined),
    getAgents: () => (params.agent ? [params.agent] : []),
    isAgentActive: (id) => params.agent?.id === id,
    isAgentStreaming: () => false,
    resolveWorkspaceDir: (agent) => agent.workspace,
    runAgent:
      params.onRunAgent ??
      (async () => ({
        payloads: [],
        meta: { durationMs: 0, sessionId: "session" },
      })),
    getSubagentTemplates: () => [],
    resolveSessionId: async () => undefined,
    getSessionEntry: async () => undefined,
    hasSession: async () => false,
    resetSession: async () => {},
    ensureSession: async () => ({ sessionId: "session", updatedAt: 0 }),
    clearSessionEntry: async () => undefined,
    restoreSessionUpdatedAt: () => undefined,
    deleteSession: () => undefined,
    invalidateHistoryCache: async () => undefined,
    getSessionHistory: async () => [],
    registerDeliverySink: () => () => undefined,
    getDeliverySink: () => undefined,
    registerUserNotifier: () => () => undefined,
    getUserNotifiers: () => new Map(),
    subscribe: () => () => undefined,
    emit: (event, payload) => params.onEmit?.(event, payload),
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };
}

function createApp(): Hono {
  const app = new Hono();
  registerWebhookRoutes(app);
  return app;
}

async function getStatus(app: Hono, url: string): Promise<number> {
  return (await app.fetch(new Request(url))).status;
}

function sign(
  payload: string,
  secret: string,
  encoding: "hex" | "base64" = "hex"
): string {
  return crypto.createHmac("sha256", secret).update(payload).digest(encoding);
}

describe("webhook prompt frontmatter", () => {
  const workspaces: string[] = [];

  afterEach(() => {
    clearWebhooksRuntime();
    for (const workspace of workspaces.splice(0)) {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  function fixture(
    prompt: string,
    files: Record<string, string> = {},
    webhook: Partial<WebhookConfig> = {},
    multiUser = false
  ) {
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "mage-webhook-gate-")
    );
    workspaces.push(workspace);
    fs.writeFileSync(path.join(workspace, "hook.md"), prompt);
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(workspace, name), content);
    }
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace,
      model: { model: "default" },
      webhooks: { notion: { prompt: "hook.md", ...webhook } },
    });
    const runAgent = vi.fn(
      async (_params: RunAgentParams): Promise<RunAgentResult> => ({
        payloads: [],
        meta: { durationMs: 0, sessionId: "s1" },
      })
    );
    const ctx = createContext({ agent, onRunAgent: runAgent, multiUser });
    const emit = vi.fn();
    ctx.emit = emit;
    const info = vi.fn();
    const warn = vi.fn();
    const error = vi.fn();
    ctx.logger.info = info;
    ctx.logger.warn = warn;
    ctx.logger.error = error;
    const abortRun = vi.fn<NonNullable<ExtensionContext["abortRun"]>>()
      .mockResolvedValue(false);
    ctx.abortRun = abortRun;
    setWebhooksRuntime({ ctx, secrets: { "sales:notion": "secret" } });
    const app = createApp();
    const request = (payload = "{}") =>
      app.fetch(
        new Request("http://localhost/hooks/sales/notion/secret", {
          method: "POST",
          body: payload,
          headers: { "content-type": "application/json" },
        })
      );
    return { workspace, agent, app, request, ctx, runAgent, abortRun, info, warn, error, emit };
  }

  it("strips frontmatter and forwards model and reasoning without an auth override", async () => {
    const hook = fixture(
      "---\nmodel: { provider: anthropic, model: claude-haiku-4-5 }\nreasoning: low\n---\nHandle $WEBHOOK_PAYLOAD"
    );
    const response = await hook.request('{"ticket":123}');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      requestId: expect.any(String),
    });
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    const params = hook.runAgent.mock.calls[0]![0];
    expect(params.message).toBe('Handle {"ticket":123}');
    expect(params.model).toEqual({
      provider: "anthropic",
      model: "claude-haiku-4-5",
    });
    expect(params.thinkLevel).toBe("low");
    expect(params).not.toHaveProperty("mode");
    expect(params).not.toHaveProperty("auth");
    expect(params).not.toHaveProperty("userId");
  });

  it("runs with the saved owner's credentials in owner mode", async () => {
    const hook = fixture("Handle event", {}, {
      credentialMode: "owner", ownerUserId: "user-alice",
    }, true);
    expect((await hook.request()).status).toBe(200);
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.runAgent.mock.calls[0]![0].userId).toBe("user-alice");
  });

  it("rejects owner mode without an owner before starting a run", async () => {
    const hook = fixture("Handle event", {}, { credentialMode: "owner" }, true);
    const response = await hook.request();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Webhook owner is missing; assign an owner before running it",
    });
    expect(hook.runAgent).not.toHaveBeenCalled();
    expect(hook.error).toHaveBeenCalledWith(
      "[webhooks] sales/notion: Webhook owner is missing; assign an owner before running it"
    );
  });

  it.each(["", "$env:WEBHOOK_UNSET_TEST_KEY"])("rejects empty or unresolved signing secrets (%s)", async (signingSecret) => {
    const hook = fixture("Handle sample", {}, { signingSecret });
    expect((await hook.request()).status).toBe(401);
    expect(hook.runAgent).not.toHaveBeenCalled();
  });

  it("logs the setup field without the URL key or unrelated payload fields", async () => {
    const hook = fixture("Handle sample", {}, { verification: { location: "payload", fieldName: "check" } });
    const response = await hook.request(JSON.stringify({ check: "fixture-check", request: "/hooks/sales/notion/secret", note: "fixture-other-field" }));
    expect(response.status).toBe(200);
    expect(hook.info.mock.calls).toEqual([['[webhooks] sales/notion verification request: "fixture-check"']]);
    expect(hook.runAgent).not.toHaveBeenCalled();
  });

  it("rejects a hand-edited owner setting in single-user mode", async () => {
    const hook = fixture("Handle event", {}, {
      credentialMode: "owner", ownerUserId: "user-alice",
    });
    const response = await hook.request();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Owner credentials require multi-user mode" });
    expect(hook.runAgent).not.toHaveBeenCalled();
  });

  it.each([
    ["reasonning: low", "reasonning"],
    ["model: [broken", "flow collection"],
    ["model: { provider: anthropic, model: '' }", "model"],
    ["model: { provider: anthropic, model: haiku, mode: oauth }", "mode"],
    ["script: ''", "script"],
    ["scriptTimeoutMs: 0", "scriptTimeoutMs"],
    ["reasoning: extreme", "reasoning"],
    ["null", "Expected object"],
  ])(
    "rejects invalid frontmatter %s and logs the prompt file",
    async (frontmatter, problem) => {
      const hook = fixture(`---\n${frontmatter}\n---\nHandle alert`);
      const response = await hook.request();
      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(hook.error).toHaveBeenCalledOnce());
      expect(hook.error.mock.calls[0]![0]).toContain("hook.md");
      expect(hook.error.mock.calls[0]![0]).toContain(problem);
      expect(hook.runAgent).not.toHaveBeenCalled();
    }
  );

  it("skips the agent and tracing when a real gate declines the request", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle alert", {
      "gate.sh": "echo '{\"wakeAgent\":false}'\n",
    });
    const response = await hook.request();
    expect(await response.json()).toEqual({
      ok: true,
      requestId: expect.any(String),
    });
    await vi.waitFor(() =>
      expect(hook.info).toHaveBeenCalledWith(
        "[webhooks] sales/notion gate: skipped"
      )
    );
    expect(hook.info).toHaveBeenCalledOnce();
    expect(hook.runAgent).not.toHaveBeenCalled();
    expect(hook.error).not.toHaveBeenCalled();
    expect(hook.emit).not.toHaveBeenCalled();
  });

  it("delivers the webhook payload and metadata to the sandbox runner", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle alert");
    hook.agent.sandbox = AgentSandboxConfigSchema.parse({ enabled: true });
    hook.ctx.runAgentScript = async ({ agentId, stdin, owner, env }) => {
      const wakeAgent = agentId !== "sales" || owner !== "webhooks" ||
        stdin !== '{"ticket":42}' || env?.WEBHOOK_NAME !== "notion" ||
        Object.keys(env).some((name) => !name.startsWith("WEBHOOK_"));
      const finalStdoutLine = JSON.stringify({ wakeAgent });
      return { stdout: `${finalStdoutLine}\n`, stderr: "", finalStdoutLine };
    };

    expect((await hook.request('{"ticket":42}')).status).toBe(200);
    await vi.waitFor(() => expect(hook.info).toHaveBeenCalledWith("[webhooks] sales/notion gate: skipped"));
    expect(hook.runAgent).not.toHaveBeenCalled();
  });

  it("rejects a sandbox gate under a shadowed path without waking the agent", async () => {
    const hook = fixture("---\nscript: mounted/gate.sh\n---\nHandle alert");
    hook.agent.sandbox = AgentSandboxConfigSchema.parse({ enabled: true, mounts: [{ host: hook.workspace, container: "/workspace/mounted" }] });
    const runScript = vi.fn();
    hook.ctx.runAgentScript = runScript;

    await hook.request();
    await vi.waitFor(() => expect(hook.error.mock.calls[0]?.[0]).toContain("shadowed workspace path"));
    expect(hook.error.mock.calls[0]?.[0]).toContain("hook.md");
    expect(runScript).not.toHaveBeenCalled();
    expect(hook.runAgent).not.toHaveBeenCalled();
  });

  it("logs a sandbox start failure and still wakes the agent", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle alert", { "gate.sh": "exit 49\n" });
    hook.agent.sandbox = AgentSandboxConfigSchema.parse({ enabled: true });
    hook.ctx.runAgentScript = async () => {
      throw new ScriptExecutionError("Sandbox script container start failed", "spawn", "fixture start error");
    };

    await hook.request();
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.error).toHaveBeenCalledWith("[webhooks] sales/notion gate: spawn", "Sandbox script container start failed", {
      reason: "spawn", stderrTail: "fixture start error",
    });
  });

  it("submits team scope and uses the legacy session when Durable declines", async () => {
    const hook = fixture("Body=$WEBHOOK_PAYLOAD URL=$WEBHOOK_ORIGIN_URL", {}, { credentialMode: "team" }, true);
    const submit = vi.fn<NonNullable<ExtensionContext["submitWebhookInput"]>>().mockResolvedValue({ status: "not_durable" });
    hook.ctx.submitWebhookInput = submit;
    expect((await hook.request("inventory")).status).toBe(200);
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      team: true, agentId: "sales", name: "notion", text: "Body=inventory URL=http://localhost/hooks/sales/notion",
    }));
    expect(submit.mock.calls[0]?.[0].owner).toBeUndefined();
    expect(hook.runAgent).toHaveBeenCalledWith(expect.objectContaining({
      message: "Body=inventory URL=http://localhost/hooks/sales/notion/[redacted]",
    }));
  });

  it("keeps failed Durable admissions out of legacy trace events", async () => {
    const hook = fixture("Body=$WEBHOOK_PAYLOAD URL=$WEBHOOK_ORIGIN_URL", {}, { langfuseTracing: true });
    hook.ctx.submitWebhookInput = vi.fn(async () => { throw new Error("admission unavailable"); });
    const response = await hook.request("private payload");
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(hook.error).toHaveBeenCalledWith(
      "[webhooks] sales/notion Durable admission failed", expect.any(Error),
    ));
    expect(hook.runAgent).not.toHaveBeenCalled();
    expect(hook.emit).not.toHaveBeenCalled();
  });

  it("reuses the gate scope while retaining fresh request ids and gate env", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nContext=$WEBHOOK_GATE_CONTEXT", {
      "gate.sh": `printf '{"sessionScope":" external:42 ","context":"%s"}\\n' "$WEBHOOK_REQUEST_ID"\n`,
    });
    const first = await (await hook.request()).json() as { ok: boolean; requestId: string };
    const second = await (await hook.request()).json() as { ok: boolean; requestId: string };
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledTimes(2));
    expect(first).toEqual({ ok: true, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(second).toEqual({ ok: true, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(first.requestId).not.toBe(second.requestId);
    expect(hook.runAgent.mock.calls.map(([params]) => params.sessionKey)).toEqual([
      "webhook:sales:notion: external:42 ",
      "webhook:sales:notion: external:42 ",
    ]);
    expect(hook.runAgent.mock.calls.map(([params]) => params.message)).toEqual(
      expect.arrayContaining([`Context="${first.requestId}"`, `Context="${second.requestId}"`])
    );
    expect(hook.abortRun).not.toHaveBeenCalled();
  });

  it("waits for only the scoped abort before waking in the same session", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle stop", {
      "gate.sh": 'echo \'{"sessionScope":"conversation-42","abort":true,"context":{"signal":"stop"}}\'\n',
    });
    let finishAbort!: (stopped: boolean) => void;
    hook.abortRun.mockReturnValue(new Promise((resolve) => { finishAbort = resolve; }));
    const response = await hook.request();
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(hook.abortRun).toHaveBeenCalledOnce());
    expect(hook.abortRun).toHaveBeenCalledWith("sales", "webhook:sales:notion:conversation-42");
    expect(hook.runAgent).not.toHaveBeenCalled();
    finishAbort(true);
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.runAgent.mock.calls[0]![0]).toMatchObject({
      sessionKey: "webhook:sales:notion:conversation-42",
      message: 'Handle stop\n\nGate context:\n{"signal":"stop"}',
    });
    expect(hook.info).toHaveBeenCalledOnce();
    expect(hook.info).toHaveBeenCalledWith("[webhooks] sales/notion gate: abort", {
      agentId: "sales", webhookName: "notion", sessionScope: "conversation-42", stopped: true,
    });
  });

  it("aborts the owner's scoped session before waking in owner mode", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle stop", {
      "gate.sh": 'echo \'{"sessionScope":"conversation-42","abort":true}\'\n',
    }, { credentialMode: "owner", ownerUserId: "user-alice" }, true);
    expect((await hook.request()).status).toBe(200);
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.abortRun.mock.calls).toEqual([
      ["sales", "webhook:sales:notion:conversation-42", "user-alice"],
    ]);
    expect(hook.runAgent.mock.calls[0]![0]).toMatchObject({
      userId: "user-alice", sessionKey: "webhook:sales:notion:conversation-42",
    });
  });

  it("aborts silently before honoring a skipped wake", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle stop", {
      "gate.sh": 'echo \'{"sessionScope":"conversation-42","abort":true,"wakeAgent":false}\'\n',
    });
    hook.abortRun.mockResolvedValue(true);
    await hook.request();
    await vi.waitFor(() => expect(hook.info).toHaveBeenCalledWith("[webhooks] sales/notion gate: skipped"));
    expect(hook.abortRun.mock.calls).toEqual([["sales", "webhook:sales:notion:conversation-42"]]);
    expect(hook.runAgent).not.toHaveBeenCalled();
    expect(hook.emit).not.toHaveBeenCalled();
    expect(hook.info.mock.calls).toEqual([
      ["[webhooks] sales/notion gate: abort", {
        agentId: "sales", webhookName: "notion", sessionScope: "conversation-42", stopped: true,
      }],
      ["[webhooks] sales/notion gate: skipped"],
    ]);
  });

  it("still wakes when the scoped abort finds no active run", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle stop", {
      "gate.sh": 'echo \'{"sessionScope":"conversation-42","abort":true}\'\n',
    });
    await hook.request();
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.abortRun.mock.calls).toEqual([["sales", "webhook:sales:notion:conversation-42"]]);
    expect(hook.runAgent.mock.calls[0]![0].sessionKey).toBe("webhook:sales:notion:conversation-42");
    expect(hook.info).toHaveBeenCalledWith("[webhooks] sales/notion gate: abort", {
      agentId: "sales", webhookName: "notion", sessionScope: "conversation-42", stopped: false,
    });
  });

  it.each(["missing", "rejected"])("logs a %s abort method and still wakes in scope", async (failure) => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle stop", {
      "gate.sh": 'echo \'{"sessionScope":"conversation-42","abort":true}\'\n',
    });
    if (failure === "missing") delete hook.ctx.abortRun;
    else hook.abortRun.mockRejectedValue(new Error("stop failed"));
    await hook.request();
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.runAgent.mock.calls[0]![0].sessionKey).toBe("webhook:sales:notion:conversation-42");
    if (failure === "missing") {
      expect(hook.warn).toHaveBeenCalledWith("[webhooks] sales/notion gate: abortRun unavailable");
    } else {
      expect(hook.error).toHaveBeenCalledWith("[webhooks] sales/notion gate: abort failed", "stop failed");
    }
  });

  it.each([undefined, null, 42, false, "", " \t\n"])(
    "uses the request id and ignores abort for invalid scope %j",
    async (sessionScope) => {
      const hook = fixture("---\nscript: gate.sh\n---\nHandle alert", {
        "gate.sh": `echo '${JSON.stringify({ sessionScope, abort: true })}'\n`,
      });
      const { requestId } = await (await hook.request()).json() as { requestId: string };
      await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
      expect(hook.runAgent.mock.calls[0]![0].sessionKey).toBe(`webhook:sales:notion:${requestId}`);
      expect(hook.abortRun).not.toHaveBeenCalled();
    }
  );

  it("isolates the same scope across webhook names and agents", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle stop", {
      "gate.sh": 'echo \'{"sessionScope":"conversation-42","abort":true}\'\n',
    });
    hook.agent.webhooks!.github = { ...hook.agent.webhooks!.notion! };
    const support = AgentConfigSchema.parse({ ...hook.agent, id: "support", name: "Support" });
    hook.ctx.getAgent = (id) => [hook.agent, support].find((agent) => agent.id === id);
    hook.ctx.isAgentActive = () => true;
    setWebhooksRuntime({ ctx: hook.ctx, secrets: {
      "sales:notion": "secret", "sales:github": "secret", "support:notion": "secret",
    } });
    await hook.request();
    await hook.app.fetch(new Request("http://localhost/hooks/sales/github/secret", { method: "POST", body: "{}" }));
    await hook.app.fetch(new Request("http://localhost/hooks/support/notion/secret", { method: "POST", body: "{}" }));
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledTimes(3));
    expect(hook.runAgent.mock.calls.map(([params]) => params.sessionKey).sort()).toEqual([
      "webhook:sales:github:conversation-42",
      "webhook:sales:notion:conversation-42",
      "webhook:support:notion:conversation-42",
    ]);
    expect(hook.abortRun.mock.calls.sort()).toEqual([
      ["sales", "webhook:sales:github:conversation-42"],
      ["sales", "webhook:sales:notion:conversation-42"],
      ["support", "webhook:support:notion:conversation-42"],
    ]);
  });

  it.each([
    ["crash", 'echo \'{"sessionScope":"conversation-42","abort":true}\'\nexit 3\n'],
    ["timeout", 'echo \'{"sessionScope":"conversation-42","abort":true}\'\nsleep 10\n'],
    ["non-JSON", 'echo \'{"sessionScope":"conversation-42","abort":true}\'\necho invalid\n'],
  ])("keeps the per-request session and never aborts after a gate %s", async (_reason, script) => {
    const hook = fixture("---\nscript: gate.sh\nscriptTimeoutMs: 30\n---\nHandle alert", { "gate.sh": script });
    const { requestId } = await (await hook.request()).json() as { requestId: string };
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.runAgent.mock.calls[0]![0].sessionKey).toBe(`webhook:sales:notion:${requestId}`);
    expect(hook.abortRun).not.toHaveBeenCalled();
  });

  it("uses the scoped session for failed-run lookup and trace events", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle alert", {
      "gate.sh": 'echo \'{"sessionScope":"conversation-42"}\'\n',
    });
    hook.agent.webhooks!.notion!.langfuseTracing = true;
    hook.runAgent.mockRejectedValue(new Error("agent failed"));
    const getSessionEntry = vi.fn<ExtensionContext["getSessionEntry"]>()
      .mockResolvedValue({ sessionId: "scoped-session", updatedAt: 0 });
    hook.ctx.getSessionEntry = getSessionEntry;
    await hook.request();
    await vi.waitFor(() => expect(hook.emit).toHaveBeenCalledWith("agent.stream", expect.objectContaining({ type: "error" })));
    expect(getSessionEntry.mock.calls).toEqual([["sales", "webhook:sales:notion:conversation-42"]]);
    for (const [, event] of hook.emit.mock.calls) {
      expect(event).toMatchObject({ sessionId: "scoped-session", sessionKey: "webhook:sales:notion:conversation-42" });
    }
  });

  it("looks up the owner's session and visibly traces denied agent access", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nHandle alert", {
      "gate.sh": 'echo \'{"sessionScope":"conversation-42"}\'\n',
    }, { credentialMode: "owner", ownerUserId: "user-alice" }, true);
    const denial = new Error("Agent access denied");
    hook.runAgent.mockRejectedValue(denial);
    const getSessionEntry = vi.fn<ExtensionContext["getSessionEntry"]>()
      .mockResolvedValue({ sessionId: "owner-session", updatedAt: 0 });
    hook.ctx.getSessionEntry = getSessionEntry;
    expect((await hook.request()).status).toBe(200);
    await vi.waitFor(() => expect(hook.emit).toHaveBeenCalledWith("agent.stream", expect.objectContaining({
      type: "error", message: "Agent access denied", sessionId: "owner-session",
    })));
    expect(getSessionEntry.mock.calls).toEqual([
      ["sales", "webhook:sales:notion:conversation-42", "user-alice"],
    ]);
    expect(hook.error).toHaveBeenCalledWith("[webhooks] sales/notion failed", denial);
  });

  it("passes body and metadata to the gate and interpolates its structured context once", async () => {
    const hook = fixture(
      "---\nscript: gate.sh\n---\nPayload=$WEBHOOK_PAYLOAD\nContext=$WEBHOOK_GATE_CONTEXT",
      {
        "gate.sh": `node -e '
let body = "";
process.stdin.on("data", chunk => body += chunk);
process.stdin.on("end", () => console.log(JSON.stringify({wakeAgent: true, context: {
  body, agent: process.env.WEBHOOK_AGENT_ID, name: process.env.WEBHOOK_NAME,
  requestId: process.env.WEBHOOK_REQUEST_ID, origin: process.env.WEBHOOK_ORIGIN_URL,
  headers: JSON.parse(process.env.WEBHOOK_HEADERS), cwd: process.cwd()
}})));
'\n`,
      }
    );
    const response = await hook.request('{"event":"$WEBHOOK_GATE_CONTEXT"}');
    const { requestId } = (await response.json()) as { requestId: string };
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    const message = hook.runAgent.mock.calls[0]![0].message;
    expect(message.split("\n")[0]).toBe(
      'Payload={"event":"$WEBHOOK_GATE_CONTEXT"}'
    );
    expect(JSON.parse(message.split("\nContext=")[1]!)).toEqual({
      body: '{"event":"$WEBHOOK_GATE_CONTEXT"}',
      agent: "sales",
      name: "notion",
      requestId,
      origin: "http://localhost/hooks/sales/notion/[redacted]",
      headers: { "content-type": "application/json" },
      cwd: fs.realpathSync(hook.workspace),
    });
    expect(hook.error).not.toHaveBeenCalled();
  });

  it("appends context when only the payload contains the context variable", async () => {
    const hook = fixture("---\nscript: gate.sh\n---\nBODY=$WEBHOOK_PAYLOAD", {
      "gate.sh": 'echo \'{"wakeAgent":true,"context":{"known":true}}\'\n',
    });
    await hook.request("$WEBHOOK_GATE_CONTEXT");
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.runAgent.mock.calls[0]![0].message).toBe(
      'BODY=$WEBHOOK_GATE_CONTEXT\n\nGate context:\n{"known":true}'
    );
  });

  it("fails open on a nonzero gate exit and logs its reason and stderr tail", async () => {
    const hook = fixture(
      "---\nscript: gate.sh\n---\nBODY=$WEBHOOK_PAYLOAD CONTEXT=$WEBHOOK_GATE_CONTEXT",
      {
        "gate.sh":
          'echo \'{"wakeAgent":false,"context":{"ignored":true}}\'\necho \'gate crashed\' >&2\nexit 3\n',
      }
    );
    const response = await hook.request('{"urgent":true}');
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.runAgent.mock.calls[0]![0].message).toBe(
      'BODY={"urgent":true} CONTEXT='
    );
    expect(hook.error).toHaveBeenCalledOnce();
    expect(hook.error).toHaveBeenCalledWith(
      "[webhooks] sales/notion gate: exit",
      "script failed (exit 3)",
      expect.objectContaining({ reason: "exit", stderrTail: "gate crashed" })
    );
  });

  it.each(["../gate.sh", "/tmp/gate.sh"])(
    "rejects workspace-escaping script %s without waking the agent",
    async (script) => {
      const hook = fixture(`---\nscript: ${script}\n---\nHandle alert`);
      await hook.request();
      await vi.waitFor(() => expect(hook.error).toHaveBeenCalledOnce());
      expect(hook.error.mock.calls[0]![0]).toContain("hook.md");
      expect(hook.error.mock.calls[0]![0]).toContain("script path");
      expect(hook.runAgent).not.toHaveBeenCalled();
    }
  );

  it("rejects a gate symlink outside the workspace without waking the agent", async () => {
    const outside = fs.mkdtempSync(
      path.join(os.tmpdir(), "mage-outside-gate-")
    );
    workspaces.push(outside);
    fs.writeFileSync(
      path.join(outside, "gate.sh"),
      "echo '{\"wakeAgent\":true}'\n"
    );
    const hook = fixture("---\nscript: gate.sh\n---\nHandle alert");
    fs.symlinkSync(
      path.join(outside, "gate.sh"),
      path.join(hook.workspace, "gate.sh")
    );
    await hook.request();
    await vi.waitFor(() => expect(hook.error).toHaveBeenCalledOnce());
    expect(hook.error.mock.calls[0]![0]).toContain("hook.md");
    expect(hook.error.mock.calls[0]![0]).toContain(
      "script path escapes workspace"
    );
    expect(hook.runAgent).not.toHaveBeenCalled();
  });

  it.each([
    ["timeout", "echo slow >&2\nsleep 10\n", "gate.sh", 30],
    ["spawn", undefined, "missing.sh", 30000],
    ["spawn", "echo not-executable\n", "gate.py", 30000],
    ["signal", "echo interrupted >&2\nkill -TERM $$\n", "gate.sh", 30000],
  ])(
    "fails open for a %s gate failure",
    async (reason, scriptBody, script, timeout) => {
      const hook = fixture(
        `---\nscript: ${script}\nscriptTimeoutMs: ${timeout}\n---\nHandle alert`,
        scriptBody === undefined ? {} : { [script]: scriptBody }
      );
      const response = await hook.request();
      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
      expect(hook.error).toHaveBeenCalledOnce();
      expect(hook.error.mock.calls[0]![0]).toBe(
        `[webhooks] sales/notion gate: ${reason}`
      );
      expect(hook.error.mock.calls[0]![2]).toMatchObject({
        reason,
        stderrTail: expect.any(String),
      });
      expect(hook.runAgent.mock.calls[0]![0].message).toBe("Handle alert");
    }
  );

  it.each(["echo not-json\n", "true\n", "echo '{\"wakeAgent\":true}'\n"])(
    "wakes without context for a successful gate %s",
    async (script) => {
      const hook = fixture(
        "---\nscript: gate.sh\n---\nContext=$WEBHOOK_GATE_CONTEXT",
        { "gate.sh": script }
      );
      await hook.request();
      await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
      expect(hook.runAgent.mock.calls[0]![0].message).toBe("Context=");
      expect(hook.error).not.toHaveBeenCalled();
    }
  );

  it("keeps GET query payloads as gate stdin", async () => {
    const hook = fixture(
      "---\nscript: gate.sh\n---\nContext=$WEBHOOK_GATE_CONTEXT",
      {
        "gate.sh": 'body=$(cat)\nprintf \'{"context":"%s"}\\n\' "$body"\n',
      }
    );
    await hook.app.fetch(
      new Request(
        "http://localhost/hooks/sales/notion/secret?label=hello%20world&n=2"
      )
    );
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.runAgent.mock.calls[0]![0].message).toBe(
      'Context="label=hello+world&n=2"'
    );
  });

  it("keeps files without frontmatter unchanged and empties missing gate context", async () => {
    const hook = fixture("BODY=$WEBHOOK_PAYLOAD CONTEXT=$WEBHOOK_GATE_CONTEXT");
    await hook.request('{"keep":true}');
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.runAgent.mock.calls[0]![0].message).toBe(
      'BODY={"keep":true} CONTEXT='
    );
    expect(hook.runAgent.mock.calls[0]![0]).not.toHaveProperty("model");
    expect(hook.runAgent.mock.calls[0]![0]).not.toHaveProperty("thinkLevel");
  });

  it("keeps frontmatter-looking inline prompts literal", async () => {
    const hook = fixture("unused");
    hook.agent.webhooks!.notion!.prompt =
      "---\nmodel: { provider: anthropic, model: cheap }\n---\nBODY=$WEBHOOK_PAYLOAD";
    await hook.request("alert");
    await vi.waitFor(() => expect(hook.runAgent).toHaveBeenCalledOnce());
    expect(hook.runAgent.mock.calls[0]![0].message).toBe(
      "---\nmodel: { provider: anthropic, model: cheap }\n---\nBODY=alert"
    );
    expect(hook.runAgent.mock.calls[0]![0]).not.toHaveProperty("model");
  });
});

describe("webhook routes", () => {
  afterEach(() => {
    clearWebhooksRuntime();
  });

  it("returns 401 for missing or invalid secrets", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: { notion: { prompt: "hello", langfuseTracing: true } },
    });
    setWebhooksRuntime({
      ctx: createContext({ agent }),
      secrets: { "sales:notion": "secret" },
    });
    const app = createApp();

    expect(await getStatus(app, "http://localhost/hooks/sales/notion")).toBe(
      401
    );
    expect(
      await getStatus(app, "http://localhost/hooks/sales/notion/wrong")
    ).toBe(401);
  });

  it("reloads rotated secrets from disk at request time", async () => {
    const dataDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mage-webhook-routes-")
    );
    saveWebhookSecrets(dataDir, { "sales:notion": "old-secret" });
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: { notion: { prompt: "hello", langfuseTracing: true } },
    });
    setWebhooksRuntime({
      ctx: createContext({ agent, dataDir }),
      secrets: { "sales:notion": "old-secret" },
    });
    const app = createApp();

    expect(
      await getStatus(app, "http://localhost/hooks/sales/notion/old-secret")
    ).toBe(200);

    const filePath = getWebhookSecretsPath(dataDir);
    fs.writeFileSync(
      filePath,
      `${JSON.stringify({ "sales:notion": "new-secret" }, null, 2)}\n`,
      "utf8"
    );
    fs.chmodSync(filePath, 0o600);
    const nextMtime = new Date(Date.now() + 1000);
    fs.utimesSync(filePath, nextMtime, nextMtime);

    expect(
      await getStatus(app, "http://localhost/hooks/sales/notion/old-secret")
    ).toBe(401);
    expect(
      await getStatus(app, "http://localhost/hooks/sales/notion/new-secret")
    ).toBe(200);
  });

  it("returns 404 for unknown agents or webhook names", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: { notion: { prompt: "hello", langfuseTracing: true } },
    });
    setWebhooksRuntime({
      ctx: createContext({ agent }),
      secrets: { "sales:notion": "secret" },
    });
    const app = createApp();

    expect(
      await getStatus(app, "http://localhost/hooks/support/notion/secret")
    ).toBe(404);
    expect(
      await getStatus(app, "http://localhost/hooks/sales/github/secret")
    ).toBe(404);
  });

  it("returns 404 for inherited object names, before checking the secret", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {},
    });
    setWebhooksRuntime({
      ctx: createContext({ agent }),
      secrets: { "sales:constructor": "secret" },
    });
    const app = createApp();

    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(
        await getStatus(app, `http://localhost/hooks/sales/${name}/secret`)
      ).toBe(404);
    }
  });

  it("returns 404 and starts no run for a disabled webhook, even with the right secret", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt: "hello",
          enabled: false,
          verification: { location: "header", fieldName: "x-verification" },
        },
      },
    });
    const onRunAgent = vi.fn(async () => ({
      payloads: [],
      meta: { durationMs: 0, sessionId: "s1" },
    }));
    setWebhooksRuntime({
      ctx: createContext({ agent, onRunAgent }),
      secrets: { "sales:notion": "secret" },
    });
    const response = await createApp().fetch(
      new Request("http://localhost/hooks/sales/notion/secret", {
        method: "POST",
        body: "{}",
      })
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Webhook not found" });
    expect(onRunAgent).not.toHaveBeenCalled();
  });

  it("accepts a valid webhook and runs the agent asynchronously", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt:
            "URL=$WEBHOOK_ORIGIN_URL HEADERS=$WEBHOOK_HEADERS BODY=$WEBHOOK_PAYLOAD",
          langfuseTracing: true,
        },
      },
    });

    let captured: RunAgentParams | undefined;
    let resolveRun: () => void = () => undefined;
    const runPromise = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async (params) => {
          captured = params;
          resolveRun();
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:notion": "secret" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret", {
        method: "POST",
        body: '{"ticket":123}',
        headers: { "content-type": "application/json" },
      })
    );

    expect(response.status).toBe(200);
    await runPromise;
    expect(captured?.agentId).toBe("sales");
    expect(captured?.sessionKey).toMatch(
      /^webhook:sales:notion:[0-9a-f-]{36}$/
    );
    expect(captured?.source).toBe("webhook");
    expect(captured?.trace).toMatchObject({
      enabled: true,
      name: "mage:webhook:sales",
      surface: "webhook",
      metadata: {
        webhookName: "notion",
        agentId: "sales",
        sourceUrl: "http://localhost/hooks/sales/notion/[redacted]",
        requestPayload: '{"ticket":123}',
      },
    });
    expect(captured?.message).toContain(
      "URL=http://localhost/hooks/sales/notion/[redacted]"
    );
    expect(captured?.message).toContain(
      'HEADERS={"content-type":"application/json"}'
    );
    expect(captured?.message).toContain('BODY={"ticket":123}');
  });

  it.each(["team", "owner"] as const)("returns verification success for a matching payload field in %s mode", async (credentialMode) => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt: "hello",
          signingSecret: "secret",
          credentialMode,
          verification: {
            location: "payload",
            fieldName: "verification_token",
          },
        },
      },
    });
    let called = false;
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async () => {
          called = true;
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:notion": "secret-token" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret-token", {
        method: "POST",
        body: '{"verification_token":"abc123"}',
        headers: { "content-type": "application/json" },
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, verification: true });
    expect(called).toBe(false);
  });

  it.each(["team", "owner"] as const)("returns verification success for a matching header field in %s mode", async (credentialMode) => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt: "hello",
          signingSecret: "secret",
          credentialMode,
          verification: {
            location: "header",
            fieldName: "X-Webhook-Verify",
          },
        },
      },
    });
    let called = false;
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async () => {
          called = true;
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:notion": "secret-token" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret-token", {
        method: "POST",
        body: "{}",
        headers: { "x-webhook-verify": "abc123" },
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, verification: true });
    expect(called).toBe(false);
  });

  it("runs the agent when verification config does not match", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt: "BODY=$WEBHOOK_PAYLOAD",
          verification: {
            location: "payload",
            fieldName: "verification_token",
          },
        },
      },
    });
    let captured: RunAgentParams | undefined;
    let resolveRun: () => void = () => undefined;
    const runPromise = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async (params) => {
          captured = params;
          resolveRun();
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:notion": "secret-token" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret-token", {
        method: "POST",
        body: '{"event":"page.updated"}',
      })
    );

    expect(response.status).toBe(200);
    await runPromise;
    expect(captured?.message).toBe('BODY={"event":"page.updated"}');
  });

  it("runs the agent normally without verification config", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt: "BODY=$WEBHOOK_PAYLOAD",
        },
      },
    });
    let captured: RunAgentParams | undefined;
    let resolveRun: () => void = () => undefined;
    const runPromise = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async (params) => {
          captured = params;
          resolveRun();
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:notion": "secret-token" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret-token", {
        method: "POST",
        body: '{"verification_token":"abc123"}',
      })
    );

    expect(response.status).toBe(200);
    await runPromise;
    expect(captured?.message).toBe('BODY={"verification_token":"abc123"}');
  });

  it("passes a disabled trace context when langfuse tracing is off", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt: "hello",
          langfuseTracing: false,
        },
      },
    });

    let captured: RunAgentParams | undefined;
    let resolveRun: () => void = () => undefined;
    const runPromise = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async (params) => {
          captured = params;
          resolveRun();
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:notion": "secret" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret", {
        method: "POST",
        body: "{}",
      })
    );

    expect(response.status).toBe(200);
    await runPromise;
    expect(captured?.trace?.enabled).toBe(false);
  });

  it("rejects known webhook signatures that fail verification", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        github: {
          prompt: "hello",
          signingSecret: "secret",
        },
      },
    });
    let called = false;
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async () => {
          called = true;
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:github": "secret-token" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/github/secret-token", {
        method: "POST",
        body: "{}",
        headers: { "x-hub-signature-256": "sha256=bad" },
      })
    );

    expect(response.status).toBe(401);
    expect(called).toBe(false);
  });

  it("accepts a known webhook with a valid signature", async () => {
    const payload = '{"action":"opened"}';
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        github: {
          prompt: "BODY=$WEBHOOK_PAYLOAD",
          signingSecret: "secret",
        },
      },
    });
    let captured: RunAgentParams | undefined;
    let resolveRun: () => void = () => undefined;
    const runPromise = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async (params) => {
          captured = params;
          resolveRun();
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:github": "secret-token" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/github/secret-token", {
        method: "POST",
        body: payload,
        headers: {
          "x-hub-signature-256": `sha256=${sign(payload, "secret")}`,
        },
      })
    );

    expect(response.status).toBe(200);
    await runPromise;
    expect(captured?.message).toBe(`BODY=${payload}`);
  });

  it("treats Notion GET challenge params as a normal webhook when verification is absent", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: { notion: { prompt: "BODY=$WEBHOOK_PAYLOAD" } },
    });
    let captured: RunAgentParams | undefined;
    let resolveRun: () => void = () => undefined;
    const runPromise = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async (params) => {
          captured = params;
          resolveRun();
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:notion": "secret" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret?challenge=abc123")
    );

    expect(response.status).toBe(200);
    await runPromise;
    expect(captured?.message).toBe("BODY=challenge=abc123");
  });

  it("treats Zendesk GET challenge params as a normal webhook when verification is absent", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: { zendesk: { prompt: "BODY=$WEBHOOK_PAYLOAD" } },
    });
    let captured: RunAgentParams | undefined;
    let resolveRun: () => void = () => undefined;
    const runPromise = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async (params) => {
          captured = params;
          resolveRun();
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:zendesk": "secret" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request(
        "http://localhost/hooks/sales/zendesk/secret?challenge=abc123"
      )
    );

    expect(response.status).toBe(200);
    await runPromise;
    expect(captured?.message).toBe("BODY=challenge=abc123");
  });

  it("returns 413 when the payload exceeds the configured limit", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt: "BODY=$WEBHOOK_PAYLOAD",
          maxPayloadSize: 4,
        },
      },
    });

    let ran = false;
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async () => {
          ran = true;
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:notion": "secret" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret", {
        method: "POST",
        body: "12345",
        headers: { "content-length": "3" },
      })
    );

    expect(response.status).toBe(413);
    expect(ran).toBe(false);
  });

  it("stops reading streamed bodies once the payload limit is exceeded", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt: "BODY=$WEBHOOK_PAYLOAD",
          maxPayloadSize: 4,
        },
      },
    });

    let ran = false;
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onRunAgent: async () => {
          ran = true;
          return { payloads: [], meta: { durationMs: 0, sessionId: "s1" } };
        },
      }),
      secrets: { "sales:notion": "secret" },
    });
    const app = createApp();
    const encoder = new TextEncoder();
    let pullCount = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        if (pullCount === 1) {
          controller.enqueue(encoder.encode("12"));
          return;
        }
        if (pullCount === 2) {
          controller.enqueue(encoder.encode("345"));
          return;
        }
        throw new Error("read past payload cap");
      },
    });

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit)
    );

    expect(response.status).toBe(413);
    expect(pullCount).toBe(2);
    expect(ran).toBe(false);
  });

  it("emits a traceable error event when async agent execution fails", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt: "BODY=$WEBHOOK_PAYLOAD",
          langfuseTracing: true,
        },
      },
    });

    const events: Array<{ event: string; payload: unknown }> = [];
    let resolveError: () => void = () => undefined;
    const errorEvent = new Promise<void>((resolve) => {
      resolveError = resolve;
    });
    setWebhooksRuntime({
      ctx: createContext({
        agent,
        onEmit: (event, payload) => {
          events.push({ event, payload });
          if (
            event === "agent.stream" &&
            (payload as { type?: string }).type === "error"
          ) {
            resolveError();
          }
        },
        onRunAgent: async () => {
          throw new Error("agent failed");
        },
      }),
      secrets: { "sales:notion": "secret" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret", {
        method: "POST",
        body: "{}",
      })
    );

    expect(response.status).toBe(200);
    await errorEvent;
    const emitted = events.find(
      (entry) =>
        entry.event === "agent.stream" &&
        (entry.payload as { type?: string }).type === "error"
    )?.payload as {
      message?: string;
      agentId?: string;
      sessionKey?: string;
      source?: string;
      trace?: { surface?: string; metadata?: Record<string, unknown> };
    };
    expect(emitted).toMatchObject({
      message: "agent failed",
      agentId: "sales",
      source: "webhook",
      trace: {
        surface: "webhook",
        metadata: {
          webhookName: "notion",
          requestPayload: "{}",
        },
      },
    });
    expect(emitted.sessionKey).toMatch(/^webhook:sales:notion:[0-9a-f-]{36}$/);
  });

  it("returns 413 from content-length before reading the body", async () => {
    const agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
      webhooks: {
        notion: {
          prompt: "BODY=$WEBHOOK_PAYLOAD",
          maxPayloadSize: 4,
        },
      },
    });

    setWebhooksRuntime({
      ctx: createContext({ agent }),
      secrets: { "sales:notion": "secret" },
    });
    const app = createApp();

    const response = await app.fetch(
      new Request("http://localhost/hooks/sales/notion/secret", {
        method: "POST",
        body: "1",
        headers: { "content-length": "5" },
      })
    );

    expect(response.status).toBe(413);
  });
});

describe("webhooks extension lifecycle", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await webhooksExtension.stop?.();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mage-webhook-life-"));
    dirs.push(dataDir);
    let agent = AgentConfigSchema.parse({
      id: "sales",
      name: "Sales",
      workspace: "/tmp",
      model: { model: "claude" },
    });
    const info = vi.fn();
    const ctx: ExtensionContext = {
      ...createContext({ agent, dataDir }),
      getAgent: (id) => (agent.id === id ? agent : undefined),
      getAgents: () => [agent],
      logger: { info, warn: () => undefined, error: () => undefined },
    };
    return {
      ctx,
      dataDir,
      info,
      addWebhook() {
        agent = AgentConfigSchema.parse({ ...agent, webhooks: { notion: { prompt: "hello" } } });
      },
    };
  }

  it("starts with no webhooks without reading a broken secret file", async () => {
    const { ctx, dataDir } = setup();
    const filePath = getWebhookSecretsPath(dataDir);
    fs.writeFileSync(filePath, "{ not json", "utf8");

    await expect(webhooksExtension.start(ctx)).resolves.toBeUndefined();

    expect(fs.readFileSync(filePath, "utf8")).toBe("{ not json");
    expect(await getStatus(createApp(), "http://localhost/hooks/sales/notion/secret")).toBe(404);
  });

  it("writes no secret file when it starts with no webhooks", async () => {
    const { ctx, dataDir } = setup();

    await webhooksExtension.start(ctx);
    await webhooksExtension.onConfigReload?.();

    expect(fs.existsSync(getWebhookSecretsPath(dataDir))).toBe(false);
  });

  it("gives a webhook added after start its secret on config reload, ready to accept", async () => {
    const { ctx, dataDir, info, addWebhook } = setup();
    await webhooksExtension.start(ctx);

    addWebhook();
    await webhooksExtension.onConfigReload?.();

    const secret = loadWebhookSecrets(dataDir)["sales:notion"];
    expect(secret).toMatch(/\S{16,}/);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("/hooks/sales/notion/[redacted]"));
    const response = await createApp().fetch(
      new Request(`http://localhost/hooks/sales/notion/${secret}`, { method: "POST", body: "{}" })
    );
    expect(response.status).toBe(200);

    info.mockClear();
    await webhooksExtension.onConfigReload?.();
    expect(info).not.toHaveBeenCalled();
  });
});

it.each(["done", "stopped", "failed"] as const)("records running before settling a legacy delivery as %s", async (outcome) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "webhook-route-calls-"));
  const agent = AgentConfigSchema.parse({
    id: "pif", name: "Pif", workspace: dataDir,
    model: { model: "default" }, webhooks: { build: { prompt: "Review this build" } },
  });
  let finishRun!: () => void;
  const run = new Promise<RunAgentResult>((resolve, reject) => {
    finishRun = () => {
      if (outcome === "failed") reject(new Error("Fixture delivery failed"));
      else resolve({ payloads: [], meta: { durationMs: 1, sessionId: "test", aborted: outcome === "stopped" } });
    };
  });
  const ctx = createContext({ agent, dataDir, onRunAgent: () => run });
  saveWebhookSecrets(dataDir, { "pif:build": "test-key" });
  try {
    await webhooksExtension.start(ctx);
    const response = await createApp().request("http://localhost/hooks/pif/build/test-key", { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, requestId: expect.any(String) });
    const read = () => getWebhookCallStore(dataDir)?.readCall("pif", "build");
    expect(read()).toEqual({ at: expect.any(String), outcome: "running" });
    finishRun();
    await vi.waitFor(() => expect(read()).toEqual({ at: expect.any(String), outcome }));
  } finally {
    await webhooksExtension.stop?.();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

it.each([
  { label: "wrong URL", key: "wrong", status: 401 },
  { label: "disabled", config: { enabled: false }, status: 404 },
  { label: "setup check", config: { verification: { location: "header", fieldName: "x-setup" } }, status: 200 },
  { label: "oversize setup check", config: { maxPayloadSize: 1, verification: { location: "header", fieldName: "x-setup" } }, status: 413 },
  { label: "bad signature", config: { signingSecret: "fixture-signing-value" }, status: 401, reason: "bad_signature" },
  { label: "oversize", config: { maxPayloadSize: 1 }, status: 413, reason: "too_large" },
  { label: "oversize with an invalid verification header name", config: { maxPayloadSize: 1, verification: { location: "header", fieldName: "bad name" } }, status: 413, reason: "too_large" },
  { label: "owner missing", config: { credentialMode: "owner" }, status: 409, reason: "owner_missing" },
  { label: "owner outside multi-user mode", config: { credentialMode: "owner", ownerUserId: "alice" }, status: 409, reason: "owner_needs_multi_user" },
])("records only refusals after URL validation for $label", async ({ key, config, status, reason }) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "webhook-refusals-"));
  const agent = AgentConfigSchema.parse({
    id: "pif", name: "Pif", workspace: dataDir,
    model: { model: "default" }, webhooks: { build: { prompt: "Review this build", ...config } },
  });
  const ctx = createContext({ agent, dataDir });
  const run = vi.spyOn(ctx, "runAgent");
  saveWebhookSecrets(dataDir, { "pif:build": "test-key" });
  try {
    await webhooksExtension.start(ctx);
    const response = await createApp().request(`http://localhost/hooks/pif/build/${key ?? "test-key"}`, {
      method: "POST", body: "{}", headers: { "x-setup": "fixture" },
    });
    expect(response.status).toBe(status);
    if (status === 200) expect(await response.json()).toEqual({ ok: true, verification: true });
    const call = getWebhookCallStore(dataDir)?.readCall("pif", "build");
    expect(call).toEqual(reason ? { at: expect.any(String), outcome: "refused", reason } : undefined);
    expect(run).not.toHaveBeenCalled();
  } finally {
    await webhooksExtension.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

it("marks a duplicate Durable delivery as skipped", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "webhook-duplicate-"));
  const agent = AgentConfigSchema.parse({
    id: "pif", name: "Pif", workspace: dataDir,
    model: { model: "default" }, webhooks: { build: { prompt: "Review this build" } },
  });
  const ctx = createContext({ agent, dataDir });
  ctx.submitWebhookInput = async () => ({ status: "admitted", duplicate: true });
  const run = vi.spyOn(ctx, "runAgent");
  saveWebhookSecrets(dataDir, { "pif:build": "test-key" });
  try {
    await webhooksExtension.start(ctx);
    expect((await createApp().request("http://localhost/hooks/pif/build/test-key", { method: "POST" })).status).toBe(200);
    await vi.waitFor(() => expect(getWebhookCallStore(dataDir)?.readCall("pif", "build")).toEqual({
      at: expect.any(String), outcome: "skipped", reason: "duplicate",
    }));
    expect(run).not.toHaveBeenCalled();
  } finally {
    await webhooksExtension.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

it("does not attribute a slow delivery to the webhook recreated under the same name", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "webhook-recreated-"));
  const agent = AgentConfigSchema.parse({
    id: "pif", name: "Pif", workspace: dataDir,
    model: { model: "default" }, webhooks: { build: { prompt: "Review this build" } },
  });
  const ctx = createContext({ agent, dataDir });
  const getAgent = vi.spyOn(ctx, "getAgent");
  saveWebhookSecrets(dataDir, { "pif:build": "old-test-key" });
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller; } });
  try {
    await webhooksExtension.start(ctx);
    const delivery = createApp().request("http://localhost/hooks/pif/build/old-test-key", {
      ...{ duplex: "half" as const }, method: "POST", body: stream,
    });
    await vi.waitFor(() => expect(getAgent).toHaveBeenCalledWith("pif"));
    const calls = getWebhookCallStore(dataDir)!;
    calls.forgetCall("pif", "build");
    saveWebhookSecrets(dataDir, { "pif:build": "fresh-test-key" });
    body.close();
    expect((await delivery).status).toBe(200);
    expect(calls.readCall("pif", "build")).toBeUndefined();
  } finally {
    await webhooksExtension.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
