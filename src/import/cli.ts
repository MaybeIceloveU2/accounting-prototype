import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { fail, withDatabase } from "../command.ts";
import type { Db } from "../ledger.ts";
import { importDocuments } from "./documents.ts";
import { importJournal } from "./journal.ts";
import { parseDate, type ImportError } from "./parse.ts";
import { importRates } from "./rates.ts";
import { allOrNothing } from "./run.ts";
import { importAccounts, importOpening, openYear } from "./setup.ts";

const USAGE = `Usage: npm run import -- <command> [--commit]
  accounts <file>                         chart of accounts
  opening <date> <balances> <documents>   opening balances and open documents
  year <year>                             twelve accounting periods
  documents <file>                        source documents
  journal <file>                          entries without a document, such as salaries
  rates <file>                            tax rates, replacing all earlier ones
Without --commit this is a preview, and nothing is saved.`;

type Outcome = {
  committed: boolean; saved: number; skipped?: number; newPartners?: string[]; errors: (ImportError & { path: string })[];
};
type Command = { args: number; run: (db: Db, args: string[], options: { commit: boolean }) => Promise<Outcome> };

const inFile = (path: string, errors: ImportError[]) => errors.map((error) => ({ ...error, path }));

const COMMANDS: Record<string, Command> = {
  accounts: {
    args: 1,
    run: async (db, [path], options) => {
      const result = await importAccounts(db, readFileSync(path!), options);
      return { ...result, errors: inFile(path!, result.errors) };
    },
  },
  documents: {
    args: 1,
    run: async (db, [path], options) => {
      const result = await importDocuments(db, readFileSync(path!), options);
      return { ...result, errors: inFile(path!, result.errors) };
    },
  },
  journal: {
    args: 1,
    run: async (db, [path], options) => {
      const result = await importJournal(db, readFileSync(path!), options);
      return { ...result, errors: inFile(path!, result.errors) };
    },
  },
  rates: {
    args: 1,
    run: async (db, [path], options) => {
      const result = await importRates(db, readFileSync(path!), options);
      return { ...result, errors: inFile(path!, result.errors) };
    },
  },
  opening: {
    args: 3,
    run: async (db, [date, balances, documents], options) => {
      const paths = { balances: balances!, documents: documents! };
      const files = { balances: readFileSync(paths.balances), documents: readFileSync(paths.documents) };
      const result = await importOpening(db, { date: parseDate(date!), ...files }, options);
      return { ...result, errors: result.errors.map((error) => ({ ...error, path: paths[error.file] })) };
    },
  },
  year: {
    args: 1,
    run: async (db, [year], { commit }) => ({
      committed: await allOrNothing(db, commit, [], (tx) => openYear(tx, year!)), saved: 12, errors: [],
    }),
  },
};

function report({ committed, saved, skipped = 0, newPartners = [], errors }: Outcome) {
  for (const { path, line, message } of errors) console.error(`${path}:${line}: ${message}`);
  console.log(`New: ${saved}. Already saved: ${skipped}. Errors: ${errors.length}.`);
  if (newPartners.length > 0) console.log(`New partners: ${newPartners.join(", ")}`);
  if (committed) console.log("Saved.");
  else if (errors.length > 0) console.log("Nothing was saved. Correct the errors and run it again.");
  else console.log("Preview only, nothing was saved. Add --commit to save.");
}

function readArguments() {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { commit: { type: "boolean", default: false } } });
    const [name = "", ...args] = positionals;
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    return command?.args === args.length ? { command, args, commit: values.commit } : undefined;
  } catch {
    return undefined;
  }
}

const input = readArguments();
if (!input) fail(USAGE);
else {
  await withDatabase(async (db) => {
    const outcome = await input.command.run(db, input.args, { commit: input.commit });
    report(outcome);
    if (outcome.errors.length > 0) process.exitCode = 1;
  });
}
