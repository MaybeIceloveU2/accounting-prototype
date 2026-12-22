import { parseArgs } from "node:util";
import { asc, eq, sql } from "drizzle-orm";
import { fail, withDatabase } from "../command.ts";
import { accounts, journalLines } from "../db/schema.ts";
import { lastDayOf, parseYear } from "../import/parse.ts";
import { allOrNothing } from "../import/run.ts";
import { closePeriod, closeYear, type Db } from "../ledger.ts";

const USAGE = `Usage: npm run close -- <command> [--commit]
  month <month>   a month such as 2569-01
  year <year>     December, after moving the profit of the year to retained earnings
Without --commit this is a preview. A closed month cannot be opened again.`;

async function closeAndShowYear(db: Db, year: string) {
  const entryId = await closeYear(db, parseYear(year));
  if (entryId === undefined) return console.log("There are no revenue or expenses to move.");
  const lines = await db
    .select({ code: accounts.code, name: accounts.name, debit: journalLines.debit, credit: journalLines.credit })
    .from(journalLines).innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(eq(journalLines.entryId, entryId)).orderBy(asc(journalLines.lineNo));
  console.log(`${"Account".padEnd(12)}${"Debit".padStart(20)}${"Credit".padStart(20)}`);
  for (const { code, name, debit, credit } of lines) {
    console.log(`${code.padEnd(12)}${debit.padStart(20)}${credit.padStart(20)}  ${name}`);
  }
}

const COMMANDS: Record<string, (db: Db, value: string) => Promise<void>> = {
  month: (db, month) => closePeriod(db, `${lastDayOf(month).slice(0, 7)}-01`),
  year: closeAndShowYear,
};

function readArguments() {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { commit: { type: "boolean", default: false } } });
    const [name = "", value, ...rest] = positionals;
    const close = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    return close && value !== undefined && rest.length === 0 ? { close, value, commit: values.commit } : undefined;
  } catch {
    return undefined;
  }
}

const input = readArguments();
if (!input) fail(USAGE);
else {
  await withDatabase(async (db) => {
    const committed = await allOrNothing(db, input.commit, [], async (tx) => {
      await input.close(tx, input.value);
      // A preview never commits, so check now the rules that wait for the commit.
      await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
    });
    if (committed) console.log("Closed.");
    else console.log("Preview only, nothing was closed. Closing cannot be undone. Add --commit to close.");
  });
}
