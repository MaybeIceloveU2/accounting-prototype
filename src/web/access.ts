import { drizzle } from "drizzle-orm/node-postgres";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import pg from "pg";
import { cache } from "react";
import { actAs, login, logout, sessionUser, type User } from "../auth/session.ts";
import { refuseOwner } from "../db/role-check.ts";
import type { Db } from "../ledger.ts";

// The only way from a page to the database. It is not exported, so no page can forget to check the session.
let connection: Promise<Db> | undefined;

function database(): Promise<Db> {
  connection ??= (async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    // Without a listener, a restart of the database would stop the site.
    pool.on("error", (error) => console.error(error.message));
    const db = drizzle(pool);
    await refuseOwner(db);
    return db;
  })().catch((error: unknown) => {
    connection = undefined;
    throw error;
  });
  return connection;
}

const COOKIE = "session";
// Not `secure`, because the site is only served on this computer, without HTTPS. No `maxAge`, so
// closing the browser forgets it. The database ends the session after some hours anyway.
const COOKIE_OPTIONS = { httpOnly: true, sameSite: "strict", path: "/" } as const;

export const currentUser = cache(async (): Promise<User | undefined> => {
  const token = (await cookies()).get(COOKIE)?.value;
  return token ? sessionUser(await database(), token) : undefined;
});

/** The user of this request, or the login page. */
export const requireUser = async (): Promise<User> => (await currentUser()) ?? redirect("/login");

/** Reads for the user of this request, in one snapshot that cannot write. */
export async function readAsUser<T>(work: (db: Db) => Promise<T>): Promise<T> {
  await requireUser();
  return (await database()).transaction(work, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/**
 * Saves for the user of this request, in one transaction that the audit log puts in their name. Pages
 * offer this only to editors, but anybody can call an action, so the role is checked here.
 */
export async function writeAsEditor<T>(work: (db: Db, user: User) => Promise<T>): Promise<T> {
  const user = await requireUser();
  if (user.role !== "editor") throw new Error(`${user.username} may not save`);
  return (await database()).transaction(async (tx) => {
    await actAs(tx, user.id);
    return work(tx, user);
  });
}

export async function signIn(username: string, password: string): Promise<boolean> {
  const session = await login(await database(), username, password);
  if (!session) return false;
  await signOut();
  (await cookies()).set(COOKIE, session.token, COOKIE_OPTIONS);
  return true;
}

export async function signOut(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  if (token) await logout(await database(), token);
  jar.delete(COOKIE);
}
