import { describe, expect, test } from "vitest";
import { formatMoney, parseMoney } from "../src/money";
import { compareBooks, type BookLine } from "../src/reconcile/compare";

const AS_OF = "2026-01-31";

/** An invoice as three lines: receivable 1100, revenue and output VAT 2100. */
function invoice(reference: string, { amount = "100", vat = "7", date = "2026-01-10", revenue = "4000" } = {}): BookLine[] {
  const line = (accountCode: string, net: string) => ({ date, reference, accountCode, net: parseMoney(net) });
  return [
    line("1100", formatMoney(parseMoney(amount).plus(parseMoney(vat)))), line(revenue, `-${amount}`), line("2100", `-${vat}`),
  ];
}

const balances = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([code, net]) => [code, parseMoney(net)]));

/** Compares two books. The other trial balance follows its ledger, plus `slip` for mistakes in it. */
function compare(ours: BookLine[], theirs: BookLine[], slip: Record<string, string> = {}, asOf = AS_OF) {
  const opening = balances({ "1000": "50", "3000": "-50" });
  const theirBalances = new Map(opening);
  const add = (code: string, net: BookLine["net"]) =>
    theirBalances.set(code, (theirBalances.get(code) ?? parseMoney("0")).plus(net));
  for (const line of theirs) if (line.date <= asOf) add(line.accountCode, line.net);
  for (const [code, net] of balances(slip)) add(code, net);

  const { documents, accounts } = compareBooks({ asOf, opening, ours, theirs, theirBalances });
  return {
    documents: documents.map(({ reference, kind, lines, ...hints }) => ({
      reference, kind, ...hints,
      lines: lines.map((line) => `${line.accountCode} ${formatMoney(line.difference)}`),
    })),
    accounts: accounts.map((account) =>
      [account.accountCode, account.difference, account.fromDocuments, account.unexplained]
        .map((value) => (typeof value === "string" ? value : formatMoney(value))).join(" ")),
  };
}

const SAME = invoice("SAME");

describe("docs/GOLDEN_CASES.md", () => {
  test("E1: a document that only the other program has", () => {
    expect(compare(SAME, [...SAME, ...invoice("X")])).toEqual({
      documents: [{ reference: "X", kind: "only_theirs", lines: ["1100 -107.00", "2100 7.00", "4000 100.00"] }],
      accounts: ["1100 -107.00 -107.00 0.00", "2100 7.00 7.00 0.00", "4000 100.00 100.00 0.00"],
    });
  });

  test("E2: a document that only we have", () => {
    expect(compare([...SAME, ...invoice("X")], SAME).documents).toEqual([
      { reference: "X", kind: "only_ours", lines: ["1100 107.00", "2100 -7.00", "4000 -100.00"] },
    ]);
  });

  test("E3: VAT that differs by 0.01", () => {
    expect(compare(invoice("X"), invoice("X", { vat: "7.01" }))).toEqual({
      documents: [{ reference: "X", kind: "amount", lines: ["1100 -0.01", "2100 0.01"] }],
      accounts: ["1100 -0.01 -0.01 0.00", "2100 0.01 0.01 0.00"],
    });
  });

  test("E4: the same amount on another account", () => {
    expect(compare(invoice("X"), invoice("X", { revenue: "4100" })).documents).toEqual([
      { reference: "X", kind: "account", lines: ["4000 -100.00", "4100 100.00"] },
    ]);
  });

  test("E5: another month, which is gone once both months are in", () => {
    const ours = invoice("X", { date: "2026-02-02" });
    const theirs = invoice("X", { date: "2026-01-31" });
    expect(compare(ours, theirs).documents).toMatchObject([{ reference: "X", kind: "only_theirs", otherDate: "2026-02-02" }]);
    expect(compare(theirs, ours).documents).toMatchObject([{ reference: "X", kind: "only_ours", otherDate: "2026-02-02" }]);
    expect(compare(ours, theirs, {}, "2026-02-28")).toEqual({ documents: [], accounts: [] });
  });

  test("E6: another number", () => {
    expect(compare(invoice("X", { amount: "777" }), invoice("Y", { amount: "777" }))).toMatchObject({
      documents: [
        { reference: "X", kind: "only_ours", twin: "Y" },
        { reference: "Y", kind: "only_theirs", twin: "X" },
      ],
      accounts: [],
    });
  });

  test("E7: two mistakes that cancel each other out", () => {
    const { documents, accounts } = compare(
      [...invoice("X"), ...invoice("Y")], [...invoice("X", { amount: "90" }), ...invoice("Y", { amount: "110" })],
    );
    expect(accounts).toEqual([]);
    expect(documents).toEqual([
      { reference: "X", kind: "amount", lines: ["1100 10.00", "4000 -10.00"] },
      { reference: "Y", kind: "amount", lines: ["1100 -10.00", "4000 10.00"] },
    ]);
  });

  test("E8: a document entered twice", () => {
    expect(compare(invoice("X"), [...invoice("X"), ...invoice("X")]).documents).toMatchObject([
      { reference: "X", kind: "duplicate", lines: ["1100 -107.00", "2100 7.00", "4000 100.00"] },
    ]);
  });

  test("E9: a trial balance that does not follow its own ledger", () => {
    expect(compare(SAME, SAME, { "3000": "-0.01" })).toEqual({ documents: [], accounts: ["3000 0.01 0.00 0.01"] });
  });

  test("E10: no mistakes", () => {
    expect(compare(SAME, SAME)).toEqual({ documents: [], accounts: [] });
  });
});

