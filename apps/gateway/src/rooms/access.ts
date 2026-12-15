import { localDisplay } from "../local-user/profile.js";
import { getEligibleAccount, getMultiUserRuntime } from "@yoplai/extension-multi-user/runtime-state";

export function canUseRooms(userId: string | undefined, multiUser = !!getMultiUserRuntime()): boolean {
  if (!multiUser) return userId === undefined;
  if (userId === undefined) return false;
  const runtime = getMultiUserRuntime();
  return !!runtime && !!getEligibleAccount(runtime.db, userId, { approvalBypass: "superadmin" });
}

export function roomPerson(id: string): { id: string; name: string; image: string | null } {
  if (id === "local") return { id, ...localDisplay() };
  const person = getMultiUserRuntime()?.db.prepare("SELECT name, image FROM user WHERE id = ?").get(id) as
    { name: string; image: string | null } | undefined;
  return { id, name: person?.name || "Unknown user", image: person?.image ?? null };
}
