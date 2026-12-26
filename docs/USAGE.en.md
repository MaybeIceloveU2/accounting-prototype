# User guide

[ไทย](USAGE.md) | English

## Requirements

- Node.js 24.15.0 or later (version 24 only)
- Docker with Docker Compose, such as OrbStack or Docker Desktop. It must be running.

## Getting started

Run these in the project folder, in this order.

```bash
npm ci
cp .env.example .env
docker compose up -d --wait
npm run db:migrate
```

Add the first user, then open the site. The command asks for a password.

```sh
npm run user -- add somchai editor
npm run build
npm start
```

Open <http://127.0.0.1:3000>. Only this computer can reach it.

The PostgreSQL of this project uses port `5433`, so it does not clash with one that may already run on port `5432`.

The app and its commands use the role `accounting_app` in `DATABASE_URL`. It cannot switch off the accounting rules, or change or delete entries.
`OWNER_DATABASE_URL` is the owner of the database. Only migrations, backups and managing users need it.
If you have a `.env` from an earlier version, compare it with `.env.example` and add what is missing.

## Demo app (Mac and Windows)

The app has its own window, and brings its own database and Node.js. Whoever uses it needs no Docker, no Node.js and no source code.
It only has invented data for now. **Do not enter real data**, because the app has no backup yet.

