import { parse as parseCsv } from "csv-parse/sync";
import type { Decimal } from "decimal.js";
import { documentKind } from "../db/schema.ts";
import { parseMoney } from "../money.ts";
import type { DocumentKind } from "../posting.ts";

export type ImportError = { line: number; message: string };
export type Row<Column extends string> = { line: number; values: Record<Column, string> };

/** Thai programs often save CSV as Windows-874, whose Thai letters are never valid UTF-8. */
function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-874").decode(bytes);
  }
}

/** Reads a CSV file with a header row. Columns may be in any order, but unknown ones are errors. */
export function parseTable<Required extends string, Optional extends string = never>(
  bytes: Uint8Array,
  columns: { required: readonly Required[]; optional: readonly Optional[] },
): { rows: Row<Required | Optional>[]; errors: ImportError[] } {
  let records: { record: string[]; info: { lines: number } }[];
  try {
    // With `info`, every record comes with its line number, which the types do not show.
    records = parseCsv(decode(bytes), { info: true, relax_column_count: true, skip_empty_lines: true }) as never;
  } catch (error) {
    const line = (error as { lines?: number }).lines ?? 1;
    return { rows: [], errors: [{ line, message: (error as Error).message }] };
  }

  const known: readonly string[] = [...columns.required, ...columns.optional];
  const header = (records.shift()?.record ?? []).map((cell) => cell.trim());
  const problem =
    columnProblem("Missing", columns.required.filter((column) => !header.includes(column))) ??
    columnProblem("Unknown", header.filter((column) => !known.includes(column))) ??
    columnProblem("Repeated", header.filter((column, index) => header.indexOf(column) !== index));
  if (problem) return { rows: [], errors: [{ line: 1, message: problem }] };

  const rows: Row<Required | Optional>[] = [];
  const errors: ImportError[] = [];
  for (const { record, info } of records) {
    if (record.length !== header.length) {
      errors.push({ line: info.lines, message: `Expected ${header.length} cells, found ${record.length}` });
      continue;
    }
    const values = Object.fromEntries(known.map((column) => [column, (record[header.indexOf(column)] ?? "").trim()]));
    rows.push({ line: info.lines, values: values as Record<Required | Optional, string> });
  }
  return { rows, errors };
}

const columnProblem = (problem: string, columns: readonly string[]) =>
  columns.length > 0 ? `${problem} column: ${columns[0]}` : undefined;

/** Accepts D/M/YYYY and YYYY-MM-DD, in the Buddhist or the common era. Returns YYYY-MM-DD. */
export function parseDate(value: string): string {
  const thai = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const [year, month, day] = thai ? [thai[3], thai[2], thai[1]] : iso ? iso.slice(1) : [];

  const commonYear = Number(year) >= 2400 ? Number(year) - 543 : Number(year);
  const date = new Date(Date.UTC(commonYear, Number(month) - 1, Number(day)));
  // Date rolls 31 February over to March, so compare what came out with what went in.
  if (!year || date.getUTCMonth() + 1 !== Number(month) || date.getUTCDate() !== Number(day)) {
    throw new Error(`Invalid date: ${value}`);
  }
  return date.toISOString().slice(0, 10);
}

/** A year of the common era. Accepts the Buddhist or the common era. */
export function parseYear(value: string): string {
  if (!/^\d{4}$/.test(value)) throw new Error(`Invalid year: ${value}`);
  return parseDate(`${value}-01-01`).slice(0, 4);
}

/** The last day of a month, written as YYYY-MM in the Buddhist or the common era. */
export function lastDayOf(month: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error(`Invalid month: ${month}`);
  const [year, number] = parseDate(`${month}-01`).split("-").map(Number);
  return new Date(Date.UTC(year!, number!, 0)).toISOString().slice(0, 10);
}

/** Accepts 1234.5 and 1,234.50. Signs are refused, because the kind of document gives the direction. */
export function parseAmount(value: string): Decimal {
  if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(value)) throw new Error(`Invalid amount: ${value}`);
  return parseMoney(value.replaceAll(",", ""));
}

/** The debit minus the credit. Some programs print 0.00 on the side that is not used. */
export function parseNet({ debit, credit }: { debit: string; credit: string }): Decimal {
  if (!debit && !credit) throw new Error("Enter a debit or a credit");
  const [debited, credited] = [parseAmount(debit || "0"), parseAmount(credit || "0")];
  if (!debited.isZero() && !credited.isZero()) throw new Error("Enter a debit or a credit, not both");
  return debited.minus(credited);
}

