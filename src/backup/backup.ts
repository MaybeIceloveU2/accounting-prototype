import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import pg from "pg";
import { APP_ROLE } from "../db/app-role.ts";

const PROJECT = join(import.meta.dirname, "../..");

const databaseOf = (url: string) => {
  const { username, pathname } = new URL(url);
  return { user: decodeURIComponent(username), name: decodeURIComponent(pathname.slice(1)) };
};

/**
 * Runs a PostgreSQL tool inside the container, so its version always fits the server.
 * shortcut: only for the database of compose.yaml, use tools on this computer when it runs elsewhere.
 */
async function runTool(args: string[], files: { input?: string; output?: string }): Promise<void> {
  // Only this user can read a backup, and an existing file is never overwritten.
  const file = files.output ? await open(files.output, "wx", 0o600) : await open(files.input!, "r");
  try {
    const child = spawn("docker", ["compose", "exec", "-T", "db", ...args], {
      cwd: PROJECT, stdio: [files.input ? file.fd : "ignore", files.output ? file.fd : "ignore", "pipe"],
    });
    let problem = "";
    child.stderr!.setEncoding("utf8").on("data", (text: string) => { problem += text; });
    const code = await new Promise<number | null>((resolve, reject) => { child.on("error", reject).on("close", resolve); });
    if (code !== 0) throw new Error(`${args[0]} failed: ${problem.trim() || `exit code ${code}`}`);
    if (files.output) await file.sync();
  } finally {
    await file.close();
  }
}

async function withClient<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

async function checksum(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/** Saves the whole database as one file in `folder`, and returns its path. */
export async function createBackup(ownerUrl: string, folder: string): Promise<string> {
  if (!isAbsolute(folder)) throw new Error("BACKUP_DIR must be an absolute path");
  // The folder is never created, because then a missing disk would look like a working backup.
  if (!(await stat(folder).catch(() => undefined))?.isDirectory()) throw new Error(`There is no folder ${folder}. Is the disk connected?`);

  const file = join(folder, `accounting-${new Date().toISOString().replaceAll(/[-:.]/g, "")}.dump`);
  const partial = `${file}.partial`;
  const { user, name } = databaseOf(ownerUrl);
  try {
    await runTool(["pg_dump", "--format=custom", `--username=${user}`, name], { output: partial });
    await writeFile(`${file}.sha256`, `${await checksum(partial)}  ${basename(file)}\n`, { mode: 0o600 });
    // Last, so a file with the final name is always complete.
    await rename(partial, file);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  return file;
}

async function assertUndamaged(file: string): Promise<void> {
  const expected = await readFile(`${file}.sha256`, "utf8").catch(() => { throw new Error(`${file} has no checksum`); });
  if (expected.split(" ")[0] !== (await checksum(file))) throw new Error(`${file} does not match its checksum`);
}

/** Restores a backup into an empty database. All of it is restored, or nothing. */
export async function restoreBackup(file: string, ownerUrl: string): Promise<void> {
  await assertUndamaged(file);
  const { user, name } = databaseOf(ownerUrl);
  await withClient(ownerUrl, async (client) => {
    const { rows } = await client.query("SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace LIMIT 1");
    if (rows.length > 0) throw new Error(`The database ${name} is not empty`);
    // Roles are not part of a backup, but the grants to this one are.
    const role = await client.query("SELECT FROM pg_roles WHERE rolname = $1", [APP_ROLE]);
    if (role.rowCount === 0) await client.query(`CREATE ROLE ${APP_ROLE} NOLOGIN`);
  });
  await runTool(["pg_restore", "--single-transaction", `--username=${user}`, `--dbname=${name}`], { input: file });
}

/** Posted entries and documents never change, so a backup must have the same ones as the ledger. */
async function ledgerUpTo(client: pg.Client, lastId: string) {
  const { rows: [found] } = await client.query<{ entries: number; content: string }>(`
    SELECT (SELECT count(*)::int FROM journal_entries WHERE id <= $1) AS entries, md5(concat_ws('#',
      (SELECT string_agg(ROW(id, entry_date, description, reference, total, reverses_entry_id, closing)::text, '' ORDER BY id)
        FROM journal_entries WHERE id <= $1),
      (SELECT string_agg(ROW(entry_id, line_no, account_id, debit, credit)::text, '' ORDER BY entry_id, line_no)
        FROM journal_lines WHERE entry_id <= $1),
      (SELECT string_agg(ROW(id, kind, number, document_date, partner_id, account_id, amount, vat, withheld, entry_id)::text, '' ORDER BY id)
        FROM documents WHERE entry_id <= $1)
    )) AS content`, [lastId]);
  return found!;
}

const lastEntry = async (client: pg.Client) =>
  (await client.query<{ id: string }>("SELECT coalesce(max(id), 0) AS id FROM journal_entries")).rows[0]!.id;

/** Proves that a backup works: restores it into a temporary database and compares it with the ledger. */
export async function checkBackup(file: string, ownerUrl: string): Promise<{ entries: number; newer: number }> {
  await assertUndamaged(file);
  const temporary = new URL(ownerUrl);
  temporary.pathname += "_restore_check";
  const name = pg.escapeIdentifier(databaseOf(temporary.href).name);

  return withClient(ownerUrl, async (ledger) => {
    // One can be left over when an earlier check was interrupted.
    await ledger.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await ledger.query(`CREATE DATABASE ${name}`);
    try {
      await restoreBackup(file, temporary.href);
      const { last, restored } = await withClient(temporary.href, async (client) => {
        const id = await lastEntry(client);
        return { last: id, restored: await ledgerUpTo(client, id) };
      });
      const { entries, content } = await ledgerUpTo(ledger, last);
      if (entries !== restored.entries || content !== restored.content) throw new Error(`The entries in ${file} differ from the ledger`);
      const { rowCount } = await ledger.query("SELECT FROM journal_entries WHERE id > $1", [last]);
      return { entries, newer: rowCount! };
    } finally {
      await ledger.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  });
}
