import { mkdir, readFile, symlink, truncate, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import { expect, it, vi } from "vitest";
import type { FeedWindow } from "@mage/shared";
import { startDurableTestGateway } from "../test-utils/durable-gateway.js";

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
type User = Parameters<Gateway["request"]>[0];

function jsonPost(body: object) {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

function upload(name: string, text: string, type = "text/plain") {
  const body = new FormData();
  body.set("file", new File([text], name, { type }));
  return { method: "POST", body };
}

async function createRoom(gateway: Gateway, owner: User, name: string) {
  const response = await gateway.request(owner, "/api/chat-projects", jsonPost({ name }));
  expect(response.status).toBe(201);
  const { id } = await response.json() as { id: string };
  return { room: `/api/rooms/${id}`, project: `/api/chat-projects/${id}` };
}

it("shares file uploads, lists, downloads and deletions only with current room members", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { room, project } = await createRoom(gateway, "alice", "Orchard");
    const member = `${room}/members/${gateway.accountId("bob")}`;
    const files = room + "/files";
    expect((await gateway.request("alice", room + "/members", jsonPost({ userId: gateway.accountId("bob") }))).status).toBe(200);

    const response = await gateway.request("bob", files, upload("brief.txt", "Pear forecast."));
    expect(response.status).toBe(201);
    const file = await response.json() as { id: string };
    const path = files + "/" + file.id;
    const expected = { items: [{ ...file, name: "brief.txt", mimeType: "text/plain", size: 14, extracted: true }] };
    expect(await (await gateway.request("bob", files)).json()).toEqual(expected);
    expect(await (await gateway.request("alice", project + "/files")).json()).toEqual(expected);
    expect((await gateway.request("bob", project + "/files")).status).toBe(404);

    const download = await gateway.request("bob", path);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("text/plain");
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="brief.txt"');
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await download.text()).toBe("Pear forecast.");
    expect((await gateway.request("bob", files + "/%2Fbrief")).status).toBe(404);

    for (const [url, init] of [
      [files, undefined], [path, undefined], [files, upload("other.txt", "Quince forecast.")],
      [path, { method: "DELETE" }],
    ] as const) {
      const denied = await gateway.request("carol", url, init);
      const missing = await gateway.request("carol", url.replace(room, "/api/rooms/missing"), init);
      expect(denied.status).toBe(404);
      expect(await denied.text()).toBe(await missing.text());
    }

    expect((await gateway.request("bob", path, { method: "DELETE" })).status).toBe(200);
    expect((await gateway.request("alice", path)).status).toBe(404);
    expect(await (await gateway.request("alice", project + "/files")).json()).toEqual({ items: [] });
    const retained = await uploadText(gateway, "alice", files, "retained.txt", "Plum forecast.");
    expect((await gateway.request("alice", member, { method: "DELETE" })).status).toBe(200);
    expect((await gateway.request("bob", files)).status).toBe(404);
    expect((await gateway.request("bob", files, upload("late.txt", "Late forecast."))).status).toBe(404);
    const retainedPath = files + "/" + retained.id;
    expect((await gateway.request("bob", retainedPath)).status).toBe(404);
    expect((await gateway.request("bob", retainedPath, { method: "DELETE" })).status).toBe(404);
    expect(await (await gateway.request("alice", retainedPath)).text()).toBe("Plum forecast.");
  } finally {
    await gateway.close();
  }
}, 20_000);

async function uploadText(gateway: Gateway, user: User, files: string, name: string, text: string, type = "text/plain") {
  const response = await gateway.request(user, files, upload(name, text, type));
  expect(response.status).toBe(201);
  return await response.json() as { id: string; name: string };
}

async function addPilot(gateway: Gateway, owner: User, room: string) {
  expect((await gateway.request(owner, room + "/agents", jsonPost({ agentId: "pilot" }))).status).toBe(200);
}

