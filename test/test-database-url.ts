/** The test database is dropped on every run, so refuse any name that is not clearly a test one. */
export function testDatabaseUrl(value = process.env.TEST_DATABASE_URL): string {
  if (!value || !new URL(value).pathname.endsWith("_test")) {
    throw new Error("TEST_DATABASE_URL must be set to a database whose name ends with _test");
  }
  return value;
}

/** The test database, opened with the role of the app. Roles are shared with the development database, so its password stays the same. */
export function appDatabaseUrl(): string {
  const url = new URL(testDatabaseUrl());
  const app = new URL(process.env.DATABASE_URL ?? "");
  url.username = app.username;
  url.password = app.password;
  return url.href;
}
