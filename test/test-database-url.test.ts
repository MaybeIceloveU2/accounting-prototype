import { expect, test } from "vitest";
import { testDatabaseUrl } from "./test-database-url";

test("accepts a database whose name ends with _test", () => {
  const url = "postgresql://u:p@localhost:5433/accounting_test";
  expect(testDatabaseUrl(url)).toBe(url);
});

test.each([
  ["the development database", "postgresql://u:p@localhost:5433/accounting"],
  ["_test only in the query string", "postgresql://u:p@localhost:5433/accounting?x=_test"],
  ["no database name", "postgresql://u:p@localhost:5433"],
  ["an empty value", ""],
])("rejects %s", (_case, url) => {
  expect(() => testDatabaseUrl(url)).toThrow("TEST_DATABASE_URL");
});