async function roomRound(gateway: Gateway, sender: User, room: string, clientSendId: string, answer: string) {
  const response = await gateway.request(sender, room + "/messages", jsonPost({
    clientSendId, message: "@pilot Check the orchard files.",
  }));
  expect(response.status).toBe(200);
  await vi.waitFor(async () => {
    const feed = await gateway.request(sender, room + "/feed");
    expect(feed.status).toBe(200);
    const { items } = await feed.json() as FeedWindow;
    expect(items.at(-1)).toMatchObject({ role: "assistant", text: answer, sender: "pilot" });
  }, { timeout: 10_000, interval: 50 });
}

it("refreshes shared room instructions, notes and files for each new run", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { room, project } = await createRoom(gateway, "alice", "Orchard");
    const files = room + "/files";
    expect((await gateway.request("alice", room + "/members", jsonPost({ userId: gateway.accountId("bob"), mode: "write" }))).status).toBe(200);
    expect((await gateway.request("alice", room + "/members", jsonPost({ userId: gateway.accountId("carol") }))).status).toBe(200);
    await addPilot(gateway, "alice", room);
    const brief = await uploadText(gateway, "bob", files, "brief.txt", "Pear forecast.");
    const ledger = await uploadText(gateway, "bob", files, "ledger.txt", "x".repeat(4001));
    expect((await gateway.request("alice", project, { ...jsonPost({ instructions: "Private pruning instructions." }), method: "PATCH" })).status).toBe(200);

    const put = (text: string) => ({ ...jsonPost({ text }), method: "PUT" });
    for (const [section, text] of [
      ["instructions", "Shared pruning instructions."],
      ["notes", "Obsolete note. " + "x".repeat(4_000) + " Latest notes."],
    ]) {
      expect((await gateway.request("dave", room + "/" + section)).status).toBe(404);
      expect((await gateway.request("carol", room + "/" + section, put(text))).status).toBe(403);
      const written = await gateway.request("bob", room + "/" + section, put(text));
      expect(written.status).toBe(200);
      expect(await written.json()).toEqual({ text });
      expect(await (await gateway.request("carol", room + "/" + section)).json()).toEqual({ text });
    }

    gateway.script("Orchard checked.");
    await roomRound(gateway, "bob", room, "first", "Orchard checked.");
    expect(gateway.prompt(0)).toContain(`## Room files\n${brief.name} (${brief.id}, 14 bytes)\nPear forecast.`);
    expect(gateway.prompt(0)).toContain(`ledger.txt (${ledger.id}, 4001 bytes)`);
    expect(gateway.prompt(0)).not.toContain("x".repeat(4001));
    expect(gateway.prompt(0)).toContain("## Room instructions\nShared pruning instructions.");
    expect(gateway.prompt(0)).toContain("## Room notes\n" + "x".repeat(3_986) + " Latest notes.");
    expect(gateway.prompt(0)).not.toMatch(/Project files \(read-only\)|Private pruning instructions\.|Obsolete note/);
    expect((await gateway.request("bob", room + "/instructions", put("Revised pruning."))).status).toBe(200);
    expect((await gateway.request("bob", room + "/notes", put("Revised notes."))).status).toBe(200);

    const forecast = await uploadText(gateway, "alice", files, "forecast.txt", "Quince forecast.");
    const next = gateway.callCount();
    gateway.script("Orchard rechecked.");
    await roomRound(gateway, "alice", room, "second", "Orchard rechecked.");
    expect(gateway.prompt(next)).toContain("## Room instructions\nRevised pruning.");
    expect(gateway.prompt(next)).toContain("## Room notes\nRevised notes.");
    expect(gateway.prompt(next)).toContain(`forecast.txt (${forecast.id}, 16 bytes)\nQuince forecast.`);
  } finally {
    await gateway.close();
  }
}, 20_000);

function toolResults(gateway: Gateway) {
  return gateway.requests.at(-1)?.messages.flatMap((result) => {
    if (result.role !== "toolResult") return [];
    return [{
      name: result.toolName,
      isError: result.isError,
      text: result.content.map((block) => block.type === "text" ? block.text : "").join(""),
    }];
  });
}

