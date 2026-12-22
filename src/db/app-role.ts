import pg from "pg";

export const APP_ROLE = "accounting_app";

/**
 * Lets the role of the app log in with the password in `appUrl`. A migration creates the role, but
 * passwords do not belong in migrations.
 */
export async function setAppPassword(ownerUrl: string, appUrl: string): Promise<void> {
  const { username, password } = new URL(appUrl);
  if (username !== APP_ROLE) throw new Error(`DATABASE_URL must use the role ${APP_ROLE}`);
  if (!password) throw new Error("DATABASE_URL has no password");

  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query(`ALTER ROLE ${APP_ROLE} LOGIN PASSWORD ${pg.escapeLiteral(decodeURIComponent(password))}`);
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  const { OWNER_DATABASE_URL, DATABASE_URL } = process.env;
  if (!OWNER_DATABASE_URL || !DATABASE_URL) throw new Error("OWNER_DATABASE_URL and DATABASE_URL must be set");
  await setAppPassword(OWNER_DATABASE_URL, DATABASE_URL);
}
