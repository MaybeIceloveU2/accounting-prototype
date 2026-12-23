import { asc, eq, sql } from "drizzle-orm";
import { sessions, users } from "../db/schema.ts";
import type { Db } from "../ledger.ts";
import { hashPassword } from "./password.ts";
import type { UserRole } from "./session.ts";

// All of this needs the owner of the database. The role of the app has no right to change users.

export async function addUser(db: Db, { username, role, password }: { username: string; role: UserRole; password: string }): Promise<void> {
  if (!/^[a-z0-9._-]{2,32}$/.test(username)) {
    throw new Error("Invalid username: use 2 to 32 of the characters a-z, 0-9, dot, hyphen and underscore");
  }
  const added = await db.insert(users).values({ username, role, passwordHash: await hashPassword(password) })
    .onConflictDoNothing().returning({ id: users.id });
  if (added.length === 0) throw new Error(`User ${username} already exists`);
}

/** Changes a user, and ends the sessions when asked to. */
async function update(db: Db, username: string, values: Partial<typeof users.$inferInsert>, endSessions: boolean): Promise<void> {
  await db.transaction(async (tx) => {
    const [user] = await tx.update(users).set(values).where(eq(users.username, username)).returning({ id: users.id });
    if (!user) throw new Error(`There is no user ${username}`);
    if (endSessions) await tx.delete(sessions).where(eq(sessions.userId, user.id));
  });
}

export async function changePassword(db: Db, username: string, password: string): Promise<void> {
  await update(db, username, { passwordHash: await hashPassword(password) }, true);
}

/** Enabling a user also ends a lock after too many wrong passwords. */
export async function changeUser(db: Db, username: string, change: { role: UserRole } | { disabled: boolean }): Promise<void> {
  if ("role" in change) await update(db, username, change, false);
  else if (change.disabled) await update(db, username, { disabledAt: new Date() }, true);
  else await update(db, username, { disabledAt: null, failedLogins: 0, lockedUntil: null }, false);
}

export async function listUsers(db: Db) {
  return db.select({
    username: users.username, role: users.role,
    state: sql<string>`CASE WHEN ${users.disabledAt} IS NOT NULL THEN 'disabled' WHEN ${users.lockedUntil} > now() THEN 'locked' ELSE 'active' END`,
  }).from(users).orderBy(asc(users.username));
}