it("lists and reads the current room files while keeping Main and other rooms private", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true, extraYaml: "codemode: true", fauxLimits: { contextWindow: 32_000 } });
  try {
    const { room } = await createRoom(gateway, "alice", "Orchard");
    const { room: other } = await createRoom(gateway, "alice", "Workshop");
    const files = room + "/files";
    expect((await gateway.request("alice", room + "/members", jsonPost({ userId: gateway.accountId("bob") }))).status).toBe(200);
    await addPilot(gateway, "alice", room);
    const foreign = await uploadText(gateway, "alice", other + "/files", "workshop.txt", "Citrine gauge.");
    const ledgerText = "x".repeat(4001) + "Ledger ends with seven pears.";
    const ledger = await uploadText(gateway, "bob", files, "ledger.txt", ledgerText);
    const empty = await uploadText(gateway, "bob", files, "empty.txt", "");
    const mp4 = await uploadText(gateway, "bob", files, "harvest.mp4", "fake mp4 bytes", "video/mp4");
    const mov = await uploadText(gateway, "bob", files, "tour.mov", "fake mov bytes", "video/quicktime");
    const privateIds: string[] = [];
    for (const [user, word] of [["alice", "PERSIMMON"], ["bob", "KUMQUAT"]] as const) {
      const media = upload("private-" + user + ".txt", word);
      media.body.set("agentId", "pilot");
      media.body.set("sessionId", "durable-main");
      const response = await gateway.request(user, "/api/media/upload", media);
      expect(response.status).toBe(200);
      const { path, mimeType, filename } = await response.json() as { path: string; mimeType: string; filename: string };
      const basename = path.split("/").at(-1)!;
      privateIds.push(basename.replace(/\.txt$/, ""));
      const main = gateway.callCount();
      gateway.script("Private file checked.");
      expect((await gateway.send(user, "Check my attachment.", {
        clientSendId: user + "-main", attachments: [{ path, mimeType, filename }],
      })).status).toBe(202);
      expect(JSON.stringify(gateway.requests[main])).toContain(word);
      for (const tool of gateway.offeredTools(main)) expect(tool).not.toMatch(/^room_files?_+/);
    }

    const first = gateway.callCount();
    const forbidden = [...privateIds, foreign.id, "../ledger"];
    const roomList = await gateway.request("bob", files);
    const listed = await roomList.text();
    expect(listed).not.toMatch(/PERSIMMON|KUMQUAT|Citrine gauge|private-alice|private-bob|workshop\.txt/);
    for (const fileId of forbidden) {
      expect((await gateway.request("bob", files + "/" + encodeURIComponent(fileId))).status).toBe(404);
    }
    gateway.script([
      { tool: "room_files_list" },
      { tool: "room_file_read", args: { fileId: ledger.id } },
      { tool: "room_file_read", args: { fileId: empty.id } },
      { tool: "room_file_read", args: { fileId: mp4.id } },
      { tool: "room_file_read", args: { fileId: mov.id } },
      ...forbidden.map((fileId) => ({ tool: "room_file_read", args: { fileId } })),
    ], "Room files checked.");
    await roomRound(gateway, "bob", room, "reads", "Room files checked.");

    const offered = gateway.offeredTools(first);
    expect(offered).toEqual(expect.arrayContaining([
      "room_files_list", "room_file_read", "read", "write", "edit", "bash", "codemode", "send_file",
    ]));
    expect(JSON.stringify(gateway.requests.slice(first))).not.toMatch(/PERSIMMON|KUMQUAT|Citrine gauge|private-alice|private-bob|workshop\.txt/);

    const results = toolResults(gateway);
    expect(results).toHaveLength(9);
    expect(results?.[0]).toMatchObject({ name: "room_files_list", isError: false });
    const listing = JSON.parse(results?.[0]?.text ?? "") as { items: { id: string; path: string }[] };
    const pathOf = (id: string) => listing.items.find((item) => item.id === id)?.path ?? "";
    expect(listing).toEqual({ items: [
      { id: ledger.id, name: "ledger.txt", size: 4030, mimeType: "text/plain", createdAt: expect.any(Number), extracted: true, path: pathOf(ledger.id) },
      { id: empty.id, name: "empty.txt", size: 0, mimeType: "text/plain", createdAt: expect.any(Number), extracted: false, path: pathOf(empty.id) },
      { id: mp4.id, name: "harvest.mp4", size: 14, mimeType: "video/mp4", createdAt: expect.any(Number), extracted: false, path: pathOf(mp4.id) },
      { id: mov.id, name: "tour.mov", size: 14, mimeType: "video/quicktime", createdAt: expect.any(Number), extracted: false, path: pathOf(mov.id) },
    ] });
    for (const [item, bytes] of [[ledger, ledgerText], [empty, ""], [mp4, "fake mp4 bytes"], [mov, "fake mov bytes"]] as const) {
      expect(isAbsolute(pathOf(item.id))).toBe(true);
      expect(await readFile(pathOf(item.id), "utf8")).toBe(bytes);
    }
    expect(results?.slice(1, 5)).toEqual([
      { name: "room_file_read", isError: false, text: ledgerText },
      { name: "room_file_read", isError: false, text: `No text available. Binary file at ${pathOf(empty.id)}.` },
      { name: "room_file_read", isError: false, text: `No text available. Binary file at ${pathOf(mp4.id)}.` },
      { name: "room_file_read", isError: false, text: `No text available. Binary file at ${pathOf(mov.id)}.` },
    ]);
    expect(results?.slice(5)).toEqual(forbidden.map(() => ({
      name: "room_file_read", isError: true, text: expect.stringContaining("File not found"),
    })));
  } finally {
    await gateway.close();
  }
}, 20_000);

