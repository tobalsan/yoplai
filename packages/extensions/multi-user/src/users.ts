import type Database from "better-sqlite3";

export type EligibleAccount = { id: string; email: string; role: string };

type UserRow = { id: string; email: string; approved: number; role: string; banned: number };

export const USER_ROLES = ["superadmin", "admin", "user"] as const;

type AdminUserRow = UserRow & {
  name: string;
  image: string | null;
  emailVerified: number;
  createdAt: number | string;
  updatedAt: number | string;
  banReason: string | null;
  banExpires: number | string | null;
};

const ADMIN_USER_FIELDS = "id, name, email, emailVerified, image, role, approved, createdAt, updatedAt, banned, banReason, banExpires";

function toAdminUser(row: AdminUserRow) {
  return {
    ...row,
    emailVerified: Boolean(row.emailVerified),
    approved: Boolean(row.approved),
    banned: Boolean(row.banned),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    banExpires: row.banExpires === null ? null : new Date(row.banExpires).toISOString(),
  };
}

export function listUsers(db: Database.Database) {
  const users = (db.prepare(`SELECT ${ADMIN_USER_FIELDS} FROM user`).all() as AdminUserRow[]).map(toAdminUser);
  return { users, total: users.length };
}

export function getUser(db: Database.Database, id: string) {
  const row = db.prepare(`SELECT ${ADMIN_USER_FIELDS} FROM user WHERE id = ?`).get(id) as AdminUserRow | undefined;
  return row && toAdminUser(row);
}

export function updateUser(db: Database.Database, id: string, changes: { approved?: boolean; role?: typeof USER_ROLES[number] }) {
  const role = changes.role ?? null;
  const approved = changes.approved === undefined ? null : Number(changes.approved);
  const updatedAt = role === null ? null : Date.now();
  const row = db.prepare(`
    UPDATE user SET approved = COALESCE(?, approved), role = COALESCE(?, role), updatedAt = COALESCE(?, updatedAt)
    WHERE id = ? RETURNING ${ADMIN_USER_FIELDS}
  `).get(approved, role, updatedAt, id) as AdminUserRow | undefined;
  return row && toAdminUser(row);
}

/**
 * Fresh (database) lookup of an account that may use the platform: exists, not
 * banned, and approved or admin/superadmin. Returns undefined otherwise.
 */
export function getEligibleAccount(db: Database.Database, userId: string, options?: { approvalBypass: "superadmin" }): EligibleAccount | undefined {
  const user = db.prepare("SELECT id, email, approved, role, banned FROM user WHERE id = ?").get(userId) as UserRow | undefined;
  const bypassRoles = options?.approvalBypass === "superadmin" ? ["superadmin"] : ["admin", "superadmin"];
  if (!user || user.banned || (!user.approved && !bypassRoles.includes(user.role))) return undefined;
  return { id: user.id, email: user.email, role: user.role };
}
