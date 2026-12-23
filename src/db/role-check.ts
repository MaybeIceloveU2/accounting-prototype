import { sql } from "drizzle-orm";
import type { Db } from "../ledger.ts";

/** The owner can switch off the triggers that protect the ledger, so the app and its commands refuse to be it. */
export async function refuseOwner(db: Db): Promise<void> {
  const { rows: [table] } = await db.execute<{ owned: boolean }>(sql`
    SELECT pg_has_role(relowner, 'MEMBER') AS owned FROM pg_class WHERE oid = to_regclass('public.journal_entries')`);
  if (table?.owned) throw new Error("DATABASE_URL must use the role accounting_app, not the owner of the database");
}