export function requireValue<Column extends string>(values: Record<Column, string>, column: Column): string {
  if (!values[column]) throw new Error(`Missing ${column}`);
  return values[column];
}

export function oneOf<Value extends string>(values: readonly Value[], column: string, value: string): Value {
  const found = values.find((candidate) => candidate === value);
  if (!found) throw new Error(`Unknown ${column}: ${value}`);
  return found;
}

export type ImportDocument = {
  line: number;
  kind: DocumentKind;
  number: string;
  documentDate: string;
  entryDate: string;
  partnerCode: string;
  partnerName: string;
  accountCode: string;
  amount: Decimal;
  vat: Decimal;
  withheld: Decimal;
  settles: { number: string; amount: Decimal }[];
};

export const DOCUMENT_COLUMNS = {
  required: ["kind", "number", "date", "partner_code", "partner_name", "account_code", "amount"],
  optional: ["entry_date", "vat", "withheld", "settles"],
} as const;
type DocumentRow = Row<(typeof DOCUMENT_COLUMNS)["required" | "optional"][number]>;

/** The columns that must agree on every row of one document. */
const SHARED_COLUMNS = ["date", "entry_date", "partner_code", "partner_name", "account_code"] as const;

const findKind = (value: string) => documentKind.enumValues.find((kind) => kind === value);

function parseDocumentRow({ line, values }: DocumentRow): ImportDocument {
  const kind = findKind(values.kind);
  if (!kind) throw new Error(`Unknown kind: ${values.kind}`);

  const documentDate = parseDate(requireValue(values, "date"));
  const amount = parseAmount(requireValue(values, "amount"));
  const vat = parseAmount(values.vat || "0");
  const settling = kind !== "invoice" && kind !== "expense";
  if (!settling && values.settles) throw new Error(`An ${kind} cannot settle another document`);

  return {
    line,
    kind,
    number: requireValue(values, "number"),
    documentDate,
    entryDate: values.entry_date ? parseDate(values.entry_date) : documentDate,
    partnerCode: requireValue(values, "partner_code"),
    partnerName: requireValue(values, "partner_name"),
    accountCode: requireValue(values, "account_code"),
    amount,
    vat,
    withheld: parseAmount(values.withheld || "0"),
    settles: settling ? [{ number: requireValue(values, "settles"), amount: amount.plus(vat) }] : [],
  };
}

/**
 * Reads source documents. A receipt, payment or credit note that settles several documents has one
 * row for each. One bad row drops its whole document, so a receipt is never read in part, and a row
 * that cannot be matched to a document drops them all.
 */
export function parseDocuments(bytes: Uint8Array): { documents: ImportDocument[]; errors: ImportError[] } {
  const { rows, errors } = parseTable(bytes, DOCUMENT_COLUMNS);
  const misaligned = errors.length > 0;
  const found = new Map<string, { document: ImportDocument; first: DocumentRow }>();
  const broken = new Set<string>();

  for (const row of rows) {
    const { kind, number, partner_code } = row.values;
    // Vendors choose their own numbers, so an expense is only identified together with its vendor.
    const key = JSON.stringify([kind, number, kind === "expense" ? partner_code : ""]);
    try {
      const document = parseDocumentRow(row);
      const earlier = found.get(key);
      if (!earlier) {
        found.set(key, { document, first: row });
        continue;
      }
      if (document.settles.length === 0) throw new Error(`${kind} ${number} is already on line ${earlier.first.line}`);
      const different = SHARED_COLUMNS.filter((column) => row.values[column] !== earlier.first.values[column]);
      if (different.length > 0) {
        throw new Error(`${kind} ${number} differs from line ${earlier.first.line}: ${different.join(", ")}`);
      }
      earlier.document.amount = earlier.document.amount.plus(document.amount);
      earlier.document.vat = earlier.document.vat.plus(document.vat);
      earlier.document.withheld = earlier.document.withheld.plus(document.withheld);
      earlier.document.settles.push(...document.settles);
    } catch (error) {
      broken.add(key);
      errors.push({ line: row.line, message: (error as Error).message });
    }
  }

  // A row that is misaligned or has no known kind and number could belong to any of the documents.
  const unidentified = misaligned || rows.some(({ values }) => !values.number || !findKind(values.kind));
  return {
    documents: unidentified ? [] : [...found].filter(([key]) => !broken.has(key)).map(([, { document }]) => document),
    errors: errors.sort((a, b) => a.line - b.line),
  };
}
