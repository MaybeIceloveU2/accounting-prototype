import { readFileSync } from "node:fs";
import type { Decimal } from "decimal.js";
import { fail, withDatabase } from "../command.ts";
import { differenceCause } from "../db/schema.ts";
import { lastDayOf, type ImportError } from "../import/parse.ts";
import type { Db } from "../ledger.ts";
import { formatMoney } from "../money.ts";
import { loadOurBooks, parseLedger, parseTrialBalance } from "./books.ts";
import { compareBooks, type DocumentDifference } from "./compare.ts";
import { loadNotes, saveNote, type FoundNote } from "./notes.ts";

const CAUSES = differenceCause.enumValues;
const USAGE = `Usage: npm run reconcile -- <month> <trial balance> <ledger>
       npm run reconcile -- explain <month> <trial balance> <ledger> <number> <cause> <note>
  month     for example 2569-01
  ledger    must start on the first day after the opening balances
  number    a document number, or account:<code> for an amount that no document explains
  cause     ${CAUSES.join(", ")}`;

const ACCOUNT = "account:";

/** Returns undefined after printing the errors of the files. */
async function compareFiles(db: Db, [month, balancesPath, ledgerPath]: string[]) {
  const asOf = lastDayOf(month!);
  const ours = await loadOurBooks(db);
  const balances = parseTrialBalance(readFileSync(balancesPath!));
  const ledger = parseLedger(readFileSync(ledgerPath!), ours.openingDate);

  const print = (path: string, errors: ImportError[]) =>
    errors.forEach(({ line, message }) => fail(`${path}:${line}: ${message}`));
  print(balancesPath!, balances.errors);
  print(ledgerPath!, ledger.errors);
  if (balances.errors.length + ledger.errors.length > 0) return undefined;

  const { documents, accounts } = compareBooks({
    asOf, opening: ours.opening, ours: ours.lines, theirs: ledger.lines, theirBalances: balances.balances,
  });
  return { asOf, documents, accounts, sharedNumbers: ours.sharedNumbers };
}

const KINDS: Record<DocumentDifference["kind"], string> = {
  only_ours: "only in our books",
  only_theirs: "only in the other program",
  account: "the same amounts on other accounts",
  duplicate: "entered more than once",
  amount: "the amounts differ",
};

function describeDocument({ reference, kind, otherDate, twin, cancelled }: DocumentDifference) {
  const other = kind === "only_ours" ? "the other program" : "our books";
  const hints = [
    otherDate && `${other} has it on ${otherDate}`,
    twin && `perhaps the same document as ${twin}`,
    cancelled && `${other} reversed it`,
  ].filter(Boolean);
  return [`${reference}: ${KINDS[kind]}`, ...hints].join("; ");
}

function describeNote(found: FoundNote | undefined) {
  if (!found) return "  No cause yet.";
  return `  ${found.current ? "Cause" : "The amounts have changed since this cause"}: ${found.cause}. ${found.note}`;
}

const column = (amount: Decimal) => formatMoney(amount).padStart(20);

async function report(db: Db, args: string[]) {
  const result = await compareFiles(db, args);
  if (!result) return;
  const notes = await loadNotes(db);
  let withoutCause = 0;
  const printNote = (found: FoundNote | undefined) => {
    if (!found?.current) withoutCause += 1;
    console.log(describeNote(found));
  };

  console.log(`Trial balances on ${result.asOf}. Every difference is ours minus theirs.`);
  if (result.sharedNumbers.length > 0) {
    console.log(`Warning: several documents share these numbers and are compared together: ${result.sharedNumbers.join(", ")}`);
  }
  for (const document of result.documents) {
    console.log(`\n${describeDocument(document)}`);
    console.log(`  ${"Account".padEnd(12)}${"Ours".padStart(20)}${"Theirs".padStart(20)}${"Difference".padStart(20)}`);
    for (const line of document.lines) {
      console.log(`  ${line.accountCode.padEnd(12)}${column(line.ours)}${column(line.theirs)}${column(line.difference)}`);
    }
    printNote(notes.find(document.reference, document.lines));
  }

  if (result.accounts.length > 0) console.log("");
  let unexplained = 0;
  for (const account of result.accounts) {
    const [total, explained, rest] = [account.difference, account.fromDocuments, account.unexplained].map(formatMoney);
    console.log(`Account ${account.accountCode}: ${total} in total, ${explained} from documents, ${rest} not explained`);
    if (account.unexplained.isZero()) continue;
    unexplained += 1;
    printNote(notes.find(null, [{ accountCode: account.accountCode, difference: account.unexplained }]));
  }

  if (result.documents.length + result.accounts.length === 0) console.log("No differences.");
  else {
    console.log(`\nDocuments that differ: ${result.documents.length}. Accounts with an unexplained part: ${unexplained}. ` +
      `Without a cause: ${withoutCause}.`);
  }
}

async function explain(db: Db, [month, balances, ledger, target, causeName, note]: string[]) {
  const cause = CAUSES.find((known) => known === causeName);
  if (!cause) return fail(USAGE);
  const result = await compareFiles(db, [month!, balances!, ledger!]);
  if (!result) return;

  if (target!.startsWith(ACCOUNT)) {
    const code = target!.slice(ACCOUNT.length);
    const account = result.accounts.find((candidate) => candidate.accountCode === code);
    if (!account || account.unexplained.isZero()) return fail(`Account ${code} has nothing unexplained on ${result.asOf}`);
    await saveNote(db, null, [{ accountCode: code, difference: account.unexplained }], { cause, note: note! });
  } else {
    const document = result.documents.find((candidate) => candidate.reference === target);
    if (!document) return fail(`${target} does not differ on ${result.asOf}`);
    await saveNote(db, document.reference, document.lines, { cause, note: note! });
  }
  console.log("Saved.");
}

const args = process.argv.slice(2);
if (args[0] === "explain" && args.length === 7) await withDatabase((db) => explain(db, args.slice(1)));
else if (args[0] !== "explain" && args.length === 3) await withDatabase((db) => report(db, args));
else fail(USAGE);
