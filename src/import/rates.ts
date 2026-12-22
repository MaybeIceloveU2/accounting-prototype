import { taxKind, taxRates } from "../db/schema.ts";
import type { Db } from "../ledger.ts";
import { formatMoney } from "../money.ts";
import { oneOf, parseAmount, parseDate, parseTable, requireValue } from "./parse.ts";
import { allOrNothing, explain } from "./run.ts";

/** Replaces all tax rates, because nothing else refers to them and the file is the reviewed copy. */
export async function importRates(db: Db, bytes: Uint8Array, { commit }: { commit: boolean }) {
  const { rows, errors } = parseTable(bytes, { required: ["tax", "category", "rate", "valid_from", "source"], optional: ["valid_to"] });
  if (rows.length === 0 && errors.length === 0) errors.push({ line: 1, message: "The file has no rates" });
  let saved = 0;

  const committed = await allOrNothing(db, commit, errors, async (tx) => {
    await tx.delete(taxRates);
    for (const { line, values } of rows) {
      try {
        const rate = {
          tax: oneOf(taxKind.enumValues, "tax", values.tax),
          category: requireValue(values, "category"),
          rate: formatMoney(parseAmount(requireValue(values, "rate"))),
          validFrom: parseDate(requireValue(values, "valid_from")),
          validTo: values.valid_to ? parseDate(values.valid_to) : null,
          source: requireValue(values, "source"),
        };
        if (rate.validTo !== null && rate.validTo < rate.validFrom) throw new Error("The rate ends before it starts");
        await tx.transaction((savepoint) => savepoint.insert(taxRates).values(rate));
        saved += 1;
      } catch (error) {
        errors.push({ line, message: explain(error) });
      }
    }
    errors.sort((a, b) => a.line - b.line);
  });
  return { committed, saved, errors };
}
