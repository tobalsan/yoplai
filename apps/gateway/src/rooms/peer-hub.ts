import { randomUUID } from "node:crypto";
import { isPiSdk, type DeviceHello, type DeviceRoom } from "@mage/shared";
import { addGatewaySuffix } from "@mage/shared/agent-id-wire";
import { getActiveAgents, getAgent, getLoadedConfig } from "../config/index.js";
import { durableAgentEligible } from "../durable-mode/resolve.js";
import { portableAvatar } from "../server/agent-avatar.js";

export const ROOM_FRAME_BYTES = 9 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

export type RoomCapabilities = NonNullable<DeviceHello["rooms"]>;
export type RoomPeer = RoomCapabilities & {
  key: string;
  name: string;
  userId: string;
  canAccessAgent?: (id: string) => boolean | Promise<boolean>;
};
export type RoomDeviceEndpoint = {
  hub: RoomPeerHub;
  canAccessAgent: NonNullable<RoomPeer["canAccessAgent"]>;
  canUseRooms?: () => boolean;
};

export async function canLendAgent(id: string, access: RoomDeviceEndpoint["canAccessAgent"]) {
  if (getLoadedConfig()?.rooms?.lendAgents !== true || !/^[A-Za-z0-9_-]+$/.test(id)) return false;
  const agent = getAgent(id);
  // Pi installs the shared room tools. Extension runtimes manage their own tools.
  return durableAgentEligible(agent) && isPiSdk(agent.sdk) && await access(id);
}

export async function roomCapabilities(access: RoomDeviceEndpoint["canAccessAgent"]): Promise<RoomCapabilities> {
  if (!getLoadedConfig()?.rooms?.lendAgents) return { files: true };
  const agents = await Promise.all(getActiveAgents().map(async (agent) => {
    if (!await canLendAgent(agent.id, access)) return undefined;
    // Same order as the agent list: role first, then description.
    const description = agent.role?.trim() || agent.description?.trim() || undefined;
    return { id: agent.id, name: agent.name, ...(description && { description }), ...await portableAvatar(agent) };
  }));
  return { files: true, agents: agents.filter((agent) => agent !== undefined) };
}

/**
 * The avatar a browser shows for a lent agent: the lender's emoji, URL or inline image as advertised, else a
 * gateway-relative URL that loads the stored image on demand. The agent is in the query, not the path, because
 * the relay rewrites an agent path segment that ends in a relay target name.
 */
export function lentAvatar({ avatar }: { avatar?: string }, version: string | undefined, wireId: string, route: string) {
  if (avatar) return { avatar };
  return version ? { avatar: `${route}?agent=${encodeURIComponent(wireId)}&v=${encodeURIComponent(version)}` } : {};
}

export function roomDeviceName(deviceName: string | undefined) {
  return deviceName?.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 64) || "device";
}
export type RoomFrame = { op: string; [key: string]: unknown };
type Handler = (peer: RoomPeer, frame: RoomFrame, signal: AbortSignal) => unknown | Promise<unknown>;
type Connection = {
  peer: RoomPeer;
  send: (text: string) => boolean;
  sendBinary?: (bytes: Buffer) => Promise<boolean>;
  abort: AbortController;
};
type Pending = { connection: Connection; finish: (error?: Error, value?: unknown) => void };

export class PeerOfflineError extends Error {
  constructor() {
    super("Agent's gateway is offline");
  }
}

export class RoomFrameSizeError extends Error {
  constructor() {
    super("Linked room messages are limited to 9 MiB");
  }
}

function serialize(payload: DeviceRoom["payload"], requestId?: string): string {
  return JSON.stringify({ type: "room", requestId, payload } satisfies DeviceRoom);
}

export function fitsRoomFrame(payload: DeviceRoom["payload"]): boolean {
  return Buffer.byteLength(serialize(payload, "00000000-0000-0000-0000-000000000000")) <= ROOM_FRAME_BYTES;
}

/** Fit one text field while accounting for JSON escaping and UTF-8 bytes. */
export function fitRoomText(text: string, fits: (value: string) => boolean): string {
  if (fits(text)) return text;
  let low = 0;
  let high = text.length - 1;
  let best = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const end = /[\uD800-\uDBFF]/.test(text.charAt(middle - 1)) ? middle - 1 : middle;
    const candidate = text.slice(0, end) + `[truncated for linked gateway: ${text.length - end} characters omitted]`;
    if (fits(candidate)) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (!best) throw new RoomFrameSizeError();
  return best;
}

/** The two socket endpoints share request lifetimes and peer identity through this hub. */
export class RoomPeerHub {
  private readonly connections = new Map<string, Connection>();
  private readonly pending = new Map<string, Pending>();
  private readonly connected = new Set<(peer: RoomPeer) => void>();
  private readonly disconnected = new Set<(peer: RoomPeer) => void>();
  private handler?: Handler;
  private binaryHandler?: (peer: RoomPeer, bytes: Buffer, signal: AbortSignal) => void;

  peers(): RoomPeer[] {
    return [...this.connections.values()].map(({ peer }) => peer);
  }

  borrowableAgents(userId: string) {
    return this.peers().flatMap((peer) => peer.userId === userId ? (peer.agents ?? []).flatMap(({ id, avatarVersion, ...profile }) => {
      if (!/^[A-Za-z0-9_-]+$/.test(id)) return [];
      const wireId = addGatewaySuffix(id, peer.name);
      return [{ id: wireId, ...profile, ...lentAvatar(profile, avatarVersion, wireId, "/api/rooms/borrowable-avatar") }];
    }) : []);
  }

