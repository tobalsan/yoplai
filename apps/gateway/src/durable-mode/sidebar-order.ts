import { Hono, type Context } from "hono";
import { getAgent } from "../config/index.js";
import { removeGatewaySuffix } from "../relay/agent-id.js";
import { getLinkedGateways, isTrustedRequest } from "../relay/state.js";
import { SidebarOrderStore, sidebarOrderSchema, type SidebarOrder } from "./sidebar-order-store.js";
import { sidebarOrderSync } from "./sidebar-order-sync.js";
import { applySidebarLayout } from "./sidebar-ordering.js";
import { isRoomPinKey, roomPinPrefix } from "./sidebar-room-key.js";
import { durableModeTime } from "./store.js";

export function createSidebarOrderRoutes(deps: {
  dataDir: string;
  getUserId(c: Context): Promise<string | undefined>;
  isMultiUser(): boolean;
  getVisibleAgentIds(c: Context): Promise<string[]>;
}): Hono {
  const routes = new Hono();
  routes.on(["GET", "PUT"], "/me/sidebar-order", async (c) => {
    const userId = await deps.getUserId(c);
    if (deps.isMultiUser() && (!userId || userId === "local")) return c.json({ error: "Unauthorized" }, 401);
    const store = new SidebarOrderStore(deps.dataDir, userId);
    const localOnly = c.req.method === "GET" && c.req.query("local") === "1";
    const trusted = isTrustedRequest(c.req.header("origin"), c.req.header("x-forwarded-for"));
    if (c.req.method === "GET" && !localOnly && trusted) await sidebarOrderSync.reconcile(store);
    const visible = new Set(await deps.getVisibleAgentIds(c));
    const gatewayNames = localOnly ? [] : getLinkedGateways().map(({ name }) => name);
    const isVisible = (id: string) => !id.startsWith(roomPinPrefix) && (visible.has(id) ||
      (!getAgent(id) && removeGatewaySuffix(id, gatewayNames).gateway !== undefined));
    const filterVisible = (order: SidebarOrder, includeRooms: boolean) => ({
      ...order,
      agentIds: order.agentIds.filter(isVisible),
      pinned: (order.pinned ?? []).filter((id) => isVisible(id) || (includeRooms && isRoomPinKey(id))),
      groups: (order.groups ?? []).map((group) => ({ ...group, agentIds: group.agentIds.filter(isVisible) })),
    });
    if (c.req.method === "GET") return c.json(filterVisible(await store.read(), !localOnly));
    const body = sidebarOrderSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      const error = body.error.issues[0]?.path[0] === "updatedAt"
        ? "updatedAt must be a valid ISO timestamp"
        : "agentIds and pinned must contain non-empty strings, and groups must contain valid IDs, names, and agent IDs";
      return c.json({ error }, 400);
    }
    const { updatedAt } = body.data;
    const saved = await store.update((current) => {
      if (updatedAt !== undefined && durableModeTime(updatedAt) <= durableModeTime(current.updatedAt)) return current;
      return applySidebarLayout(
        current, body.data, isVisible, updatedAt === undefined ? isVisible : (id) => visible.has(id),
        updatedAt ?? new Date().toISOString(),
      );
    });
    if (updatedAt === undefined && trusted) await sidebarOrderSync.pushToLinks(saved);
    return c.json(filterVisible(saved, updatedAt === undefined));
  });
  return routes;
}
