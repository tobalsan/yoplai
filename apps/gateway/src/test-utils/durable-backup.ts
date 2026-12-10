import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { DmChannelInput, ExtensionContext, FeedWindow } from "@yoplai/shared";
import { expect } from "vitest";
import { startDurableTestGateway } from "./durable-gateway.js";

export const backupRoute = "/api/admin/durable/backup";
const cli = fileURLToPath(new URL("../cli/index.ts", import.meta.url));

export function restore(home: string, backup: string) {
  return promisify(execFile)(process.execPath, ["--import", "tsx", "--conditions=development", cli, "durable", "restore", backup], {
    env: { ...process.env, YOPLAI_HOME: home }, timeout: 15_000,
  });
}

export function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

export function post(body: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

type Gateway = Awaited<ReturnType<typeof startDurableTestGateway>>;
export const mainFeed = "/api/agents/pilot/feed";

export async function takeBackup(gateway: Gateway, user: Parameters<Gateway["request"]>[0] = "local") {
  const response = await gateway.request(user, backupRoute, { method: "POST" });
  expect(response.status, await response.clone().text()).toBe(200);
  const { folder, manifest } = await response.json();
  return { root: path.join(gateway.home, "backups", folder), manifest };
}

export async function feed(gateway: Gateway, route = mainFeed, user: Parameters<Gateway["request"]>[0] = "local") {
  const response = await gateway.request(user, route);
  expect(response.status).toBe(200);
  return (await response.json() as FeedWindow).items;
}

export const channelInput: DmChannelInput = {
  agentId: "pilot", owner: "local", surface: "slack", requestId: "basil-delivery",
  actor: { surface: "slack", team: "garden", id: "gardener", name: "Morgan" },
  route: { sink: "slack", destination: { channel: "seed-count" }, ingress: {
    surface: "slack", team: "garden", botKey: "pilot", channel: "seed-count",
  } },
  text: "Check the seedlings.",
};

export async function deliveryGateway(options: Parameters<typeof startDurableTestGateway>[0], receipt?: string) {
  let ctx!: ExtensionContext;
  const posts: string[] = [];
  const gateway = await startDurableTestGateway({
    ...options,
    startChannels(context) {
      ctx = context;
      ctx.registerChannelOwnerResolver?.("slack", () => "local");
      ctx.registerDeliverySink("slack", async ({ text }) => {
        posts.push(text);
        if (receipt) return { receipt };
      });
    },
  });
  return { ...gateway, posts, submit: () => ctx.submitChannelInput!(channelInput) };
}

export async function createRoom(gateway: Gateway) {
  const project = await gateway.request("local", "/api/chat-projects", post({ name: "Orchard" }));
  expect(project.status).toBe(201);
  const { id } = await project.json();
  const route = "/api/rooms/" + id;
  expect((await gateway.request("local", route + "/agents", post({ agentId: "pilot" }))).ok).toBe(true);
  return { id, route };
}