it("creates text files in the owner's project and returns the final name after a clash", async () => {
  const gateway = await startDurableTestGateway({ multiUser: true });
  try {
    const { room, project } = await createRoom(gateway, "alice", "Orchard");
    const files = room + "/files";
    expect((await gateway.request("alice", room + "/members", jsonPost({ userId: gateway.accountId("bob") }))).status).toBe(200);
    await addPilot(gateway, "alice", room);
    const original = await uploadText(gateway, "bob", files, "brief.txt", "Pear forecast.");

    gateway.script(
      { tool: "room_file_create", args: { name: "brief.txt", text: "A ripe quince." } },
      { tool: "room_file_create", args: { name: "brief.txt", text: "A ripe quince." } },
      { tool: "room_file_create", args: { name: "unsupported.zip", text: "No archive." } },
      { tool: "room_file_create", args: { name: "unsupported.pdf", text: "No PDF." } },
      "Orchard brief drafted.",
    );
    await roomRound(gateway, "bob", room, "create", "Orchard brief drafted.");
    const results = toolResults(gateway);
    expect(results).toHaveLength(4);
    expect(results?.map(({ isError }) => isError)).toEqual([false, false, true, true]);
    const added = JSON.parse(results?.[0]?.text ?? "") as { id: string; name: string };
    expect(added).toMatchObject({ id: expect.any(String), name: "brief (2).txt" });
    expect(JSON.parse(results?.[1]?.text ?? "")).toMatchObject({ id: added.id, name: added.name });
    expect(await (await gateway.request("alice", project + "/files")).json()).toMatchObject({ items: [
      { id: original.id, name: "brief.txt", extracted: true },
      { id: added.id, name: "brief (2).txt", mimeType: "text/plain", size: 14, extracted: true },
    ] });
    expect(await (await gateway.request("bob", files + "/" + added.id)).text()).toBe("A ripe quince.");
  } finally {
    await gateway.close();
  }
}, 20_000);

