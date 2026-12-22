import type { Decimal } from "decimal.js";
import { asc, sql } from "drizzle-orm";
import { taxRates } from "../db/schema.ts";
import { assertDate, type Db } from "../ledger.ts";
import { formatMoney, parseMoney, roundMoney } from "../money.ts";
import type { ControlRole, DocumentKind } from "../posting.ts";

type Rate = typeof taxRates.$inferSelect;

export type TaxRow = {
  number: string; partner: string; entryDate: string;
  /** Negative for a credit note and for a document that was voided. The base can be unknown. */
  base: Decimal | undefined; tax: Decimal;
  /** The rates that give this tax. */
  rate?: string;
  isVoid: boolean; warnings: string[];
};
export type OtherEntry = { reference: string; entryDate: string; description: string; amount: Decimal };
export type TaxSide = {
  rows: TaxRow[]; base: Decimal; tax: Decimal;
  /** Documents of the month without this tax. */
  untaxed: number;
  /** What the account changed by in the month. */
  ledger: Decimal;
  /** Entries on the account that belong to no document, such as paying the tax. */
  others: OtherEntry[];
  /** What neither the documents nor the other entries explain. It must be zero. */
  difference: Decimal;
};

const ZERO = parseMoney("0");
const monthOf = (date: string) => date.slice(0, 7);

function assertMonth(month: string) {
  assertDate(month);
  if (!month.endsWith("-01")) throw new Error(`Invalid month: ${month}`);
}

const loadRates = (db: Db) => db.select().from(taxRates).orderBy(asc(taxRates.category));

/** Compares a tax with the rates of its date. The amount on the document always stays as it is. */
function checkRate(
  rates: readonly Rate[], tax: Rate["tax"], date: string, base: Decimal, amount: Decimal,
): { rate?: string; warnings: string[] } {
  const candidates = rates
    .filter((rate) => rate.tax === tax && rate.validFrom <= date && (rate.validTo === null || date <= rate.validTo))
    .map(({ category, rate }) => {
      const expected = roundMoney(base.times(parseMoney(rate)).div(100));
      return { name: `${category} ${rate}%`, expected, distance: amount.minus(expected).abs() };
    })
    .toSorted((a, b) => a.distance.comparedTo(b.distance));
  const [closest] = candidates;
  if (!closest) return { warnings: [`no ${tax} rate is known for ${date}`] };
  const exact = candidates.filter(({ distance }) => distance.isZero());
  if (exact.length > 0) return { rate: exact.map(({ name }) => name).join(", "), warnings: [] };
  return { warnings: [`differs by ${formatMoney(closest.distance)} from ${closest.name}, which is ${formatMoney(closest.expected)}`] };
}

/** The last month in which input VAT can be used: six months, counted from the month after the invoice. */
function lastInputVatMonth(documentDate: string) {
  const [year, month] = documentDate.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1 + 6, 1)).toISOString().slice(0, 7);
}

type DocumentEffect = {
  kind: DocumentKind; number: string; partner: string; document_date: string; amount: string; vat: string; withheld: string;
  entry_date: string;
  /** When the document was entered, if this effect is its reversal. */
  voided_from: string | null;
  /** What a receipt or payment settles. */
  settled: { number: string; settled: string; amount: string; total: string; is_opening: boolean }[];
};

/** Documents entered in the month, and documents whose reversal was entered in the month. */
async function effectsOf(db: Db, month: string) {
  const { rows } = await db.execute<DocumentEffect>(sql`
    SELECT d.kind, d.number, p.name AS partner, d.document_date::text, d.amount, d.vat, d.withheld,
      e.entry_date::text, original.entry_date::text AS voided_from,
      ARRAY(
        SELECT json_build_object('number', target.number, 'settled', s.amount::text, 'amount', target.amount::text,
          'total', target.total::text, 'is_opening', b.role IS NOT DISTINCT FROM 'opening_balance')
        FROM settlements s JOIN documents target ON target.id = s.settles_id JOIN accounts b ON b.id = target.account_id
        WHERE s.document_id = d.id ORDER BY target.id
      ) AS settled
    FROM journal_entries e
    LEFT JOIN journal_entries original ON original.id = e.reverses_entry_id
    JOIN documents d ON d.entry_id = coalesce(original.id, e.id)
    JOIN accounts a ON a.id = d.account_id
    JOIN partners p ON p.id = d.partner_id
    -- An opening document stands for the open amount only. Its tax belongs to an earlier month.
    WHERE e.period_month = ${month} AND a.role IS DISTINCT FROM 'opening_balance'
    ORDER BY e.entry_date, e.id`);
  return rows;
}