Download the `.zip` file from [Releases](https://github.com/MaybeIceloveU2/accounting-prototype/releases).

**Mac with an Apple processor:** the `mac` file.

1. Download the file.
2. Unpack it and drag **Accounting Demo** to Applications.
3. Open the app. macOS blocks it the first time, because it has no signature from Apple. Close the warning.
4. Go to System Settings > Privacy & Security, scroll down to Security and click **Open Anyway**.

**Windows 11:** the `windows` file.

1. Right-click the downloaded file, choose Extract All, and unpack it where you want to keep the app. The app does not work from inside the `.zip` file.
2. Open **Accounting Demo.exe** in the new folder.
3. If Windows shows a blue warning, because the app has no certificate, click **More info** and then **Run anyway**.

- The menu **ไฟล์ตัวอย่าง** (sample files) opens the files to try on the import page.
- The data and the log are in `~/Library/Application Support/Accounting Demo`, or `%APPDATA%\Accounting Demo` on Windows. To start again, quit the app and delete this folder.
- The licenses of the programs and libraries in the app are in `resources/licenses`, and in `app/node_modules` next to it. On a Mac, right-click the app, choose Show Package Contents and open `Contents`.

### Making the file yourself

`npm run app:build` makes a `.zip` file in `dist`, for the kind of computer that builds it. It needs the internet to fetch the licenses, and on Windows also Visual Studio with the C++ tools.
`npm run app` opens the app from the source code, without making a file.

To release a new version, change the number with `npm version <number> --no-git-tag-version` and merge that into `main`. Then push a tag such as `v0.2.0`.
GitHub builds the app for Mac and Windows, tests it and puts the files in a draft release. Try the files first, then publish the release yourself.

## Commands

| Command | What it does |
|---|---|
| `npm run build` | Makes the production build. Run it again when the code changes |
| `npm start` | Opens the site from the last build |
| `npm run user -- <command>` | Manages users, see Users |
| `npm run app` | Builds the site and opens the demo app from the source code |
| `npm run app:build` | Makes a `.zip` file of the demo app, see Demo app |
| `npm run test:app` | Tests an app that was built. `DESKTOP_APP` says where it is |
| `npm run demo` | Opens the demo, with invented data in a separate database |
| `npm run demo:reset` | Deletes the database of the demo, to start again |
| `npm run dev` | Opens the site in development mode |
| `npm run lint` | Checks the code with ESLint |
| `npm run typecheck` | Checks the types |
| `npm test` | Runs the tests on a real PostgreSQL |
| `npm run test:web` | Builds the site and tests the real one. It uses the same test database, so do not run it together with `npm test` |
| `npm run import -- <command>` | Imports CSV files, see Importing data |
| `npm run reconcile -- <month> <trial balance> <ledger>` | Compares with the old program, see Reconciliation |
| `npm run report -- <report>` | Shows statements and tax reports, see Financial statements and Tax reports |
| `npm run close -- <command>` | Closes a month or a year, see Closing |
| `npm run backup` | Makes a backup, see Backups |
| `npm run restore-check` | Tests that the last backup can really be restored |
| `npm run db:generate` | Makes a migration from `src/db/schema.ts` |
| `npm run db:migrate` | Runs new migrations, and sets the password of the app's role |
| `docker compose down` | Stops the database. The data stays |

`npm test` deletes and recreates the database in `TEST_DATABASE_URL` every time.
Its name must end with `_test`, or the tests do not run.

## Users

There is no sign-up page and no default password. Users are added and changed only with commands on this computer.

```sh
npm run user -- list
npm run user -- add <name> <viewer|editor>
npm run user -- password <name>
npm run user -- role <name> <viewer|editor>
npm run user -- disable <name>
npm run user -- enable <name>
```

- A `viewer` only reads reports. An `editor` can also import files on the site.
- A password has at least 12 characters. Five wrong ones lock the user for 15 minutes. `enable` ends the lock early.
- A login lasts 8 hours. Changing the password or using `disable` ends all logins of the user at once.
- The table `audit_log` records postings, opened and closed months, changes to tax rates and users, and logins. There is no page to read it yet.

## Importing data

Every command is a preview, and saves only with `--commit`. If a single row is wrong, nothing is saved.
Run them in this order.

```bash
npm run import -- accounts test/fixtures/accounts.csv --commit
npm run import -- opening 31/12/2568 test/fixtures/opening-balances.csv test/fixtures/opening-documents.csv --commit
npm run import -- year 2569 --commit
npm run import -- documents test/fixtures/documents.csv --commit
npm run import -- journal test/fixtures/journal.csv --commit
npm run import -- rates docs/tax-rates.csv --commit
```

`documents` and `journal` also work on the import page of the site, นำเข้าไฟล์. A file must be checked there before it can be saved, and can be 1 MB at most.
The audit log names the user of an import on the site, but not of a command. The other imports have no page.

- The files in `test/fixtures` are invented. They also show which columns a file needs.
- Dates are `dd/mm/yyyy` or `yyyy-mm-dd`, in the Buddhist or the common era. Files are UTF-8 or Windows-874.
- A receipt, payment or credit note that settles several documents has one row for each of them.
- `opening` works only once, before there are other entries. Enter receivables and payables as they are in the old trial balance.
  Open documents use the account with the role `opening_balance`, and `amount` is the open amount including VAT.
- `journal` is for entries without a document, such as salaries, depreciation and tax payments. Rows with the same `reference` are one entry.
  It cannot use the receivable, payable and opening balance accounts, because open amounts are worked out from documents.
- `rates` are the tax rates with their dates and sources. A new file replaces all earlier rates. When the law changes, edit `docs/tax-rates.csv` and import it again.
- There is no converter for files of the old accounting program yet.

## Reconciliation

This works right after the import commands above.

```bash
npm run reconcile -- 2569-01 test/fixtures/their-balances.csv test/fixtures/their-ledger.csv
```

- The trial balance is at the end of the month. The ledger must start on the first day after the opening balances.
- The report shows every difference by document, and separately what no document explains. Nothing is rounded away.
- Entries are matched by document number. If several documents share a number, their amounts are added up and the report warns about it.
- Comparing across years works once the year is closed. Our closing entry is `CLOSE-<year>`, in the common era. If the old program uses another number,
  the report shows two entries that may be the same one. If the old ledger has no closing entry, the report shows a part that it cannot explain.

Record the reason for a difference as `our_error`, `their_error`, `timing` or `method`.

```text
npm run reconcile -- explain 2569-01 <trial balance> <ledger> INV-002 method "rounded per line"
npm run reconcile -- explain 2569-01 <trial balance> <ledger> account:2100 their_error "typing mistake"
```

A reason cannot be changed or deleted, so record a new one instead. If the difference changes, it needs a new reason.

## Financial statements

```bash
npm run report -- profit 2569-01 2569-02
npm run report -- balance 2569-02
```

- `profit` is the income statement from the first to the last month, without the closing entries of a year.
- `balance` is the balance sheet at the end of the month. It shows profit that is not closed yet on its own line, and checks that assets = liabilities + equity.
- Both follow the chart of accounts, not an official filing format.

## Tax reports

```bash
npm run report -- vat 2569-02
npm run report -- withholding 2569-01
```

**They are for checking only. Do not file taxes with them.** They have no tax IDs or branches, and do not separate the forms ภ.ง.ด.3 and ภ.ง.ด.53.

- They follow the month of the entry. A voided document is negative in the month in which it was voided.
- A line that starts with `!` is a warning: for example, the tax does not match the rate, the entry is in another month than the document, input VAT is older than six months, or no rate is known for the date. The amounts are never corrected.
- `Difference` must be 0. Anything else means that a document posted tax to the wrong account.
- Entries without a document, such as tax payments, are listed separately and do not count as tax of the month.
- The base of withholding tax is the share before VAT of the settled documents. It is `unknown` for documents from the opening balances.
- A receipt or payment that mixes documents with and without withholding tax gets a warning, because the base counts all of them. Check it yourself (`R-001` in the examples is one).

## Closing

```bash
npm run close -- month 2568-12
```

- This is a preview until you add `--commit`. **A closed month cannot be opened again.**
- Only months that have ended can be closed, and only in order.
- At the end of a year, close January to November first. Then run `npm run close -- year <year>`, which moves revenue and expenses to retained earnings and closes December.
- Post the year-end adjustments and reconcile December with the old program first, because revenue and expenses are 0 after closing.
- One account must have the role `retained_earnings`.

## Backups

First set these in `.env`.
- `BACKUP_DIR` is a folder on another disk that macOS encrypts, because the backup files are not encrypted themselves.
- `BACKUP_KEY` is the key that signs the files. Make one with `openssl rand -hex 32`. **Keep a copy in a password manager**, never on the backup disk.

```bash
npm run backup
npm run restore-check
```

- `restore-check` restores to a temporary database, and compares every entry with the real ledger.
- Old backups are never deleted. If the disk is not connected, the backup fails instead of going somewhere else.

**Every day at 20:00, by the clock of the computer (macOS).** Do this once in the project folder. Repeat it if you move the project or change the Node version.

```sh
npm run -s backup -- schedule > ~/Library/LaunchAgents/accounting-prototype.backup.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/accounting-prototype.backup.plist
launchctl kickstart gui/$(id -u)/accounting-prototype.backup
```

The last line runs it right away as a test. The result is in `~/Library/Logs/accounting-prototype.backup.log`.
macOS may stop background jobs from reading the Desktop folder or an external disk. If the log says `Operation not permitted`,
move the project out of Desktop, or give access in System Settings > Privacy & Security.
The computer and Docker must be on. A notification appears when the job fails.
To cancel it, run `launchctl bootout gui/$(id -u)/accounting-prototype.backup`.

**Restoring to a new computer.** The database must be empty. The command never overwrites data.

```sh
docker compose up -d --wait
npm run backup -- restore <.dump file>
npm run db:migrate
```

The `.hmac` file must be next to the `.dump` file, and `.env` needs the same `BACKUP_KEY` as before. Do not rename the files. A file that was changed, renamed or signed with another key is not restored.
If the key is lost, the data is not. You then have to restore it yourself with `pg_restore`, and only from a file that you are sure nobody changed.

## Before you enter real data

1. Change both passwords in `.env` before you create the database for the first time. `POSTGRES_PASSWORD` must match `OWNER_DATABASE_URL`.
2. Turn on FileVault, and see the daily backup pass at least once.
3. Read in [THREAT_MODEL.md](THREAT_MODEL.md) (in Thai) what the system does not protect against.

## Data

Use invented data only. Never commit company data, `.env` files or backups.
The passwords in `compose.yaml`, `.env.example` and `demo/` are for development only.
