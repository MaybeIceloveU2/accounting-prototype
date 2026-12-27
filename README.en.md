# Accounting prototype

[ไทย](README.md) | English

A double-entry accounting system for a small B2B company in Thailand. It runs next to the company's existing accounting program and compares the balances every month. It does not replace that program.

> **Status: prototype.** No accountant has reviewed its accounting and tax rules yet. The tax reports are for checking only. Do not file taxes with them.

![Balance sheet with invented data](docs/images/balance-sheet.jpg)

The screens are in Thai, because its users read Thai.

## Try the demo

You need Node.js 24.15.0 or later (version 24 only) and Docker, which must be running. You do not need a `.env` file.

```sh
npm ci
npm run demo
```

Open <http://localhost:3100> and log in as `malee` (can save) or `somchai` (can only read). The password is `demo password`.

- One invoice of March 2026 (มีนาคม 2569) has VAT that is wrong by 0.01. The VAT page, ภาษีมูลค่าเพิ่ม, warns about it.
- On the import page, นำเข้าไฟล์, check `demo/try/documents-with-errors.csv` to see the errors by line. Use `demo/try/documents.csv` to save something.
- For Macs with an Apple processor and for Windows 11 there is an app with its own window under [Releases](https://github.com/MaybeIceloveU2/accounting-prototype/releases). It needs no Docker and no Node.js. The [user guide](docs/USAGE.en.md#demo-app-mac-and-windows) tells how to open it the first time.
- Ctrl+C stops the site. `npm run demo:reset` deletes the data of the demo and stops its database.

All data is invented. The demo has its own database, passwords, port and volume, and refuses to work with any other database.

| VAT report with a warning | A file with errors cannot be saved |
|---|---|
| ![VAT report](docs/images/vat.jpg) | ![Import page](docs/images/import-errors.jpg) |

## The problem

A small company pays for its accounting program every year. Before it can move to another system, it has to be sure that the numbers are right. Accounting that is wrong without anybody noticing is worse than no system at all.

So this project does not start by replacing the old program. It posts the same source documents, then compares every account with the old program every month. Every difference is shown and needs a reason. [Phase 8 of the plan](docs/PLAN.md) lists what must be true before the old program can go.

## What it does

- Posts invoices, credit notes, expenses, receipts and payments, and tracks what is still owed.
- Imports CSV files after a preview. One wrong row means that nothing is saved, and importing a file twice adds nothing.
- Compares balances with the old program down to the document, and keeps the reason for each difference.
- Reports: trial balance, income statement, balance sheet, VAT and withholding tax.
- Closes months and years. Has logins with two roles, an audit log, and backups with a restore check.

## Architecture

```mermaid
flowchart TB
  browser[Browser] --> web[Next.js<br/>checks session and role]
  terminal[Terminal] --> cli[npm commands]
  web --> core
  cli --> core
  subgraph core[Shared code]
    files[Read and check CSV] --> posting[Turn documents into entries]
    posting --> ledger[Ledger]
    reports[Statements and tax reports]
    reconcile[Reconciliation]
  end
  core -->|restricted role| db[(PostgreSQL<br/>constraints and triggers)]
  owner[Migrations, backups, users] -->|database owner| db
```

It is one application, built with Next.js, strict TypeScript, PostgreSQL, Drizzle and decimal.js. The site and the commands call the same code, so they follow the same rules.

| Path | Purpose |
|---|---|
| `src/posting.ts`, `src/ledger.ts`, `src/money.ts` | Posting rules, posting and closing, money and rounding |
| `src/import`, `src/reconcile`, `src/report` | Import, reconciliation, statements and tax |
| `src/auth`, `src/web`, `src/app` | Users and sessions, code for the site, pages |
| `drizzle` | Migrations, including the triggers that enforce the accounting rules |

## Trade-offs

| Choice | What it gives | What it costs |
|---|---|---|
| PostgreSQL enforces the accounting rules too, not only the code | Neither direct SQL nor a bug can unbalance the ledger | Some rules exist twice, and changing them takes a migration |
| Posted entries cannot be changed or deleted, and closed months stay closed | A complete history that can be checked later | Mistakes need a reversing entry, so there are more entries |
| The app uses a role that does not own the database | A hole in the app cannot switch off triggers or edit the audit log | Two database connections to set up |
| Money is `NUMERIC(18,2)`, `Decimal` and strings, never `number` | No floating-point errors | More code than plain arithmetic |
| Tax rates are used to check and warn, not to correct | Amounts always match the real document | Somebody has to read the warnings |
| Tests use a real PostgreSQL and the real site, without mocks | Triggers, permissions and sessions are really tested | Needs Docker, and is slower than unit tests |
| Only one computer can open it | Far less risk, and no server to look after | No access from other devices |

[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) (in Thai) lists the threats it handles and those it does not.

## How Claude Code was used

Claude Code wrote the code and the tests. The owner of the project set the rules, approved the plan of every phase, made the decisions and ordered the merges.

1. **The rules are in the repository.** [CLAUDE.md](CLAUDE.md) holds the accounting rules, the data rules and what "done" means.
2. **One phase at a time.** Claude proposed a plan with options, and changed code only after approval. Each part became a pull request that passed CI.
3. **Answers before code.** The [golden cases](docs/GOLDEN_CASES.md) (in Thai) are amounts worked out by hand. Claude may not change an expected amount on its own.
4. **Tests fail first.** Important protections, such as the role check, were also removed on purpose to see whether a test notices.
5. **Ask instead of guessing.** Unclear tax rules became open questions in the [plan](docs/PLAN.md) (in Thai).
6. **No real data.** Only invented data is used, and the [settings](.claude/settings.json) stop Claude from reading `.env`, company data and backups.

Claude cannot replace the review by an accountant, which has not happened yet.

## Using it

The [user guide](docs/USAGE.en.md) covers installation, all commands and backups.

## Not done yet

- An accountant has not reviewed the golden cases and the decisions.
- There is no converter for files of the old program.
- File errors and tax warnings are in English, while the rest of the site is in Thai.
- Detailed payroll, e-Tax, tax filing, stock, several companies and several currencies are not supported.

## License

The code of this project is under the [MIT license](LICENSE). The programs and libraries inside the app keep their own licenses, see the [user guide](docs/USAGE.en.md).
