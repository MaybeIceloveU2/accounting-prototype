import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { sessions, userRole, users } from "../db/schema.ts";
import type { Db } from "../ledger.ts";
import { verifyPassword } from "./password.ts";

export type UserRole = (typeof userRole.enumValues)[number];
export type User = { id: number; username: string; role: UserRole };

const MOST_FAILURES = 5;
const LOCK_MINUTES = 15;
const SESSION_HOURS = 8;

// Belongs to nobody. Without it, an unknown name would be refused faster than a wrong password.
const NO_USER_HASH = "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const fromNow = (amount: number, unit: "minutes" | "hours") => sql`now() + ${`${amount} ${unit}`}::interval`;

/** Tells the audit log who does the rest of the transaction. */
export const actAs = (tx: Db, userId: number) => tx.execute(sql`SELECT set_config('app.user_id', ${String(userId)}, true)`);

/** Starts a session, or returns nothing. It does not say why, so nobody can find out which names exist. */
export async function login(db: Db, username: string, password: string): Promise<{ token: string } | undefined> {
  return db.transaction(async (tx) => {
    // The lock makes attempts for one user wait for each other, so none is left out of the count.
    const [user] = await tx
      .select({
        id: users.id, passwordHash: users.passwordHash, disabledAt: users.disabledAt, failedLogins: users.failedLogins,
        lockedUntil: users.lockedUntil, locked: sql<boolean>`coalesce(${users.lockedUntil} > now(), false)`,
      })
      .from(users).where(eq(users.username, username.trim().toLowerCase())).for("update");
    const correct = await verifyPassword(password, user?.passwordHash ?? NO_USER_HASH);
    if (!user || user.disabledAt || user.locked) return undefined;

    if (!correct) {
      // A lock that is over starts a new count.
      const failedLogins = user.lockedUntil ? 1 : user.failedLogins + 1;
      const lockedUntil = failedLogins >= MOST_FAILURES ? fromNow(LOCK_MINUTES, "minutes") : null;
      await tx.update(users).set({ failedLogins, lockedUntil }).where(eq(users.id, user.id));
      return undefined;
    }
    await actAs(tx, user.id);
    await tx.update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, user.id));
    await tx.delete(sessions).where(and(eq(sessions.userId, user.id), lte(sessions.expiresAt, sql`now()`)));
    const token = randomBytes(32).toString("base64url");
    await tx.insert(sessions).values({ tokenHash: hashOf(token), userId: user.id, expiresAt: fromNow(SESSION_HOURS, "hours") });
    return { token };
  });
}

/** The user of a session that has not ended. The role is read each time, so a change counts at once. */
export async function sessionUser(db: Db, token: string): Promise<User | undefined> {
  const [user] = await db
    .select({ id: users.id, username: users.username, role: users.role })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, hashOf(token)), gt(sessions.expiresAt, sql`now()`), isNull(users.disabledAt)));
  return user;
}

export async function logout(db: Db, token: string): Promise<void> {
  await db.transaction(async (tx) => {
    const user = await sessionUser(tx, token);
    if (!user) return;
    await actAs(tx, user.id);
    await tx.delete(sessions).where(eq(sessions.tokenHash, hashOf(token)));
  });
}
