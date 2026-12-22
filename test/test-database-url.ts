/** The test database is dropped on every run, so refuse any name that is not clearly a test one. */
export function testDatabaseUrl(value = process.env.TEST_DATABASE_URL): string {
  if (!value || !new URL(value).pathname.endsWith("_test")) {
    throw new Error("TEST_DATABASE_URL must be set to a database whose name ends with _test");
  }
  return value;
}