  /** The user's linked gateway that lends the agent with this wire ID (`iris@ridge`), and the agent's raw ID. */
  lender(userId: string, wireId: string) {
    for (const peer of this.peers()) {
      const agent = peer.userId === userId ? peer.agents?.find(({ id }) =>
        /^[A-Za-z0-9_-]+$/.test(id) && addGatewaySuffix(id, peer.name) === wireId) : undefined;
      if (agent) return { peer, agent: agent.id };
    }
  }

  onConnect(listener: (peer: RoomPeer) => void) {
    this.connected.add(listener);
    return () => { this.connected.delete(listener); };
  }

  onDisconnect(listener: (peer: RoomPeer) => void) {
    this.disconnected.add(listener);
    return () => { this.disconnected.delete(listener); };
  }

  onFrame(handler: Handler) {
    this.handler = handler;
    return () => { if (this.handler === handler) this.handler = undefined; };
  }

  onBinary(handler: NonNullable<RoomPeerHub["binaryHandler"]>) {
    this.binaryHandler = handler;
    return () => { if (this.binaryHandler === handler) this.binaryHandler = undefined; };
  }

  fileLink(key: string) {
    const connection = this.connections.get(key);
    if (!connection) throw new PeerOfflineError();
    const { peer, abort, sendBinary } = connection;
    return {
      peer, signal: abort.signal,
      send: (frame: RoomFrame) => this.sendTo(connection, { kind: "frame", frame }),
      request: <T>(frame: RoomFrame, timeoutMs?: number, onSent?: () => void) => this.requestTo<T>(connection, frame, timeoutMs, onSent),
      binary: async (bytes: Buffer) => !abort.signal.aborted && !!sendBinary &&
        await sendBinary(bytes) && !abort.signal.aborted,
    };
  }

  connect(peer: RoomPeer, send: Connection["send"], sendBinary?: Connection["sendBinary"]) {
    const previous = this.connections.get(peer.key);
    if (previous) this.disconnect(previous);
    const connection = { peer, send, sendBinary, abort: new AbortController() };
    this.connections.set(peer.key, connection);
    for (const listener of this.connected) listener(peer);
    return {
      close: () => this.disconnect(connection),
      receiveBinary: (bytes: Buffer) => {
        if (!connection.abort.signal.aborted) this.binaryHandler?.(peer, bytes, connection.abort.signal);
      },
      receive: (message: DeviceRoom) => {
        void this.receive(connection, message).catch((error: unknown) => {
          if (!connection.abort.signal.aborted) console.warn("[rooms] Could not respond on the device link", error);
        });
      },
    };
  }

  private disconnect(connection: Connection) {
    if (this.connections.get(connection.peer.key) !== connection) return;
    this.connections.delete(connection.peer.key);
    connection.abort.abort();
    for (const call of this.pending.values()) {
      if (call.connection === connection) call.finish(new PeerOfflineError());
    }
    for (const listener of this.disconnected) listener(connection.peer);
  }

  send(peer: string, frame: RoomFrame): boolean {
    const connection = this.connections.get(peer);
    return !!connection && this.sendTo(connection, { kind: "frame", frame });
  }

  async request<T = unknown>(peer: string, frame: RoomFrame, timeoutMs?: number): Promise<T> {
    const connection = this.connections.get(peer);
    if (!connection) throw new PeerOfflineError();
    return this.requestTo<T>(connection, frame, timeoutMs);
  }

  private requestTo<T>(connection: Connection, frame: RoomFrame, timeoutMs = REQUEST_TIMEOUT_MS, onSent?: () => void): Promise<T> {
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(value as T);
      };
      const timer = setTimeout(() => finish(new PeerOfflineError()), timeoutMs);
      timer.unref();
      this.pending.set(id, { connection, finish });
      try {
        if (this.sendTo(connection, { kind: "frame", frame }, id)) onSent?.();
        else finish(new PeerOfflineError());
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private sendTo(connection: Connection, payload: DeviceRoom["payload"], requestId?: string) {
    if (connection.abort.signal.aborted) return false;
    const text = serialize(payload, requestId);
    if (Buffer.byteLength(text) > ROOM_FRAME_BYTES) throw new RoomFrameSizeError();
    return connection.send(text);
  }

  private async receive(connection: Connection, { requestId, payload }: DeviceRoom) {
    if (connection.abort.signal.aborted) return;
    if (payload.kind !== "frame") {
      const call = requestId && this.pending.get(requestId);
      if (call && call.connection === connection) {
        if (payload.kind === "error") call.finish(new Error(payload.error));
        else call.finish(undefined, payload.value);
      }
      return;
    }

    try {
      const value = await this.handler?.(connection.peer, payload.frame, connection.abort.signal);
      if (requestId) this.sendTo(connection, { kind: "result", value }, requestId);
    } catch (error) {
      if (requestId) {
        const message = error instanceof Error ? error.message : "Linked room request failed";
        this.sendTo(connection, { kind: "error", error: message.slice(0, 1000) }, requestId);
      } else {
        console.warn("[rooms] Linked room notification failed", payload.frame.op, error);
      }
    }
  }
}
