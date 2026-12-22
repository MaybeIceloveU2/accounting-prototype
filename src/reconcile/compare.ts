import type { Decimal } from "decimal.js";
import { parseMoney } from "../money.ts";

/** One journal line of either program. `net` is the debit minus the credit. */
export type BookLine = { date: string; reference: string; accountCode: string; net: Decimal };

type Balances = ReadonlyMap<string, Decimal>;

export type Books = {
  asOf: string;
  /** Our balances before the first of `ours`. */
  opening: Balances;
  /** Lines after `asOf` are not compared, but they show where a missing document went. */
  ours: BookLine[];
  theirs: BookLine[];
  /** The trial balance of the other program at `asOf`. */
  theirBalances: Balances;
};

export type DifferenceKind = "only_ours" | "only_theirs" | "account" | "duplicate" | "amount";

/** `difference` is always ours minus theirs. */
export type LineDifference = { accountCode: string; ours: Decimal; theirs: Decimal; difference: Decimal };

export type DocumentDifference = {
  reference: string;
  kind: DifferenceKind;
  lines: LineDifference[];
  /** The date after `asOf` on which the other side has it. */
  otherDate?: string;
  /** The only document on the other side with the same amounts, so perhaps the number is wrong. */
  twin?: string;
  /** The other side has it too, but reversed it. */
  cancelled?: true;
};

export type AccountDifference = {
  accountCode: string; ours: Decimal; theirs: Decimal; difference: Decimal; fromDocuments: Decimal;
  /** What no document explains. The two trial balances differ by this much for another reason. */
  unexplained: Decimal;
};

const ZERO = parseMoney("0");

function add(totals: Map<string, Decimal>, key: string, amount: Decimal) {
  totals.set(key, (totals.get(key) ?? ZERO).plus(amount));
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The net amount of every account, for each reference. */
function groupByReference(lines: BookLine[], asOf: string) {
  const references = new Map<string, Map<string, Decimal>>();
  for (const { date, reference, accountCode, net } of lines) {
    if (date > asOf) continue;
    const totals = references.get(reference) ?? new Map<string, Decimal>();
    references.set(reference, totals);
    add(totals, accountCode, net);
  }
  return references;
}

/** The first date after `asOf`, for each reference. */
function laterDates(lines: BookLine[], asOf: string) {
  const dates = new Map<string, string>();
  for (const { date, reference } of lines) {
    const known = dates.get(reference);
    if (date > asOf && (!known || date < known)) dates.set(reference, date);
  }
  return dates;
}

const isMultiple = (lines: LineDifference[], of: "ours" | "theirs", other: "ours" | "theirs") => {
  const [first] = lines;
  if (!first || first[other].isZero()) return false;
  const times = first[of].dividedToIntegerBy(first[other]);
  return times.greaterThan(1) && lines.every((line) => line[of].equals(line[other].times(times)));
};

/** `lines` holds every account of the document, including the ones that agree. */
function classify(lines: LineDifference[]): DifferenceKind {
  if (lines.every((line) => line.theirs.isZero())) return "only_ours";
  if (lines.every((line) => line.ours.isZero())) return "only_theirs";
  if (isMultiple(lines, "ours", "theirs") || isMultiple(lines, "theirs", "ours")) return "duplicate";
  const amounts = (side: "ours" | "theirs") =>
    lines.map((line) => line[side]).filter((amount) => !amount.isZero()).map((amount) => amount.toFixed(2)).sort().join();
  return amounts("ours") === amounts("theirs") ? "account" : "amount";
}

/** Links documents that are missing on opposite sides, when no other pair has the same amounts. */
function linkTwins(documents: DocumentDifference[]) {
  const candidates = new Map<string, { only_ours: DocumentDifference[]; only_theirs: DocumentDifference[] }>();
  for (const document of documents) {
    const { kind, otherDate, cancelled } = document;
    if ((kind !== "only_ours" && kind !== "only_theirs") || otherDate || cancelled) continue;
    const side = kind === "only_ours" ? "ours" : "theirs";
    const key = document.lines.map((line) => `${line.accountCode} ${line[side].toFixed(2)}`).join();
    const group = candidates.get(key) ?? { only_ours: [], only_theirs: [] };
    candidates.set(key, group);
    group[kind].push(document);
  }
  for (const { only_ours: ours, only_theirs: theirs } of candidates.values()) {
    if (ours.length !== 1 || theirs.length !== 1) continue;
    ours[0]!.twin = theirs[0]!.reference;
    theirs[0]!.twin = ours[0]!.reference;
  }
}

function compareDocuments({ asOf, ours, theirs }: Books): DocumentDifference[] {
  const [ourTotals, theirTotals] = [groupByReference(ours, asOf), groupByReference(theirs, asOf)];
  const [ourLater, theirLater] = [laterDates(ours, asOf), laterDates(theirs, asOf)];

  const documents: DocumentDifference[] = [];
  for (const reference of [...new Set([...ourTotals.keys(), ...theirTotals.keys()])].sort(byText)) {
    const [our, their] = [ourTotals.get(reference), theirTotals.get(reference)];
    const lines = [...new Set([...(our?.keys() ?? []), ...(their?.keys() ?? [])])].sort(byText).map((accountCode) => {
      const [ourNet, theirNet] = [our?.get(accountCode) ?? ZERO, their?.get(accountCode) ?? ZERO];
      return { accountCode, ours: ourNet, theirs: theirNet, difference: ourNet.minus(theirNet) };
    });
    const different = lines.filter((line) => !line.difference.isZero());
    if (different.length === 0) continue;

    const kind = classify(lines);
    const document: DocumentDifference = { reference, kind, lines: different };
    const otherDate = kind === "only_ours" ? theirLater.get(reference) : kind === "only_theirs" ? ourLater.get(reference) : undefined;
    if (otherDate) document.otherDate = otherDate;
    if ((kind === "only_ours" && their) || (kind === "only_theirs" && our)) document.cancelled = true;
    documents.push(document);
  }
  linkTwins(documents);
  return documents;
}

/**
 * Compares two sets of books. For every account, the difference between the trial balances equals
 * the differences of its documents plus `unexplained`. Nothing is rounded and nothing is left out:
 * documents are compared on every account, because two mistakes can cancel each other out.
 */
export function compareBooks(books: Books): { documents: DocumentDifference[]; accounts: AccountDifference[] } {
  const documents = compareDocuments(books);
  const fromDocuments = new Map<string, Decimal>();
  for (const { lines } of documents) for (const line of lines) add(fromDocuments, line.accountCode, line.difference);

  const ourBalances = new Map(books.opening);
  for (const line of books.ours) if (line.date <= books.asOf) add(ourBalances, line.accountCode, line.net);

  const codes = new Set([...ourBalances.keys(), ...books.theirBalances.keys(), ...fromDocuments.keys()]);
  const accounts = [...codes].sort(byText).map((accountCode) => {
    const ours = ourBalances.get(accountCode) ?? ZERO;
    const theirs = books.theirBalances.get(accountCode) ?? ZERO;
    const explained = fromDocuments.get(accountCode) ?? ZERO;
    const difference = ours.minus(theirs);
    return { accountCode, ours, theirs, difference, fromDocuments: explained, unexplained: difference.minus(explained) };
  });
  return { documents, accounts: accounts.filter((account) => !account.difference.isZero() || !account.unexplained.isZero()) };
}