it.each([
  { mode: "multi-user", owner: "alice", member: "bob" },
  { mode: "single-user", owner: "local", member: "local" },
] as const)("updates a shared text file in place in $mode mode", async ({ mode, owner, member }) => {
  const multiUser = mode === "multi-user";
  const gateway = await startDurableTestGateway({ multiUser });
  try {
    const { room, project } = await createRoom(gateway, owner, "Orchard");
    const files = room + "/files";
    if (multiUser) {
      expect((await gateway.request(owner, room + "/members", jsonPost({ userId: gateway.accountId(member) }))).status).toBe(200);
    }
    await addPilot(gateway, owner, room);
    const briefing = await uploadText(gateway, member, files, "brief.txt", "Pears for Friday.");
    const image = await gateway.request(member, files, upload("plot.png", "Plot bytes.", "image/png"));
    expect(image.status).toBe(201);
    const plot = await image.json() as { id: string };
    gateway.script(
      { tool: "room_file_read", args: { fileId: briefing.id } },
      { tool: "room_file_create", args: { name: "yield.txt", text: "Yield: 7 pears." } },
      "Recorded first yield.",
    );
    await roomRound(gateway, member, room, "seed", "Recorded first yield.");
    expect(gateway.prompt(0)).toContain(`brief.txt (${briefing.id}, 17 bytes)\nPears for Friday.`);
    const initial = toolResults(gateway);
    expect(initial?.[0]).toEqual({ name: "room_file_read", isError: false, text: "Pears for Friday." });
    const draft = JSON.parse(initial?.[1]?.text ?? "") as { id: string };
    const before = await gateway.request(member, files + "/" + draft.id);
    expect(await before.text()).toBe("Yield: 7 pears.");

    const updated = "Yield: 12 pears. 🍐";
    gateway.script(
      { tool: "room_file_update", args: { fileId: draft.id, text: updated } },
      { tool: "room_file_update", args: { fileId: plot.id, text: "Replace the plot." } },
      { tool: "room_file_read", args: { fileId: draft.id } },
      "Revised the yield.",
    );
    await roomRound(gateway, owner, room, "update", "Revised the yield.");
    const results = toolResults(gateway)?.slice(-3);
    expect(results?.[0]).toMatchObject({ name: "room_file_update", isError: false });
    expect(JSON.parse(results?.[0]?.text ?? "")).toMatchObject({ id: draft.id, name: "yield.txt" });
    expect(results?.[1]).toEqual({ name: "room_file_update", isError: true, text: expect.stringMatching(/create a new file/i) });
    expect(results?.[2]).toEqual({ name: "room_file_read", isError: false, text: updated });
    const download = await gateway.request(member, files + "/" + draft.id);
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="yield.txt"');
    expect(await download.text()).toBe(updated);
    expect(await (await gateway.request(member, files + "/" + plot.id)).text()).toBe("Plot bytes.");
    expect(await (await gateway.request(owner, project + "/files")).json()).toMatchObject({ items: [
      { id: briefing.id }, { id: plot.id }, { id: draft.id, name: "yield.txt", size: 21, extracted: true },
    ] });

    const next = gateway.callCount();
    gateway.script("Read the revised yield.");
    await roomRound(gateway, member, room, "verify", "Read the revised yield.");
    expect(gateway.prompt(next)).toContain(`yield.txt (${draft.id}, 21 bytes)\n${updated}`);
    expect(gateway.prompt(next)).not.toContain("Yield: 7 pears.");
  } finally {
    await gateway.close();
  }
}, 20_000);

it("stores the tool call count on the room answer and projects it into the feed", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const { room, project } = await createRoom(gateway, "local", "Orchard");
    await addPilot(gateway, "local", room);
    gateway.script(
      [{ tool: "room_files_list", id: "inventory" }, { tool: "room_notes_append", id: "note", args: { text: "Pears are ripe." } }],
      "Inventory checked.",
    );
    await roomRound(gateway, "local", room, "count", "Inventory checked.");
    const { items } = await (await gateway.request("local", room + "/feed")).json() as FeedWindow;
    const answer = items.at(-1)!;
    expect(answer).toMatchObject({ role: "assistant", toolCallCount: 2 });
    expect(gateway.roomMessage(project.split("/").at(-1)!, answer.id)).toMatchObject({
      source: { agentId: "pilot", ref: { toolCalls: 2 } },
    });
  } finally {
    await gateway.close();
  }
});

