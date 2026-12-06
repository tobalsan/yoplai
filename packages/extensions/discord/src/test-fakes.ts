import type { CarbonClient, DiscordClientConfig, MessageHandler, ReadyHandler, ThreadHandler } from "./client.js";

export class FakeDiscord {
  readonly channels = new Map<string, unknown>();
  readonly resources = new Map<string, unknown>();
  readonly failures = new Map<string, number>();
  readonly threadMessages = new Map<string, unknown[]>();
  readonly posts: { channel: string; body: unknown }[] = [];
  readonly requests: { method: string; path: string }[] = [];
  private config?: DiscordClientConfig;

  connect = (config: DiscordClientConfig) => {
    this.config = config;
    return this.client;
  };

  readonly client = {
    rest: {
      get: async (path: string) => {
        const response = this.respond("GET", path);
        if (!response.ok) throw new Error(`Discord returned ${response.status}`);
        return response.json();
      },
      post: async (path: string, options: { body: unknown }) => this.respond("POST", path, options.body).json(),
      put: async (path: string) => { this.requests.push({ method: "PUT", path }); },
      delete: async (path: string) => { this.requests.push({ method: "DELETE", path }); },
    },
    handleDeployRequest: async () => undefined,
  } as unknown as CarbonClient;

  ready(id = "900") {
    return this.config?.onReady?.({ user: { id, username: "garden-bot" } } as Parameters<ReadyHandler>[0], this.client);
  }

  message(data: Record<string, unknown>) {
    return this.config?.onMessage?.(data as Parameters<MessageHandler>[0], this.client);
  }

  thread(data: Record<string, unknown>) {
    return this.config?.onThreadCreate?.(data as Parameters<ThreadHandler>[0], this.client);
  }

  fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input.toString());
    const path = url.pathname.replace(/^\/api\/v10/, "") + url.search;
    return this.respond(init?.method ?? "GET", path, init?.body ? JSON.parse(String(init.body)) : undefined);
  };

  private respond(method: string, path: string, body?: unknown): Response {
    this.requests.push({ method, path });
    const failure = this.failures.get(path);
    if (failure) return new Response(null, { status: failure });
    if (method === "GET" && this.resources.has(path)) return Response.json(this.resources.get(path));
    const channel = /^\/channels\/([^/?]+)$/.exec(path)?.[1];
    if (method === "GET" && channel && this.channels.has(channel)) {
      return Response.json(this.channels.get(channel));
    }
    const messageChannel = /^\/channels\/([^/]+)\/messages(?:\?|$)/.exec(path)?.[1];
    if (method === "GET" && messageChannel) {
      return Response.json(this.threadMessages.get(messageChannel) ?? []);
    }
    if (method === "POST" && messageChannel) {
      this.posts.push({ channel: messageChannel, body });
      return Response.json({ id: "980" });
    }
    return new Response(null, { status: 404 });
  }
}
