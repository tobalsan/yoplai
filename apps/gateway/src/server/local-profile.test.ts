import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

const route = "/api/me/profile";

it("returns an unset profile on an existing single-user gateway", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false });
  try {
    const response = await gateway.request("local", route);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ name: null, email: null, photoUrl: null, gravatarUrl: null });
  } finally {
    await gateway.close();
  }
});

const patch = (body: unknown): RequestInit => ({
  method: "PATCH",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

it("validates and saves a trimmed profile without changing other config", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const file = path.join(gateway.home, "yoplai.json");
    const before = JSON.parse(await fs.readFile(file, "utf8"));
    for (const [body, field] of [[{ name: " " }, "name"], [{ email: "alex@example" }, "email"]] as const) {
      const response = await gateway.request("local", route, patch(body));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ field });
    }
    expect((await gateway.request("local", route, patch({}))).status).toBe(400);
    const response = await gateway.request("local", route, patch({ name: " Alex Moreau ", email: " Alex@Example.com " }));
    expect(response.status).toBe(200);
    const profile = {
      name: "Alex Moreau",
      email: "Alex@Example.com",
      photoUrl: null,
      gravatarUrl: "https://gravatar.com/avatar/6db61e6dcbcf2390e4a46af426f26a133a3bee45021422fc7ae86e9136f14110?s=256&d=404",
    };
    expect(await response.json()).toEqual(profile);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ ...before, localUser: { name: "Alex Moreau", email: "Alex@Example.com" } });
    await gateway.restart();
    expect(await (await gateway.request("local", route)).json()).toEqual(profile);
  } finally {
    await gateway.close();
  }
});

it("validates, serves, replaces and removes the uploaded photo", async () => {
  const gateway = await startDurableTestGateway();
  const photo = route + "/photo";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8ioAAAAASUVORK5CYII=", "base64");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const put = (type: string, body: Uint8Array<ArrayBuffer>): RequestInit => ({
    method: "PUT", headers: { "Content-Type": type }, body,
  });
  const putPhoto = (type: string, body: Uint8Array<ArrayBuffer>) => gateway.request("local", photo, put(type, body));
  try {
    expect((await gateway.request("local", photo)).status).toBe(404);
    for (const [type, bytes, status] of [
      ["image/svg+xml", png, 415],
      ["image/png", new Uint8Array(5 * 1024 * 1024 + 1), 413],
    ] as const) {
      const response = await putPhoto(type, new Uint8Array(bytes));
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: "Use a PNG, JPEG, WebP or GIF image under 5 MB." });
    }
    const uploaded = await putPhoto("image/png", new Uint8Array(png));
    expect(uploaded.status).toBe(200);
    const first = await uploaded.json() as { photoUrl: string };
    expect(first.photoUrl).toMatch(/^\/api\/me\/profile\/photo\?v=.+$/);
    for (const bad of [new Uint8Array(), new TextEncoder().encode("<svg/>")]) {
      const invalid = await putPhoto("image/png", bad);
      expect(invalid.status).toBe(415);
      expect(await invalid.json()).toEqual({ error: "Use a PNG, JPEG, WebP or GIF image under 5 MB." });
    }
    expect(await (await gateway.request("local", route)).json()).toMatchObject({ photoUrl: first.photoUrl });
    const file = await gateway.request("local", first.photoUrl);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(png);

    const change = await putPhoto("image/gif", new Uint8Array(gif));
    expect(change.status).toBe(200);
    const second = await change.json() as { photoUrl: string };
    expect(second.photoUrl).not.toBe(first.photoUrl);
    const replacement = await gateway.request("local", second.photoUrl);
    expect(replacement.headers.get("content-type")).toBe("image/gif");
    expect(Buffer.from(await replacement.arrayBuffer())).toEqual(gif);
    expect(await fs.readdir(path.join(gateway.home, "local-user"))).toEqual(["photo.gif"]);

    const removed = await gateway.request("local", photo, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ photoUrl: null });
    expect((await gateway.request("local", photo)).status).toBe(404);
  } finally {
    await gateway.close();
  }
});

it("returns 404 for profile routes on a multi-user gateway", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    for (const [pathname, method] of [
      [route, "GET"], [route, "PATCH"], [route + "/photo", "GET"],
      [route + "/photo", "PUT"], [route + "/photo", "DELETE"],
    ] as const) {
      expect((await gateway.request("alice", pathname, { method })).status).toBe(404);
      expect((await gateway.request("local", pathname, { method })).status).toBe(404);
    }
  } finally {
    await gateway.close();
  }
});

it("uses the current profile on new durable chat and room messages", async () => {
  const gateway = await startDurableTestGateway();
  const post = (body: object): RequestInit => ({ ...patch(body), method: "POST" });
  try {
    const created = await gateway.request("local", "/api/chat-projects", post({ name: "Orchard" }));
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };
    const room = "/api/rooms/" + id;
    const send = (clientSendId: string, message: string) => gateway.request("local", room + "/messages", post({ clientSendId, message }));
    expect((await send("first", "Pick pears")).status).toBe(200);
    expect((await gateway.request("local", route, patch({ name: "Alex Moreau", email: "alex@example.com" }))).status).toBe(200);

    expect((await gateway.send("local", "Check the seedlings", { clientSendId: "seedlings" })).status).toBe(202);
    expect(gateway.requests[0]?.messages).toContainEqual(expect.objectContaining({
      role: "user", content: "[from Alex Moreau via web]\nCheck the seedlings",
    }));
    expect((await send("second", "Pick apples")).status).toBe(200);
    expect(await (await gateway.request("local", room + "/feed")).json()).toMatchObject({
      items: [{ senderId: "local", sender: "Local user" }, { senderId: "local", sender: "Alex Moreau" }],
    });
    expect(await (await gateway.request("local", room)).json()).toMatchObject({
      people: [{
        id: "local", name: "Alex Moreau",
        image: "https://gravatar.com/avatar/6db61e6dcbcf2390e4a46af426f26a133a3bee45021422fc7ae86e9136f14110?s=256&d=404",
      }],
    });
  } finally {
    await gateway.close();
  }
});

it("passes the profile name to the legacy runner after saving it", async () => {
  const gateway = await startDurableTestGateway({ enableDurableMode: false, legacyAnswer: "The basil is ready." });
  const { getSdkAdapter } = await import("../sdk/registry.js");
  const runner = vi.spyOn(getSdkAdapter("pi"), "run");
  try {
    expect((await gateway.send("local", "Water the basil", { clientSendId: "before" })).status).toBe(200);
    expect(runner.mock.calls[0]?.[0].context).toBeUndefined();
    expect((await gateway.request("local", route, patch({ name: "Alex Moreau" }))).status).toBe(200);
    expect((await gateway.send("local", "Water the mint", { clientSendId: "after" })).status).toBe(200);
    expect(runner.mock.calls[1]?.[0].context).toMatchObject({ kind: "web", name: "Alex Moreau" });
  } finally {
    runner.mockRestore();
    await gateway.close();
  }
});