/** Adds up the rows and compares them with the account. `sign` is 1 when the tax is a debit. */
async function sideOf(
  db: Db, month: string, role: ControlRole, sign: 1 | -1, { rows, untaxed }: Pick<TaxSide, "rows" | "untaxed">,
): Promise<TaxSide> {
  const { rows: entries } = await db.execute<Omit<OtherEntry, "amount"> & { net: string; has_document: boolean }>(sql`
    SELECT coalesce(e.reference, 'entry #' || e.id) AS reference, e.entry_date::text AS "entryDate", e.description,
      sum(l.debit - l.credit) AS net,
      EXISTS (SELECT FROM documents WHERE entry_id = coalesce(e.reverses_entry_id, e.id)) AS has_document
    FROM journal_lines l
    JOIN journal_entries e ON e.id = l.entry_id
    JOIN accounts a ON a.id = l.account_id
    WHERE a.role = ${role} AND e.period_month = ${month}
    GROUP BY e.id
    ORDER BY e.entry_date, e.id`);
  const movements = entries.map(({ net, ...entry }) => ({ ...entry, amount: parseMoney(net).times(sign) }));
  const add = (amounts: Decimal[]) => amounts.reduce((sum, amount) => sum.plus(amount), ZERO);

  const others = movements.filter((entry) => !entry.has_document)
    .map(({ reference, entryDate, description, amount }) => ({ reference, entryDate, description, amount }));
  const tax = add(rows.map((row) => row.tax));
  const ledger = add(movements.map((entry) => entry.amount));
  return {
    rows, untaxed, base: add(rows.map((row) => row.base ?? ZERO)), tax, ledger, others,
    difference: ledger.minus(tax).minus(add(others.map((entry) => entry.amount))),
  };
}

const voidWarnings = (from: string, entered: string) =>
  monthOf(from) === monthOf(entered) ? [] : [`voided, but entered in another month (${monthOf(from)})`];

const monthWarnings = (dated: string, entered: string) =>
  monthOf(dated) === monthOf(entered) ? [] : [`dated ${dated}, in another month`];

function vatDateWarnings({ kind, document_date: dated, entry_date: entered }: DocumentEffect): string[] {
  if (kind !== "expense" || dated > entered) return monthWarnings(dated, entered);
  const last = lastInputVatMonth(dated);
  return monthOf(entered) > last ? [`dated ${dated}, so it could only be used until ${last}`] : [];
}

const isVoid = (effect: DocumentEffect) => effect.voided_from !== null;

const common = (effect: DocumentEffect) => ({
  number: effect.number, partner: effect.partner, entryDate: effect.entry_date, isVoid: isVoid(effect),
});

/** Output and input VAT by accounting month. `month` is its first day. It is for checking, not for filing. */
export async function vatReport(db: Db, month: string) {
  assertMonth(month);
  const rates = await loadRates(db);
  const effects = await effectsOf(db, month);

  const collect = (kinds: readonly DocumentKind[]) => {
    const found = effects.filter(({ kind }) => kinds.includes(kind));
    const taxed = found.filter(({ vat }) => !parseMoney(vat).isZero());
    const rows = taxed.map((effect): TaxRow => {
      const [base, tax] = [parseMoney(effect.amount), parseMoney(effect.vat)];
      const sign = (effect.kind === "credit_note") === isVoid(effect) ? 1 : -1;
      const { rate, warnings } = checkRate(rates, "vat", effect.document_date, base, tax);
      return {
        ...common(effect), base: base.times(sign), tax: tax.times(sign), rate,
        warnings: effect.voided_from === null
          ? [...vatDateWarnings(effect), ...warnings]
          : voidWarnings(effect.voided_from, effect.entry_date),
      };
    });
    return { rows, untaxed: found.length - taxed.length };
  };

  const output = await sideOf(db, month, "output_vat", -1, collect(["invoice", "credit_note"]));
  const input = await sideOf(db, month, "input_vat", 1, collect(["expense"]));
  return { output, input, payable: output.tax.minus(input.tax) };
}

/** The part of the settled amount that is before VAT, or why it is unknown. */
function withholdingBase({ settled }: DocumentEffect): { base: Decimal } | { base?: undefined; warnings: string[] } {
  const opening = settled.filter((target) => target.is_opening).map((target) => target.number);
  if (opening.length > 0) return { warnings: opening.map((number) => `the base is unknown, because ${number} is an opening document`) };
  const parts = settled.map((target) => parseMoney(target.settled).times(parseMoney(target.amount)).div(parseMoney(target.total)));
  return { base: roundMoney(parts.reduce((sum, part) => sum.plus(part), ZERO)) };
}

/** Tax withheld by customers and from vendors, by accounting month. It is for checking, not for filing. */
export async function withholdingReport(db: Db, month: string) {
  assertMonth(month);
  const rates = await loadRates(db);
  const effects = await effectsOf(db, month);

  const collect = (kind: DocumentKind) => {
    const found = effects.filter((effect) => effect.kind === kind);
    const taxed = found.filter(({ withheld }) => !parseMoney(withheld).isZero());
    const rows = taxed.map((effect): TaxRow => {
      const tax = parseMoney(effect.withheld);
      const known = withholdingBase(effect);
      const { rate, warnings } = known.base
        ? checkRate(rates, "withholding", effect.document_date, known.base, tax)
        : { rate: undefined, warnings: known.warnings };
      const sign = isVoid(effect) ? -1 : 1;
      return {
        ...common(effect), base: known.base?.times(sign), tax: tax.times(sign), rate,
        warnings: effect.voided_from === null
          ? [...monthWarnings(effect.document_date, effect.entry_date), ...warnings]
          : voidWarnings(effect.voided_from, effect.entry_date),
      };
    });
    return { rows, untaxed: found.length - taxed.length };
  };

  return {
    byCustomers: await sideOf(db, month, "withheld_by_customers", 1, collect("receipt")),
    fromVendors: await sideOf(db, month, "withheld_from_vendors", -1, collect("payment")),
  };
}