describe("comparing books", () => {
  test("shows both amounts of a line", () => {
    const { documents } = compareBooks({
      asOf: AS_OF, opening: new Map(), ours: invoice("X"), theirs: invoice("X", { vat: "7.01" }), theirBalances: new Map(),
    });
    const [line] = documents[0]!.lines;
    expect([line!.ours, line!.theirs].map(formatMoney)).toEqual(["107.00", "107.01"]);
  });

  test("a document difference and an unexplained one are kept apart, even when they cancel out", () => {
    expect(compare([...SAME, ...invoice("X")], SAME, { "1100": "107" }).accounts).toEqual([
      "1100 0.00 107.00 -107.00", "2100 -7.00 -7.00 0.00", "4000 -100.00 -100.00 0.00",
    ]);
  });

  test("an account that is missing from the other trial balance counts as zero", () => {
    const { accounts } = compareBooks({
      asOf: AS_OF, opening: balances({ "1000": "5" }), ours: [], theirs: [], theirBalances: new Map(),
    });
    expect(accounts.map((account) => [account.accountCode, formatMoney(account.unexplained)])).toEqual([["1000", "5.00"]]);
  });

  test("a document that we voided is said to be cancelled", () => {
    const voided = invoice("X").map((line) => ({ ...line, date: "2026-01-20", net: line.net.negated() }));
    expect(compare([...invoice("X"), ...voided], invoice("X")).documents).toMatchObject([
      { reference: "X", kind: "only_theirs", cancelled: true },
    ]);
    expect(compare([...invoice("X"), ...voided], [])).toEqual({ documents: [], accounts: [] });
  });

  test("suggests no twin when several documents could be it", () => {
    const { documents } = compare([...invoice("A"), ...invoice("B")], invoice("C"));
    expect(documents.map((document) => [document.reference, "twin" in document])).toEqual([["A", false], ["B", false], ["C", false]]);
  });

  test("three times the amount is a duplicate, one and a half times is not", () => {
    expect(compare([...invoice("X"), ...invoice("X"), ...invoice("X")], invoice("X")).documents[0]!.kind).toBe("duplicate");
    expect(compare(invoice("X", { amount: "150", vat: "10.50" }), invoice("X")).documents[0]!.kind).toBe("amount");
  });
});
