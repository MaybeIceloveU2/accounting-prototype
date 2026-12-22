import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { reconciliationNotes } from "../src/db/schema";
import { parseMoney } from "../src/money";
import { loadNotes, saveNote } from "../src/reconcile/notes";
import { pool, resetDatabase } from "./db";

const db = drizzle(pool);
const lines = (...entries: [string, string][]) =>
  entries.map(([accountCode, difference]) => ({ accountCode, difference: parseMoney(difference) }));

const INVOICE = lines(["1100", "-107.00"], ["4000", "100.00"]);
const WRONG = { cause: "their_error", note: "ลงซ้ำ" } as const;
const LATE = { cause: "timing", note: "ลงเดือนถัดไป" } as const;

beforeEach(resetDatabase);
afterAll(() => pool.end());

describe("causes of differences", () => {
  test("a cause belongs to one document", async () => {
    await saveNote(db, "INV-1", INVOICE, WRONG);
    const notes = await loadNotes(db);
    expect(notes.find("INV-1", INVOICE)).toEqual({ ...WRONG, current: true });
    expect(notes.find("INV-2", INVOICE)).toBeUndefined();
    expect(notes.find(null, INVOICE)).toBeUndefined();
  });

  test("the cause of an unexplained amount belongs to its account", async () => {
    await saveNote(db, null, lines(["3000", "0.01"]), WRONG);
    const notes = await loadNotes(db);
    expect(notes.find(null, lines(["3000", "0.01"]))).toEqual({ ...WRONG, current: true });
    expect(notes.find(null, lines(["1000", "0.01"]))).toBeUndefined();
  });

  test.each([
    ["another amount", lines(["1100", "-107.01"], ["4000", "100.00"])],
    ["one more account", lines(["1100", "-107.00"], ["2100", "7.00"], ["4000", "100.00"])],
  ])("a cause no longer counts with %s", async (_case, changed) => {
    await saveNote(db, "INV-1", INVOICE, WRONG);
    expect((await loadNotes(db)).find("INV-1", changed)).toEqual({ ...WRONG, current: false });
  });

  test("the last cause counts, and an earlier one does not come back with its amount", async () => {
    await saveNote(db, "INV-1", INVOICE, WRONG);
    await saveNote(db, "INV-1", INVOICE, LATE);
    expect((await loadNotes(db)).find("INV-1", INVOICE)).toEqual({ ...LATE, current: true });

    await saveNote(db, "INV-1", lines(["1100", "-5"], ["4000", "5"]), WRONG);
    expect((await loadNotes(db)).find("INV-1", INVOICE)).toEqual({ ...WRONG, current: false });
  });

  test("refuses an empty note, and saves none of its lines", async () => {
    await expect(saveNote(db, "INV-1", INVOICE, { cause: "timing", note: "  " })).rejects.toMatchObject({
      cause: { constraint: "reconciliation_notes_note_not_blank" },
    });
    expect(await db.$count(reconciliationNotes)).toBe(0);
  });

  test("refuses a note without a difference", async () => {
    await expect(saveNote(db, "INV-1", lines(["1100", "0"]), WRONG)).rejects.toMatchObject({
      cause: { constraint: "reconciliation_notes_difference_not_zero" },
    });
  });

  test.each([
    "UPDATE reconciliation_notes SET note = 'x'", "DELETE FROM reconciliation_notes", "TRUNCATE reconciliation_notes",
  ])("the database rejects %s", async (statement) => {
    await saveNote(db, "INV-1", INVOICE, WRONG);
    await expect(pool.query(statement)).rejects.toMatchObject({ code: "23001" });
  });
});