it("appends an agent-attributed note to the room project", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const { room, project } = await createRoom(gateway, "local", "Orchard");
    await addPilot(gateway, "local", room);
    gateway.script({ tool: "room_notes_append", args: { text: "Quinces are ripe." } }, "Notes updated.");
    await roomRound(gateway, "local", room, "notes", "Notes updated.");
    expect(await (await gateway.request("local", project + "/notes")).json()).toEqual({
      text: expect.stringMatching(/^- \[(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [1-9]\d? · pilot\] Quinces are ripe\.\n$/),
    });
  } finally {
    await gateway.close();
  }
});

function solidPng(width: number, height: number) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x7f)]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

function uploadBytes(name: string, bytes: Buffer<ArrayBuffer>, type: string) {
  const body = new FormData();
  body.set("file", new File([bytes], name, { type }));
  return { method: "POST", body };
}

function toolResultBlocks(gateway: Gateway) {
  return gateway.requests.at(-1)?.messages.flatMap((result) => result.role === "toolResult" ? [result.content] : []) ?? [];
}

it("returns an image room file as an image the agent can see", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const { room } = await createRoom(gateway, "local", "Orchard");
    await addPilot(gateway, "local", room);
    const response = await gateway.request("local", room + "/files", uploadBytes("tree.png", solidPng(8, 6), "image/png"));
    expect(response.status).toBe(201);
    const { id } = await response.json() as { id: string };
    gateway.script({ tool: "room_file_read", args: { fileId: id } }, "The tree is grey.");
    await roomRound(gateway, "local", room, "image", "The tree is grey.");
    const [blocks] = toolResultBlocks(gateway);
    const image = blocks?.find((block) => block.type === "image");
    expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
    const sent = Buffer.from((image as { data: string }).data, "base64");
    expect(sent.subarray(1, 4).toString()).toBe("PNG");
    expect(sent.readUInt32BE(16)).toBe(8);
    expect(sent.readUInt32BE(20)).toBe(6);
    expect(blocks?.find((block) => block.type === "text")).toMatchObject({ text: expect.stringContaining("tree.png") });
  } finally {
    await gateway.close();
  }
}, 20_000);

it("downscales an image larger than the model limits instead of refusing it", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const { room } = await createRoom(gateway, "local", "Orchard");
    await addPilot(gateway, "local", room);
    const response = await gateway.request("local", room + "/files", uploadBytes("panorama.png", solidPng(3000, 1500), "image/png"));
    const { id } = await response.json() as { id: string };
    gateway.script({ tool: "room_file_read", args: { fileId: id } }, "The panorama is wide.");
    await roomRound(gateway, "local", room, "large", "The panorama is wide.");
    const [blocks] = toolResultBlocks(gateway);
    const image = blocks?.find((block) => block.type === "image") as { data: string } | undefined;
    const sent = Buffer.from(image?.data ?? "", "base64");
    expect([sent.readUInt32BE(16), sent.readUInt32BE(20)]).toEqual([2000, 1000]);
    expect(blocks?.find((block) => block.type === "text")).toMatchObject({ text: expect.stringMatching(/3000x1500.*2000x1000/) });
  } finally {
    await gateway.close();
  }
}, 20_000);

