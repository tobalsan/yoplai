import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { FileAttachment } from "@mage/shared";
import { describe, expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

describe("Durable web Main", () => {
  it.each(["http", "ws"] as const)("delivers a web image to Main over %s and lists its filename", async (transport) => {
    const gateway = await startDurableTestGateway();
    try {
      const inbound = path.join(gateway.home, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      const image = path.join(inbound, "upload.png");
      const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=";
      await fs.writeFile(image, Buffer.from(pixel, "base64"));
      const options = {
        clientSendId: "leaf-image",
        attachments: [{ path: image, mimeType: "image/png", filename: "leaf.png" }],
      };
      if (transport === "ws") {
        const sender = await gateway.send("local", "Identify this leaf.", options, "ws");
        await vi.waitFor(() => expect(sender.events.some((event) => event.type === "done" || event.type === "error")).toBe(true), { timeout: 10_000 });
        expect(sender.events).toContainEqual(expect.objectContaining({ type: "done" }));
      } else {
        const response = await gateway.send("local", "Identify this leaf.", options);
        expect(response.status, await response.text()).toBe(202);
      }
      const prompt = gateway.requests[0]?.messages.filter(({ role }) => role === "user").at(-1);
      expect(prompt?.content).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "text", text: expect.stringContaining("Identify this leaf.") }),
        { type: "image", mimeType: "image/png", data: pixel },
      ]));

      await fs.unlink(image);
      const retry = await gateway.send("local", "Identify this leaf.", options, "ws");
      await vi.waitFor(() => expect(retry.events.some((event) => event.type === "done" || event.type === "error")).toBe(true), { timeout: 10_000 });
      expect(retry.events).toContainEqual(expect.objectContaining({ type: "done" }));
      expect(gateway.callCount()).toBe(1);
      const feed = await gateway.request("local", "/api/agents/pilot/feed");
      expect((await feed.json()).items).toMatchObject([
        { role: "user", text: "Identify this leaf.\n\nAttachments: leaf.png" },
        { role: "assistant", text: "The seedlings are ready." },
      ]);
    } finally {
      await gateway.close();
    }
  });

  it("exposes a web upload's file id in the feed attachments and leaves other files without one", async () => {
    const gateway = await startDurableTestGateway();
    try {
      const inbound = path.join(gateway.home, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      const id = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
      const image = path.join(inbound, id + ".png");
      const notes = path.join(inbound, "orchard.txt");
      await fs.writeFile(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=", "base64"));
      await fs.writeFile(notes, "Seventeen saplings.");
      const response = await gateway.send("local", "Look.", {
        clientSendId: "uuid-upload",
        attachments: [
          { path: image, mimeType: "image/png", filename: "tile.png" },
          { path: notes, mimeType: "text/plain" },
        ],
      });
      expect(response.status, await response.text()).toBe(202);
      const feed = await gateway.request("local", "/api/agents/pilot/feed");
      expect((await feed.json()).items[0]).toMatchObject({
        role: "user", text: "Look.\n\nAttachments: tile.png, orchard.txt",
        attachments: [{ filename: "tile.png", mimeType: "image/png", fileId: id }, { filename: "orchard.txt", mimeType: "text/plain" }],
      });
    } finally {
      await gateway.close();
    }
  });

  it("sends a file-only Main message with extracted text and a path for a failed extraction", async () => {
    const gateway = await startDurableTestGateway();
    try {
      const inbound = path.join(gateway.home, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      const notes = path.join(inbound, "orchard.txt");
      const broken = path.join(inbound, "inventory.pdf");
      await fs.writeFile(notes, "The east row has seventeen saplings.");
      await fs.writeFile(broken, "This is not a valid PDF.");
      const response = await gateway.send("local", "Attached file(s).", {
        clientSendId: "orchard-files",
        attachments: [
          { path: notes, mimeType: "text/plain" },
          { path: broken, mimeType: "application/pdf" },
        ],
      });
      expect(response.status, await response.text()).toBe(202);
      const prompt = gateway.requests[0]?.messages.filter(({ role }) => role === "user").at(-1)?.content;
      expect(JSON.stringify(prompt)).toContain("The east row has seventeen saplings.");
      expect(JSON.stringify(prompt)).toContain("Path: " + await fs.realpath(broken));
      const feed = await gateway.request("local", "/api/agents/pilot/feed");
      expect((await feed.json()).items[0]).toMatchObject({
        role: "user", text: "Attached file(s).\n\nAttachments: orchard.txt, inventory.pdf",
      });
    } finally {
      await gateway.close();
    }
  });

  it("refuses invalid Main attachments on both transports before saving or running the send", async () => {
    const gateway = await startDurableTestGateway();
    try {
      await fs.mkdir(path.join(gateway.home, "media", "inbound"), { recursive: true });
      const outside = path.join(gateway.home, "outside.txt");
      await fs.writeFile(outside, "Fixture outside the inbound directory.");
      for (const [attachments, reason] of [
        [[{}], "Attachments must be an array of files with a path and MIME type."],
        [{ path: outside }, "Attachments must be an array of files with a path and MIME type."],
        [[{ path: outside, mimeType: "text/plain" }], "Attachment is missing or outside the inbound media directory."],
      ] satisfies [unknown, string][]) {
        const options = { clientSendId: "invalid-attachment", attachments: attachments as FileAttachment[] };
        const response = await gateway.send("local", "Check these files.", options);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: reason });
        const sender = await gateway.send("local", "Check these files.", options, "ws");
        await vi.waitFor(() => expect(sender.events).toEqual([
          { type: "error", code: "send_rejected", message: reason, userMessage: reason },
        ]));
      }
      const feed = await gateway.request("local", "/api/agents/pilot/feed");
      expect(await feed.json()).toMatchObject({ items: [], live: null });
      expect(gateway.callCount()).toBe(0);
    } finally {
      await gateway.close();
    }
  });

  it("reports unknown and forbidden Main agents as rejected sends over WebSocket", async () => {
    const gateway = await startDurableTestGateway({ multiUser: true });
    try {
      const visibility = await gateway.request("alice", "/api/admin/forks/pilot/visibility", {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ public: false }),
      });
      expect(visibility.status).toBe(200);
      expect((await gateway.request("bob", "/api/agents/pilot/feed")).status).toBe(403);
      const unknown = await gateway.socket("alice");
      const denied = await gateway.socket("bob");
      unknown.send({ type: "send", agentId: "missing", message: "Check the orchard.", clientSendId: "unknown-agent" });
      denied.send({ type: "send", agentId: "pilot", message: "Check the orchard.", clientSendId: "forbidden-agent" });
      await vi.waitFor(() => {
        expect(unknown.events).toEqual([
          { type: "error", code: "send_rejected", message: "Agent not found", userMessage: "Agent not found" },
        ]);
        expect(denied.events).toEqual([
          { type: "error", code: "send_rejected", message: "Forbidden", userMessage: "Forbidden" },
        ]);
      });
      expect(gateway.callCount()).toBe(0);
      expect(await gateway.history("alice")).toMatchObject({ messages: [] });
    } finally {
      await gateway.close();
    }
  });

  it("answers and saves Main through a provider configured in models.json", async () => {
    const provider = createServer(async (req, res) => {
      const firstEndpoint = req.url === "/v1/chat/completions" && req.headers["x-provider-test"] === "first-endpoint";
      const newEndpoint = req.url === "/replacement/v1/chat/completions" && req.headers["x-provider-test"] === undefined;
      let body = "";
      for await (const chunk of req) body += chunk;
      const model = JSON.parse(body).model;
      if ((!firstEndpoint && !newEndpoint) || model !== "garden-small" || req.headers.authorization !== "Bearer fixture-provider-key") {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const reply = firstEndpoint ? "Custom provider reply." : "Replacement endpoint reply.";
      res.end([
        `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}`,
        'data: {"id":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        "data: [DONE]",
      ].join("\n\n") + "\n\n");
    }).listen(0, "127.0.0.1");
    await once(provider, "listening");
    try {
      const base = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
      const model = {
        provider: "garden-models", model: "garden-small", apiKey: "fixture-provider-key",
      };
      const gateway = await startDurableTestGateway({
        customModel: { ...model, baseUrl: base + "/v1", headers: { "X-Provider-Test": "first-endpoint" } },
      });
      try {
        const response = await gateway.send("local", "Check the greenhouse", { clientSendId: "custom-provider" });
        expect(response.status).toBe(202);
        await gateway.configureCustomModel({ ...model, baseUrl: base + "/replacement/v1" });
        const followUp = await gateway.send("local", "Check the new endpoint", { clientSendId: "custom-provider-follow-up" });
        expect(followUp.status).toBe(202);
        expect(await gateway.history("local", "?sessionId=durable-main")).toMatchObject({
          sessionId: "durable-main", messages: [
            { role: "user", content: "Check the greenhouse" },
            { role: "assistant", content: "Custom provider reply." },
            { role: "user", content: "Check the new endpoint" },
            { role: "assistant", content: "Replacement endpoint reply." },
          ],
        });
      } finally {
        await gateway.close();
      }
    } finally {
      await new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("answers a web send and reloads it with the compatibility history selectors", async () => {
    const gateway = await startDurableTestGateway();
    try {
      const response = await gateway.send("local", "Check the greenhouse", { clientSendId: "greenhouse-1" });
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(202);
      expect(result).toEqual({ status: "accepted", submissionId: expect.any(Number) });
      const history = await gateway.history("local", "?sessionKey=main");
      expect(history).toMatchObject({
        sessionId: "durable-main",
        messages: [
          { role: "user", content: "Check the greenhouse" },
          { role: "assistant", content: "The seedlings are ready." },
        ],
      });
      expect(await gateway.history("local", "?sessionKey=web-seed")).toEqual(history);
      expect(await gateway.history("local", "?sessionId=durable-main")).toEqual(history);
      const latest = await gateway.history("local", "?view=full&limit=1");
      expect(latest).toMatchObject({
        historyOffset: 1, nextCursor: expect.any(String),
        messages: [{ role: "assistant", content: [{ type: "text", text: "The seedlings are ready." }] }],
      });
      const earlier = await gateway.history("local", "?view=full&limit=1&before=" + latest.nextCursor);
      expect(earlier).toMatchObject({
        historyOffset: 0, messages: [{ role: "user", content: [{ type: "text", text: "Check the greenhouse" }] }],
      });
      await expect(gateway.history("local", "?limit=1&before=invalid")).rejects.toThrow("History returned 400");
    } finally {
      await gateway.close();
    }
  });

  it.each(["local", "alice"] as const)("streams and refreshes Main for %s", async (user) => {
    const gateway = await startDurableTestGateway({ multiUser: user === "alice" });
    try {
      const [sender, observer] = await Promise.all([gateway.socket(user), gateway.socket(user)]);
      observer.send({ type: "subscribe", agentId: "pilot", sessionKey: "web-seed" });
      sender.send({ type: "send", agentId: "pilot", sessionKey: "web-seed", message: "Check the greenhouse", clientSendId: "greenhouse-ws" });
      await vi.waitFor(() => expect(sender.events).toContainEqual({
        type: "done",
        meta: { sessionId: "durable-main", durationMs: expect.any(Number) },
      }));
      expect(sender.events.flatMap((event) => event.type === "text" ? [event.data] : []).join("")).toBe("The seedlings are ready.");
      await vi.waitFor(() => expect(observer.events).toContainEqual({
        type: "history_updated", agentId: "pilot", sessionId: "durable-main",
      }));
      expect(await gateway.history(user)).toMatchObject({
        messages: [{ role: "user", content: "Check the greenhouse" }, { role: "assistant", content: "The seedlings are ready." }],
      });
    } finally {
      await gateway.close();
    }
  });

  it.each(["local", "alice"] as const)("reuses %s's empty Main after failure between the two commits", async (user) => {
    const gateway = await startDurableTestGateway({ multiUser: user === "alice" });
    try {
      gateway.failBetweenCommits();
      const options = { clientSendId: "garden-recovery" };
      const failed = await gateway.send(user, "Check the greenhouse", options);
      expect(failed.status).toBe(500);
      expect(await failed.json()).toEqual({ error: "Fixture stopped between Main creation and admission." });
      expect(await gateway.history(user)).toEqual({ messages: [], view: "simple" });
      const main = await gateway.mainConversationId(user);
      expect(main).toEqual(expect.any(String));
      expect(gateway.callCount()).toBe(0);

      await gateway.restart();
      const retry = await gateway.send(user, "Check the greenhouse", options);
      expect(retry.status).toBe(202);
      expect(await gateway.mainConversationId(user)).toBe(main);
      const history = await gateway.history(user);
      expect(history.messages.map((row: { role: string; content: string }) => [row.role, row.content])).toEqual([
        ["user", "Check the greenhouse"], ["assistant", "The seedlings are ready."],
      ]);
    } finally {
      await gateway.close();
    }
  });

  it.each(["local", "alice"] as const)("deduplicates concurrent and restarted sends for %s by ID", async (user) => {
    const gateway = await startDurableTestGateway({ multiUser: user === "alice" });
    try {
      const send = async (clientSendId: string) => {
        const response = await gateway.send(user, "Check the greenhouse", { clientSendId });
        expect(response.status).toBe(202);
        return response.json();
      };
      expect(await gateway.mainConversationId(user)).toBeUndefined();
      const [original, duplicate] = await Promise.all([send("same-key"), send("same-key")]);
      expect(duplicate).toEqual(original);
      const main = await gateway.mainConversationId(user);
      expect(main).toEqual(expect.any(String));
      await gateway.restart();
      expect(await send("same-key")).toEqual(original);
      expect(await gateway.mainConversationId(user)).toBe(main);
      expect(gateway.callCount()).toBe(1);
      expect((await gateway.history(user)).messages).toMatchObject([
        { role: "user", content: "Check the greenhouse" }, { role: "assistant", content: "The seedlings are ready." },
      ]);

      gateway.script("The basil is ready.", "The tomatoes are ready.");
      await Promise.all([send("another-key"), send("third-key")]);
      const { messages } = await gateway.history(user);
      expect(messages.filter((row: { role: string }) => row.role === "user")).toMatchObject([
        { content: "Check the greenhouse" }, { content: "Check the greenhouse" }, { content: "Check the greenhouse" },
      ]);
      expect(await gateway.mainConversationId(user)).toBe(main);
    } finally {
      await gateway.close();
    }
  });

  it("scopes explicit Main selectors, live events and sends to the authenticated account", async () => {
    const gateway = await startDurableTestGateway({ multiUser: true });
    try {
      const aliceObserver = await gateway.subscribe("alice", { sessionKey: "web-alice" });
      const bobObserver = await gateway.subscribe("bob", { sessionKey: "web-alice", sessionId: "durable-main" });
      const alice = await gateway.send("alice", "Alice's seedlings", { sessionKey: "web-alice", clientSendId: "shared-key" }, "ws");
      await vi.waitFor(() => expect(alice.events).toContainEqual(expect.objectContaining({ type: "done" })));
      await vi.waitFor(() => expect(aliceObserver.events).toContainEqual(expect.objectContaining({ type: "history_updated" })));
      expect(await gateway.history("bob", "?sessionKey=web-alice&sessionId=durable-main")).toEqual({ messages: [], view: "simple" });
      expect(bobObserver.events).toEqual([]);

      gateway.script("Water the basil.");
      const bob = await gateway.send("bob", "Bob's basil", { sessionId: "durable-main", sessionKey: "web-alice", clientSendId: "shared-key" });
      expect(bob.status).toBe(202);
      await vi.waitFor(() => expect(bobObserver.events).toContainEqual(expect.objectContaining({ type: "history_updated" })));
      expect(bobObserver.events).not.toContainEqual(expect.objectContaining({ text: "The seedlings are ready." }));
      expect((await gateway.history("alice")).messages).toMatchObject([
        { role: "user", content: "Alice's seedlings" }, { role: "assistant", content: "The seedlings are ready." },
      ]);
      expect((await gateway.history("bob")).messages).toMatchObject([
        { role: "user", content: "Bob's basil" }, { role: "assistant", content: "Water the basil." },
      ]);
      expect(aliceObserver.events.filter(({ type }) => type === "history_updated")).toHaveLength(1);
    } finally {
      await gateway.close();
    }
  });

  it.each(["local", "alice"] as const)("holds %s's rejected draft and delivers the approved rewrite once", async (user) => {
    let release!: () => void;
    const verdict = new Promise<void>((resolve) => { release = resolve; });
    const review = vi.fn(async (draft: string) => {
      if (draft === "The first draft is private.") {
        await verdict;
        return { ok: false, rewriteHint: "State the result briefly." } as const;
      }
      return { ok: true } as const;
    });
    const gateway = await startDurableTestGateway({
      multiUser: user === "alice",
      reviewer: { begin() {}, end() {}, review },
    });
    try {
      gateway.script("The first draft is private.", ...(user === "alice" ? ["Water the basil."] : []), "The greenhouse is ready.");
      const sender = await gateway.send(user, "Check the greenhouse", { clientSendId: "review-1" }, "ws");
      await vi.waitFor(() => expect(review).toHaveBeenCalledWith("The first draft is private."), { timeout: 5000 });
      const observer = await gateway.subscribe(user);
      await vi.waitFor(() => expect(observer.events).toContainEqual(expect.objectContaining({ type: "active_turn", text: "" })));
      expect(sender.events).toEqual([{ type: "admitted" }]);
      expect(await gateway.history(user, "?view=full")).toMatchObject({
        isStreaming: true,
        activeTurn: { text: "" },
        messages: [{ role: "user", content: [{ type: "text", text: "Check the greenhouse" }] }],
      });

      if (user === "alice") {
        const unrelated = await gateway.send("bob", "Check the basil", { clientSendId: "while-reviewing" });
        expect(unrelated.status).toBe(202);
        expect((await gateway.waitForIdle("bob")).items.at(-1)).toMatchObject({ role: "assistant", text: "Water the basil." });
        expect(sender.events).toEqual([{ type: "admitted" }]);
      }
      release();
      await vi.waitFor(() => expect(sender.events).toContainEqual(expect.objectContaining({ type: "done" })));
      expect(sender.events.filter(({ type }) => type === "text")).toEqual([{ type: "text", data: "The greenhouse is ready." }]);
      expect(review.mock.calls.map(([draft]) => draft)).toEqual([
        "The first draft is private.", ...(user === "alice" ? ["Water the basil."] : []), "The greenhouse is ready.",
      ]);
      const expected = [{ role: "user", content: "Check the greenhouse" }, { role: "assistant", content: "The greenhouse is ready." }];
      expect((await gateway.history(user)).messages).toMatchObject(expected);
      await gateway.restart();
      expect((await gateway.history(user)).messages).toMatchObject(expected);
      expect(JSON.stringify(observer.events)).not.toContain("The first draft is private.");
    } finally {
      release();
      await gateway.close();
    }
  });

  it.each(["local", "alice"] as const)("publishes %s's rewrite when it still fails review, including after restart", async (user) => {
    const review = vi.fn(() => ({ ok: false, rewriteHint: "State the result briefly." }) as const);
    const gateway = await startDurableTestGateway({
      multiUser: user === "alice", reviewer: { begin() {}, end() {}, review },
    });
    try {
      gateway.script("First rejected answer.", "Second rejected answer.");
      const observer = await gateway.subscribe(user);
      const sender = await gateway.send(user, "Check the greenhouse", { clientSendId: "rewrite-fails" }, "ws");
      await vi.waitFor(() => expect(sender.events).toContainEqual(expect.objectContaining({ type: "done" })));
      expect(sender.events.filter(({ type }) => type === "text")).toEqual([{ type: "text", data: "Second rejected answer." }]);
      await vi.waitFor(() => expect(observer.events).toContainEqual(expect.objectContaining({ type: "history_updated" })));
      expect(JSON.stringify(observer.events)).not.toContain("First rejected answer.");
      const expected = [{ role: "user", content: "Check the greenhouse" }, { role: "assistant", content: "Second rejected answer." }];
      expect((await gateway.history(user)).messages).toMatchObject(expected);
      await gateway.restart();
      const { messages } = await gateway.history(user);
      expect(messages).toMatchObject(expected);
      expect(JSON.stringify(messages)).not.toContain("First rejected answer.");
      expect(review.mock.calls).toEqual([["First rejected answer."], ["Second rejected answer."]]);
      expect(gateway.callCount()).toBe(2);
    } finally {
      await gateway.close();
    }
  });

  it("shows a visible notice, not the draft, when the reviewer cannot start", async () => {
    const begin = vi.fn(() => { throw new Error("reviewer offline"); });
    const gateway = await startDurableTestGateway({ reviewer: { begin, end() {}, review: () => ({ ok: true }) } });
    try {
      gateway.script("Private draft.");
      const sender = await gateway.send("local", "Check the greenhouse", { clientSendId: "reviewer-down" }, "ws");
      const message = "The reply was withheld by review.";
      await vi.waitFor(() => expect(sender.events).toEqual([{ type: "admitted" }, { type: "error", message }]));
      const notice = { role: "failure", text: "Reply withheld by review: reviewer fixture-reviewer unavailable" };
      expect((await gateway.waitForIdle("local")).items).toMatchObject([{ role: "user", text: "Check the greenhouse" }, notice]);
      await gateway.restart();
      const { items } = await gateway.waitForIdle("local");
      expect(items).toMatchObject([{ role: "user", text: "Check the greenhouse" }, notice]);
      expect(JSON.stringify(items)).not.toContain("Private draft.");
    } finally {
      await gateway.close();
    }
  });

  it("reports a missing model provider over WebSocket and in the HTTP feed", async () => {
    const gateway = await startDurableTestGateway();
    try {
      gateway.script({ errorMessage: "Provider is not configured: anthropic (Authorization: Bearer sk-faux-private)" });
      const options = { clientSendId: "missing-provider" };
      const sender = await gateway.send("local", "Check the greenhouse", options, "ws");
      const message = "The model provider is not configured for this agent.";
      await vi.waitFor(() => expect(sender.events).toEqual([{ type: "admitted" }, { type: "error", message }]));

      const retry = await gateway.send("local", "Check the greenhouse", options);
      expect(retry.status).toBe(202);
      expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ role: "failure", kind: "provider_not_configured", text: message });
      await sender.flush();
      expect(sender.events).toEqual([{ type: "admitted" }, { type: "error", message }]);
      expect(gateway.callCount()).toBe(1);
    } finally {
      await gateway.close();
    }
  });

  it("keeps a failed turn's notice in Main history across a gateway restart", async () => {
    const gateway = await startDurableTestGateway();
    try {
      gateway.script({ errorMessage: "Provider is not configured: anthropic (Authorization: Bearer sk-faux-private)" });
      const response = await gateway.send("local", "Check the greenhouse", { clientSendId: "failed-history" });
      expect(response.status).toBe(202);
      const text = "The model provider is not configured for this agent.";
      const meta = { stopReason: "error", failure: { kind: "provider_not_configured" } };
      const fullHistory = await vi.waitFor(async () => {
        const history = await gateway.history("local", "?view=full");
        expect(history.messages).toMatchObject([
          { role: "user", content: [{ type: "text", text: "Check the greenhouse" }] },
          { role: "assistant", content: [{ type: "text", text }], meta },
        ]);
        return history;
      });

      await gateway.restart();
      expect(await gateway.history("local", "?view=full")).toEqual(fullHistory);
      expect((await gateway.history("local")).messages).toMatchObject([
        { role: "user", content: "Check the greenhouse" },
        { role: "assistant", content: text, meta },
      ]);
    } finally {
      await gateway.close();
    }
  });

  it("shows a safe image rejection in the chat feed and Durable failure log", async () => {
    const gateway = await startDurableTestGateway();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const text = "400 invalid_request_error: An image in this conversation is too large for the model provider (image_dimensions_too_large). Try sending a smaller image.";
    try {
      gateway.script({ errorMessage: text });
      const response = await gateway.send("local", "Check the image", { clientSendId: "image-rejected" });
      expect(response.status).toBe(202);
      await vi.waitFor(async () => {
        expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ role: "failure", text });
      });
      const warnings = warn.mock.calls.flatMap(([line]) =>
        typeof line === "string" && line.startsWith("{") ? [JSON.parse(line)] : []);
      expect(warnings).toContainEqual(expect.objectContaining({
        msg: "Durable turn failed", reason: "model_error", detail: text,
      }));
    } finally {
      warn.mockRestore();
      await gateway.close();
    }
  });

  it("records one model note and warning for a failed send, even when retried across a restart", async () => {
    const gateway = await startDurableTestGateway();
    const warn = vi.spyOn(console, "warn");
    try {
      gateway.script(
        { errorMessage: "Provider is not configured: anthropic (Authorization: Bearer sk-faux-private)" },
        "The seedlings are ready.",
      );
      const sendA = () => gateway.send("local", "Check the greenhouse", { clientSendId: "failed-note" });
      const expectedError = { role: "failure", text: "The model provider is not configured for this agent." };
      const expectFailedSend = async () => {
        const response = await sendA();
        expect(response.status).toBe(202);
        await vi.waitFor(async () => expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject(expectedError));
      };
      const warnings = () => warn.mock.calls.flatMap(([line]) =>
        typeof line === "string" && line.startsWith("{") ? [JSON.parse(line)] : [])
        .filter((warning) => warning.agentId === "pilot");
      await expectFailedSend();
      expect(warnings()).toEqual([{
        level: "warn", ts: expect.any(String),
        msg: "Durable turn failed",
        agentId: "pilot",
        conversationId: Number(await gateway.mainConversationId("local")),
        submissionId: expect.any(Number),
        reason: "model_error",
        kind: "provider_not_configured",
      }]);
      await expectFailedSend();
      await gateway.restart();
      await expectFailedSend();
      expect(gateway.callCount()).toBe(1);

      const response = await gateway.send("local", "Try the greenhouse again", { clientSendId: "next-send" });
      expect(response.status).toBe(202);
      expect((await gateway.waitForIdle("local")).items.at(-1)).toMatchObject({ role: "assistant", text: "The seedlings are ready." });
      expect(gateway.callCount()).toBe(2);
      expect(gateway.requests[1]?.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual([
        "[from Local user via web]\nCheck the greenhouse",
        "[previous reply failed: model provider not configured]",
        "[from Local user via web]\nTry the greenhouse again",
      ]);
      expect(warnings()).toHaveLength(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("sk-faux-private");
    } finally {
      warn.mockRestore();
      await gateway.close();
    }
  });

  it.each(["local", "alice"] as const)("lands two distinct simultaneous first sends in %s's Main", async (user) => {
    const gateway = await startDurableTestGateway({ multiUser: user === "alice" });
    try {
      gateway.script("Basil checked.", "Mint checked.");
      const responses = await Promise.all([
        gateway.send(user, "Check the basil", { clientSendId: "check-basil" }),
        gateway.send(user, "Check the mint", { clientSendId: "check-mint" }),
      ]);
      expect(responses.map(({ status }) => status)).toEqual([202, 202]);
      for (const response of responses) await response.json();
      expect(await gateway.mainConversationId(user)).toEqual(expect.any(String));
      const { messages } = await gateway.history(user);
      expect(messages.filter((row: { role: string }) => row.role === "user").map((row: { content: string }) => row.content).sort())
        .toEqual(["Check the basil", "Check the mint"]);
    } finally {
      await gateway.close();
    }
  });

  it.each([
    { label: "mode off", enableDurableMode: false, sendId: "legacy-web" },
    { label: "send without a client ID", enableDurableMode: true, sendId: undefined },
    { label: "explicit older session", enableDurableMode: true, sendId: "older-web" },
  ])("preserves the legacy path for $label", async ({ label, enableDurableMode, sendId }) => {
    const gateway = await startDurableTestGateway({ enableDurableMode, legacyAnswer: "A legacy answer." });
    try {
      const target = label === "explicit older session" ? { sessionId: "legacy-garden" } : {};
      const response = await gateway.send("local", "Check the archive", { clientSendId: sendId, ...target });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result).toMatchObject({ payloads: [{ text: "A legacy answer." }] });
      expect(result.meta.sessionId).not.toBe("durable-main");
      expect((await gateway.history("local", "?sessionId=" + result.meta.sessionId)).messages)
        .toMatchObject([{ role: "user", content: "Check the archive" }, { role: "assistant", content: "A legacy answer." }]);
      expect(gateway.callCount()).toBe(0);
    } finally {
      await gateway.close();
    }
  });

  it("finishes the rejected draft's rewrite when another send arrives in the same Main", async () => {
    let release!: () => void;
    const verdict = new Promise<void>((resolve) => { release = resolve; });
    let firstDraftSeen = false;
    const factory = vi.fn(() => {
      let sawDraft = false;
      return {
        begin() {},
        async review(draft: string) {
          if (draft === "Unapproved greenhouse draft.") {
            sawDraft = true;
            firstDraftSeen = true;
            await verdict;
            return { ok: false, rewriteHint: "State the result briefly." } as const;
          }
          return draft === "The greenhouse is ready." && !sawDraft
            ? { ok: false, rewriteHint: "Review context was lost." } as const
            : { ok: true } as const;
        },
        end() {},
      };
    });
    const gateway = await startDurableTestGateway({ reviewer: factory });
    try {
      gateway.script("Unapproved greenhouse draft.", "The greenhouse is ready.", "The mint is ready.");
      const first = await gateway.send("local", "Check the greenhouse", { clientSendId: "greenhouse" }, "ws");
      await vi.waitFor(() => expect(firstDraftSeen).toBe(true));
      const second = await gateway.send("local", "Check the mint", { clientSendId: "mint" }, "ws");
      await second.flush();
      release();
      await vi.waitFor(() => expect(first.events).toContainEqual({ type: "text", data: "The greenhouse is ready." }));
      await vi.waitFor(() => expect(second.events).toContainEqual({ type: "text", data: "The mint is ready." }));
      expect(factory).toHaveBeenCalledTimes(2);
      expect((await gateway.history("local")).messages).toMatchObject([
        { role: "user", content: "Check the greenhouse" },
        { role: "assistant", content: "The greenhouse is ready." },
        { role: "user", content: "Check the mint" },
        { role: "assistant", content: "The mint is ready." },
      ]);
    } finally {
      release();
      await gateway.close();
    }
  });

  it("uses the configured model for the next turn in an existing Main after restart", async () => {
    const gateway = await startDurableTestGateway();
    try {
      const initial = await gateway.send("local", "Check the greenhouse", { clientSendId: "first" });
      expect(initial.status).toBe(202);
      await initial.json();

      await gateway.restart("fixture-alternate");
      gateway.script((model) => model === "fixture-alternate" ? "The mint is ready." : "The old model answered.");
      const next = await gateway.send("local", "Check the mint", { clientSendId: "second" });
      expect(next.status).toBe(202);
      expect((await gateway.history("local")).messages).toMatchObject([
        { role: "user", content: "Check the greenhouse" },
        { role: "assistant", content: "The seedlings are ready." },
        { role: "user", content: "Check the mint" },
        { role: "assistant", content: "The mint is ready." },
      ]);
    } finally {
      await gateway.close();
    }
  });

  it("closes and reopens while an asynchronous reviewer is still waiting", async () => {
    let release!: () => void;
    const paused = new Promise<{ ok: true }>((resolve) => { release = () => resolve({ ok: true }); });
    const review = vi.fn(async (_draft: string) => ({ ok: true }) as const).mockImplementationOnce(() => paused);
    const gateway = await startDurableTestGateway({ reviewer: { begin() {}, end() {}, review } });
    try {
      gateway.script("The greenhouse is ready.", "The greenhouse is ready.");
      await gateway.send("local", "Check the greenhouse", { clientSendId: "restart-review" }, "ws");
      await vi.waitFor(() => expect(review).toHaveBeenCalledOnce());
      const restart = gateway.restart();
      try {
        await expect(Promise.race([
          restart.then(() => "reopened"),
          new Promise<string>((resolve) => setTimeout(() => resolve("review still blocking shutdown"), 1200)),
        ])).resolves.toBe("reopened");
      } finally {
        release();
        await restart;
      }
      const retried = await gateway.send("local", "Check the greenhouse", { clientSendId: "restart-review" });
      expect(retried.status).toBe(202);
      expect((await gateway.history("local")).messages).toMatchObject([
        { role: "user", content: "Check the greenhouse" },
        { role: "assistant", content: "The greenhouse is ready." },
      ]);
    } finally {
      release();
      await gateway.close();
    }
  });

  it("delivers text chunks before settlement and exposes the same partial to a reload", async () => {
    const gateway = await startDurableTestGateway({ tokensPerSecond: 75 });
    try {
      const answer = "The seedlings are ready. " + "The stems are sturdy. ".repeat(17).trim();
      gateway.script(answer);
      const sender = await gateway.send("local", "Check the greenhouse", { clientSendId: "paced" }, "ws");
      await vi.waitFor(() => expect(sender.events.some(({ type }) => type === "text")).toBe(true));
      expect(sender.events.some(({ type }) => type === "done")).toBe(false);
      const history = await gateway.history("local", "?view=full");
      expect(history).toMatchObject({ isStreaming: true, activeTurn: { text: expect.stringContaining("The") } });
      expect(history.messages).toHaveLength(1);
      await vi.waitFor(() => expect(sender.events.some(({ type }) => type === "done")).toBe(true), { timeout: 3500 });
      expect(sender.events.flatMap((event) => event.type === "text" ? [event.data] : []).join("")).toBe(answer);
    } finally {
      await gateway.close();
    }
  });
});
