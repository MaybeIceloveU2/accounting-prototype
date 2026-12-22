// Direct SQL only: these rules must hold even when the application code is bypassed.
import type pg from "pg";
import { afterAll, beforeEach, expect, test } from "vitest";
import { formatMoney, parseMoney } from "../src/money";
import { pool, resetDatabase, someoneWaitsForLock, transaction } from "./db";

type NewDocument = {
  kind: string;
  number: string;
  date?: string;
  partner?: number;
  amount?: string;
  vat?: string;
  withheld?: string;
  entryTotal?: string;
  settles?: [number: string, amount: string][];
};

async function insertEntry(client: pg.PoolClient, date: string, total: string, reverses: string | null = null) {
  const { rows } = await client.query(
    "INSERT INTO journal_entries (entry_date, description, total, reverses_entry_id) VALUES ($1, 'test', $2, $3) RETURNING id",
    [date, total, reverses],
  );
  await client.query("INSERT INTO journal_lines VALUES ($1, 1, 1, $2, 0), ($1, 2, 2, 0, $2)", [rows[0].id, total]);
  return rows[0].id as string;
}

async function insertDocument(client: pg.PoolClient, document: NewDocument) {
  const { kind, number, date = "2026-01-15", partner = 1, amount = "100", vat = "0", withheld = "0" } = document;
  const total = document.entryTotal ?? formatMoney(parseMoney(amount).plus(parseMoney(vat)));
  const { rows } = await client.query(
    `INSERT INTO documents (kind, number, document_date, partner_id, account_id, amount, vat, withheld, entry_id)
     VALUES ($1, $2, $3, $4, 2, $5, $6, $7, $8) RETURNING id`,
    [kind, number, date, partner, amount, vat, withheld, await insertEntry(client, date, total)],
  );
  for (const [settled, settledAmount] of document.settles ?? []) {
    await client.query(
      "INSERT INTO settlements SELECT $1, id, $3 FROM documents WHERE number = $2", [rows[0].id, settled, settledAmount],
    );
  }
}

const save = (document: NewDocument) => transaction((client) => insertDocument(client, document));

async function reverse(client: pg.PoolClient, number: string, date = "2026-01-20") {
  const { rows } = await client.query("SELECT entry_id, total FROM documents WHERE number = $1", [number]);
  return insertEntry(client, date, rows[0].total, rows[0].entry_id);
}
const voidDocument = (number: string) => transaction((client) => reverse(client, number));

const invoice = (number = "INV-1") => save({ kind: "invoice", number });
const receipt = (number: string, amount = "100", settled = "INV-1"): NewDocument => ({
  kind: "receipt", number, amount, settles: [[settled, amount]],
});

beforeEach(async () => {
  await resetDatabase();
  await pool.query(`
    INSERT INTO accounts (code, name, type, role) VALUES
      ('T1', 'Receivable', 'asset', 'receivable'), ('T2', 'Other', 'revenue', NULL);
    INSERT INTO partners (code, name) VALUES ('P1', 'Partner 1'), ('P2', 'Partner 2');
    INSERT INTO periods (month) VALUES ('2026-01-01'), ('2026-02-01');
  `);
});
afterAll(() => pool.end());

test("one receipt settles two invoices", async () => {
  await invoice("INV-1");
  await invoice("INV-2");
  await save({ kind: "receipt", number: "R-1", amount: "150", settles: [["INV-1", "100"], ["INV-2", "50"]] });
  expect((await pool.query("SELECT FROM settlements")).rowCount).toBe(2);
});

test("a document total must equal the total of its entry", async () => {
  await expect(save({ kind: "invoice", number: "INV-1", entryTotal: "99" })).rejects.toMatchObject({
    constraint: "documents_entry_total_fk",
  });
});

test.each<[string, Partial<NewDocument>, string]>([
  ["a zero amount", { amount: "0", vat: "7" }, "documents_amounts"],
  ["a negative VAT", { vat: "-7" }, "documents_amounts"],
  ["tax withheld on an invoice", { withheld: "3" }, "documents_vat_or_withheld"],
  ["VAT on a receipt", { kind: "receipt", vat: "7" }, "documents_vat_or_withheld"],
  ["tax withheld for the whole receipt", { kind: "receipt", withheld: "100" }, "documents_amounts"],
])("rejects %s", async (_case, fields, constraint) => {
  await expect(save({ kind: "invoice", number: "X-1", ...fields })).rejects.toMatchObject({ constraint });
});

test.each<[string, NewDocument, string]>([
  ["more than the outstanding amount", receipt("R-1", "100.01"), "only 100.00 is outstanding"],
  ["another partner's invoice", { ...receipt("R-1"), partner: 2 }, "another partner"],
  ["an invoice with a payment", { ...receipt("R-1"), kind: "payment" }, "payment cannot settle invoice"],
  ["an invoice from a later date", { ...receipt("R-1"), date: "2026-01-14" }, "before its date"],
  ["less than the receipt itself", { ...receipt("R-1"), settles: [["INV-1", "99"]] }, "not fully allocated"],
  ["nothing", { kind: "receipt", number: "R-1" }, "not fully allocated"],
])("rejects settling %s", async (_case, document, message) => {
  await invoice();
  await expect(save(document)).rejects.toThrow(message);
});