it("answers a text error for an image that cannot be decoded and never shows another room's image", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const { room } = await createRoom(gateway, "local", "Orchard");
    const { room: other } = await createRoom(gateway, "local", "Workshop");
    await addPilot(gateway, "local", room);
    const upload = async (path: string, name: string, bytes: Buffer<ArrayBuffer>, type: string) => {
      const response = await gateway.request("local", path + "/files", uploadBytes(name, bytes, type));
      expect(response.status).toBe(201);
      return (await response.json() as { id: string }).id;
    };
    const broken = await upload(room, "broken.png", Buffer.from("not a png"), "image/png");
    const foreign = await upload(other, "gauge.png", solidPng(4, 4), "image/png");
    const diagram = await upload(room, "diagram.svg", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), "image/svg+xml");
    gateway.script(
      [{ tool: "room_file_read", args: { fileId: broken } }, { tool: "room_file_read", args: { fileId: foreign } },
        { tool: "room_file_read", args: { fileId: diagram } }],
      "Checked the pictures.",
    );
    await roomRound(gateway, "local", room, "broken", "Checked the pictures.");
    const results = gateway.requests.at(-1)?.messages.filter((message) => message.role === "toolResult") ?? [];
    expect(results.map((result) => [result.isError, result.content.map((block) => block.type)])).toEqual([
      [true, ["text"]], [true, ["text"]], [false, ["text"]],
    ]);
    expect(results[0]?.content[0]).toMatchObject({ text: expect.stringMatching(/\S/) });
    expect(results[1]?.content[0]).toMatchObject({ text: expect.stringContaining("File not found") });
    expect(results[2]?.content[0]).toMatchObject({ text: expect.stringContaining("No text available.") });
  } finally {
    await gateway.close();
  }
}, 20_000);

it("attaches workspace GIF bytes and returns the original file on retry", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const { room } = await createRoom(gateway, "local", "Orchard");
    await addPilot(gateway, "local", room);
    const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
    await writeFile(join(gateway.home, "agents", "pilot", "orchard.gif"), gif);

    const attach = { tool: "room_file_attach", args: { path: "orchard.gif" } };
    gateway.script(attach, attach, "Orchard GIF shared.");
    await roomRound(gateway, "local", room, "attach", "Orchard GIF shared.");
    const results = toolResults(gateway);
    expect(results?.map(({ isError }) => isError)).toEqual([false, false]);
    const added = JSON.parse(results![0]!.text) as { id: string };
    expect(added).toEqual({ id: expect.any(String), name: "orchard.gif", status: "added" });
    expect(JSON.parse(results![1]!.text)).toEqual({ id: added.id, name: "orchard.gif", status: "already_in_project" });
    const files = room + "/files";
    expect(await (await gateway.request("local", files)).json()).toMatchObject({ items: [
      { id: added.id, name: "orchard.gif", mimeType: "image/gif", size: gif.length, extracted: false },
    ] });
    expect(Buffer.from(await (await gateway.request("local", files + "/" + added.id)).arrayBuffer())).toEqual(gif);
  } finally {
    await gateway.close();
  }
}, 20_000);

it("matches human upload metadata and downloads for large HTML and video", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const { room } = await createRoom(gateway, "local", "Orchard");
    await addPilot(gateway, "local", room);
    const files = room + "/files";
    const { getConversationFiles } = await import("../media/conversation-files.js");
    const folder = getConversationFiles("pilot", "room:" + room.split("/").at(-1)).hostPath;
    const html = "<h1>Orchard plans</h1>".padEnd(500 * 1024, " ");
    const movie = new Uint8Array(25 * 1024 * 1024).fill(42);
    const fixtures = [
      { name: "plans.html", source: join(folder, "source.html"), data: html, mimeType: "text/html", extracted: true, size: 512000 },
      { name: "recording.mp4", source: join(gateway.home, "agents", "pilot", "recording.mp4"), data: movie, mimeType: "video/mp4", extracted: false, size: 26214400 },
    ];
    for (const { source, data } of fixtures) await writeFile(source, data);
    gateway.script(...fixtures.map(({ name, source }) => ({ tool: "room_file_attach", args: { path: source, name } })), "Shared plans and recording.");
    await roomRound(gateway, "local", room, "attach", "Shared plans and recording.");
    const results = toolResults(gateway);
    expect(results?.map(({ isError }) => isError)).toEqual([false, false]);
    const attached = (await (await gateway.request("local", files)).json() as { items: { id: string }[] }).items;
    for (const [index, { name, data, mimeType, extracted, size }] of fixtures.entries()) {
      const body = new FormData();
      body.set("file", new File([data], name, { type: mimeType }));
      const uploaded = await gateway.request("local", files, { method: "POST", body });
      expect(uploaded.status).toBe(201);
      const human = await uploaded.json() as { id: string };
      expect(attached[index]).toMatchObject({ name, mimeType, extracted, size });
      const { items } = await (await gateway.request("local", files)).json() as { items: { id: string }[] };
      expect(items.find(({ id }) => id === human.id)).toMatchObject({ name, mimeType, extracted, size });
      const downloaded = await gateway.request("local", files + "/" + attached[index]!.id);
      expect(Buffer.from(await downloaded.arrayBuffer()).equals(Buffer.from(typeof data === "string" ? Buffer.from(data) : data))).toBe(true);
    }
    await writeFile(fixtures[0]!.source, "<h1>Revised orchard plans</h1>");
    gateway.script({ tool: "room_file_attach", args: { path: fixtures[0]!.source, name: "plans.html" } }, "Shared revised plans.");
    await roomRound(gateway, "local", room, "revise", "Shared revised plans.");
    expect(JSON.parse(toolResults(gateway)!.at(-1)!.text)).toMatchObject({ name: "plans (2).html", status: "added" });
  } finally {
    await gateway.close();
  }
}, 30_000);

