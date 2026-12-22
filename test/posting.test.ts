import { expect, test } from "vitest";
import { formatMoney, parseMoney } from "../src/money";
import { postingLines, type Controls, type PostingDocument } from "../src/posting";
import { CHART, GOLDEN } from "./golden";

const accountId = (name: string) => CHART.findIndex((account) => account.name === name) + 1;
const controls: Controls = Object.fromEntries(
  CHART.flatMap((account) => ("role" in account ? [[account.role, accountId(account.name)]] : [])),
);
const ZERO = parseMoney("0");
const named = (document: PostingDocument, using = controls) =>
  postingLines(document, using).map((line) => [
    CHART[line.accountId - 1]!.name, formatMoney(line.debit ?? ZERO), formatMoney(line.credit ?? ZERO),
  ]);

test.each(Object.entries(GOLDEN))("%s", (_name, { document, lines }) => {
  expect(named({ ...document, accountId: accountId(document.account) })).toEqual(lines);
});

const plainInvoice: PostingDocument = {
  kind: "invoice", accountId: accountId("รายได้"), amount: parseMoney("100"), vat: ZERO, withheld: ZERO,
};

test("a document without VAT has no VAT line and needs no VAT account", () => {
  expect(named(plainInvoice, { receivable: accountId("ลูกหนี้") })).toEqual([
    ["ลูกหนี้", "100.00", "0.00"],
    ["รายได้", "0.00", "100.00"],
  ]);
});

test("names the role that has no account", () => {
  expect(() => postingLines({ ...plainInvoice, vat: parseMoney("7") }, { receivable: 2 })).toThrow("output_vat");
});
