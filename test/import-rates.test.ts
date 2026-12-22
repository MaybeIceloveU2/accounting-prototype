import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, expect, test } from "vitest";
import { taxRates } from "../src/db/schema";
import { importRates } from "../src/import/rates";
import { pool, resetDatabase } from "./db";

const db = drizzle(pool);
const csv = (...rows: string[]) => new TextEncoder().encode(["tax,category,rate,valid_from,valid_to,source", ...rows].join("\n"));
const commit = { commit: true };
const saved = async () =>
  (await db.select().from(taxRates).orderBy(taxRates.id)).map(({ category, rate, validFrom, validTo }) => [category, rate, validFrom, validTo]);

beforeEach(resetDatabase);
afterAll(() => pool.end());

test("saves the rates of docs/tax-rates.csv", async () => {
  expect(await importRates(db, readFileSync("docs/tax-rates.csv"), commit)).toEqual({ committed: true, saved: 6, errors: [] });
  expect((await saved())[0]).toEqual(["standard", "7.00", "2024-10-01", "2027-09-30"]);
});

test("the file replaces all earlier rates, and a preview replaces nothing", async () => {
  await importRates(db, csv("vat,standard,9,2024-01-01,,typo"), commit);
  const corrected = csv("vat,standard,7,01/01/2567,30/09/2570,decree", "vat,standard,10,01/10/2570,,section 80");
  await importRates(db, corrected, { commit: false });
  expect(await saved()).toEqual([["standard", "9.00", "2024-01-01", null]]);
  await importRates(db, corrected, commit);
  expect(await saved()).toEqual([["standard", "7.00", "2024-01-01", "2027-09-30"], ["standard", "10.00", "2027-10-01", null]]);
});

test("reports every bad row and keeps the earlier rates", async () => {
  await importRates(db, csv("vat,standard,7,2024-01-01,,decree"), commit);
  const { committed, errors } = await importRates(db, csv(
    "vat,standard,7,2024-01-01,2024-12-31,a", "vat,standard,10,2024-12-31,,overlap", "vat,other,10,2024-12-31,,another category",
    "gst,standard,7,2024-01-01,,a", "vat,x,0,2024-01-01,,a", "vat,x,101,2024-01-01,,a", "vat,x,7,2024-01-02,2024-01-01,a", "vat,x,7,2024-01-01,,",
  ), commit);
  expect(committed).toBe(false);
  expect(errors).toEqual([
    { line: 3, message: expect.stringContaining("tax_rates_no_overlap") }, { line: 5, message: "Unknown tax: gst" },
    { line: 6, message: expect.stringContaining("tax_rates_rate") }, { line: 7, message: expect.stringContaining("tax_rates_rate") },
    { line: 8, message: "The rate ends before it starts" }, { line: 9, message: "Missing source" },
  ]);
  expect(await saved()).toHaveLength(1);
});

test("refuses a file without rates, because it would remove them all", async () => {
  expect(await importRates(db, csv(), commit)).toMatchObject({ committed: false, errors: [{ line: 1, message: "The file has no rates" }] });
});

test("PostgreSQL itself refuses a rate that ends before it starts", async () => {
  await expect(pool.query("INSERT INTO tax_rates (tax, category, rate, valid_from, valid_to, source) VALUES ('vat', 'x', 7, '2024-01-02', '2024-01-01', 'a')"))
    .rejects.toMatchObject({ constraint: "tax_rates_dates" });
});