it("refuses room attachments from outside allowed roots, secrets and invalid files", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const { room } = await createRoom(gateway, "local", "Orchard");
    await addPilot(gateway, "local", room);
    const workspace = join(gateway.home, "agents", "pilot");
    const outside = join(gateway.home, "outside.txt");
    await writeFile(outside, "Private fixture");
    await symlink(outside, join(workspace, "escape.txt"));
    await writeFile(join(workspace, ".env"), "INVENTED_FIXTURE=1");
    await mkdir(join(workspace, "folder.txt"));
    await writeFile(join(workspace, "unsupported.exe"), "Unsupported");
    await writeFile(join(workspace, "large.mp4"), "");
    await truncate(join(workspace, "large.mp4"), 25 * 1024 * 1024 + 1);
    const paths = [outside, "escape.txt", ".env", "folder.txt", "missing.txt", "unsupported.exe", "large.mp4"];
    gateway.script(...paths.map((path) => ({ tool: "room_file_attach", args: { path } })), "Checked attachment failures.");
    await roomRound(gateway, "local", room, "refuse", "Checked attachment failures.");
    const errors = ["workspace", "workspace", "Secret files", "regular file", "File not found", "unsupported", "25MB upload limit"];
    expect(toolResults(gateway)?.map(({ isError, text }) => ({ isError, text: text.toLowerCase() }))).toEqual(
      errors.map((error) => ({ isError: true, text: expect.stringContaining(error.toLowerCase()) })),
    );
    expect(await (await gateway.request("local", room + "/files")).json()).toEqual({ items: [] });
  } finally {
    await gateway.close();
  }
}, 30_000);

it("extracts a PDF attached by path for room file reads", async () => {
  const gateway = await startDurableTestGateway();
  try {
    const { room } = await createRoom(gateway, "local", "Orchard");
    await addPilot(gateway, "local", room);
    const pdf = await readFile(new URL("../media/__fixtures__/text-layer.pdf", import.meta.url));
    await writeFile(join(gateway.home, "agents", "pilot", "report.pdf"), pdf);
    gateway.script({ tool: "room_file_attach", args: { path: "report.pdf" } }, "Shared report.");
    await roomRound(gateway, "local", room, "attach", "Shared report.");
    const attached = JSON.parse(toolResults(gateway)!.at(-1)!.text) as { id: string };
    expect(attached).toMatchObject({ name: "report.pdf", status: "added" });
    expect(await (await gateway.request("local", room + "/files")).json()).toMatchObject({
      items: [{ id: attached.id, name: "report.pdf", mimeType: "application/pdf", extracted: true }],
    });
    gateway.script({ tool: "room_file_read", args: { fileId: attached.id } }, "Read report.");
    await roomRound(gateway, "local", room, "read", "Read report.");
    expect(toolResults(gateway)?.at(-1)).toMatchObject({
      isError: false, text: expect.stringContaining("TEXT LAYER FIXTURE WITH ENOUGH CONTENT TO SKIP OCR"),
    });
  } finally {
    await gateway.close();
  }
}, 20_000);