test("rejects an invoice that settles another invoice", async () => {
  await invoice();
  await expect(save({ ...receipt("INV-2"), kind: "invoice" })).rejects.toThrow("invoice cannot settle invoice");
});

test("counts earlier settlements, including credit notes", async () => {
  await invoice();
  await save(receipt("R-1", "60"));
  await save({ ...receipt("CN-1", "30"), kind: "credit_note" });
  await expect(save(receipt("R-2", "10.01"))).rejects.toThrow("only 10.00 is outstanding");
  await expect(save(receipt("R-3", "10"))).resolves.toBeUndefined();
});

test("rejects adding a settlement to a saved receipt", async () => {
  await invoice("INV-1");
  await invoice("INV-2");
  await save(receipt("R-1"));
  await expect(
    pool.query("INSERT INTO settlements SELECT r.id, i.id, 1 FROM documents r, documents i WHERE r.number = 'R-1' AND i.number = 'INV-2'"),
  ).rejects.toThrow("not fully allocated");
});

test.each([
  "UPDATE documents SET number = 'changed'",
  "DELETE FROM documents",
  "TRUNCATE documents CASCADE",
  "UPDATE settlements SET amount = 1",
  "DELETE FROM settlements",
  "TRUNCATE settlements",
])("rejects %s", async (statement) => {
  await invoice();
  await save(receipt("R-1"));
  await expect(pool.query(statement)).rejects.toThrow("are immutable");
});

test("an invoice can be voided only after the documents that settle it", async () => {
  await invoice();
  await save(receipt("R-1"));
  await expect(voidDocument("INV-1")).rejects.toThrow("void the documents that settle INV-1 first");
  await voidDocument("R-1");
  await voidDocument("INV-1");
  await expect(save(receipt("R-2"))).rejects.toThrow("INV-1 is void");
});

test("voiding a receipt makes the invoice payable again", async () => {
  await invoice();
  await save(receipt("R-1"));
  await voidDocument("R-1");
  await expect(save(receipt("R-2"))).resolves.toBeUndefined();
});

test("a void document cannot be restored", async () => {
  await invoice();
  const reversal = await voidDocument("INV-1");
  await expect(
    transaction((client) => insertEntry(client, "2026-01-21", "100", reversal)),
  ).rejects.toThrow("void document cannot be restored");
});

test("own numbers are never reused, even after voiding", async () => {
  await invoice();
  await voidDocument("INV-1");
  await expect(invoice()).rejects.toMatchObject({ constraint: "documents_own_number_unique" });
});

test("a vendor's number is unique per vendor and can be entered again after voiding", async () => {
  const bill = { kind: "expense", number: "B-1" };
  await save(bill);
  await expect(save({ ...bill, partner: 2 })).resolves.toBeUndefined();
  await expect(save(bill)).rejects.toThrow("expense B-1 of this partner already exists");

  await transaction(async (client) => {
    const { rows } = await client.query("SELECT entry_id FROM documents WHERE number = 'B-1' AND partner_id = 1");
    await insertEntry(client, "2026-01-20", "100", rows[0].entry_id);
  });
  await expect(save(bill)).resolves.toBeUndefined();
});

test("the role of a used account cannot change", async () => {
  await invoice();
  await expect(pool.query("UPDATE accounts SET role = NULL WHERE id = 1")).rejects.toThrow("has posted entries");
  await expect(pool.query("UPDATE accounts SET role = 'payable' WHERE id = 1")).rejects.toThrow("has posted entries");
});

test.each<[string, (client: pg.PoolClient) => Promise<unknown>, () => Promise<unknown>, string]>([
  ["two receipts for one invoice", (client) => insertDocument(client, receipt("R-1")), () => save(receipt("R-2")), "only 0.00 is outstanding"],
  ["a receipt while its invoice is voided", (client) => reverse(client, "INV-1"), () => save(receipt("R-1")), "INV-1 is void"],
  ["voiding an invoice while it is paid", (client) => insertDocument(client, receipt("R-1")), () => voidDocument("INV-1"), "void the documents that settle"],
  ["the same vendor number twice", (client) => insertDocument(client, { kind: "expense", number: "B-1" }), () => save({ kind: "expense", number: "B-1" }), "already exists"],
])("at the same time: %s", async (_case, first, second, message) => {
  await invoice();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await first(client);
    const waiting = expect(second()).rejects.toThrow(message);
    await someoneWaitsForLock();
    await client.query("COMMIT");
    await waiting;
  } finally {
    client.release(true);
  }
});
