import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { checkBackup, createBackup, restoreBackup } from "../src/backup/backup";
import { schedulePlist } from "../src/backup/schedule";
import { importDocuments } from "../src/import/documents";
import { importAccounts, openYear } from "../src/import/setup";
import { postEntry, trialBalance } from "../src/ledger";
import { parseMoney } from "../src/money";
import { pool, resetDatabase } from "./db";
import { testDatabaseUrl } from "./test-database-url";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
const owner = testDatabaseUrl();
const emptyUrl = owner.replace(/_test$/, "_restored_test");
const emptyName = pg.escapeIdentifier(new URL(emptyUrl).pathname.slice(1));
let folder: string;

const databases = async () => (await pool.query("SELECT datname FROM pg_database ORDER BY 1")).rows.map((row) => row.datname);
const post = () => postEntry(db, {
  entryDate: "2025-02-01", description: "later",
  lines: [{ accountId: 1, debit: parseMoney("5") }, { accountId: 2, credit: parseMoney("5") }],
});

beforeAll(async () => {
  await resetDatabase();
  await importAccounts(db, fixture("accounts"), { commit: true });
  await openYear(db, "2025");
  await importDocuments(db, fixture("statement-documents"), { commit: true });
});
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "backup-")); });
afterEach(() => rmSync(folder, { recursive: true }));
afterAll(() => pool.end());

describe("creating a backup", () => {
  test("writes a dump and its checksum, which only the user can read", async () => {
    const file = await createBackup(owner, folder);
    expect(readdirSync(folder).toSorted()).toEqual([file, `${file}.sha256`].map((path) => path.slice(folder.length + 1)));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(spawnSync("shasum", ["-a", "256", "-c", `${file}.sha256`], { cwd: folder }).status).toBe(0);
  });

  test("refuses a folder that does not exist, such as a disk that is not connected", async () => {
    await expect(createBackup(owner, join(folder, "disk"))).rejects.toThrow("Is the disk connected?");
    await expect(createBackup(owner, "backups")).rejects.toThrow("must be an absolute path");
  });

  test("leaves nothing behind when the dump fails", async () => {
    await expect(createBackup(owner.replace(/_test$/, "_missing_test"), folder)).rejects.toThrow("does not exist");
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe("S6: checking a backup", () => {
  test("restores it apart from the ledger and finds the same entries", async () => {
    const before = await databases();
    const file = await createBackup(owner, folder);
    expect(await checkBackup(file, owner)).toEqual({ entries: 9, newer: 0 });
    expect(await databases()).toEqual(before);
  });

  test("counts what was posted after the backup", async () => {
    const file = await createBackup(owner, folder);
    await post();
    expect(await checkBackup(file, owner)).toEqual({ entries: 9, newer: 1 });
  });

  test("fails when an entry differs from the ledger", async () => {
    const file = await createBackup(owner, folder);
    const change = (text: string) => pool.query(`
      BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE journal_entries SET description = ${text} WHERE id = 1; COMMIT`);
    await change("description || '!'");
    try {
      await expect(checkBackup(file, owner)).rejects.toThrow("differ from the ledger");
    } finally {
      await change("rtrim(description, '!')");
    }
  });

  test("fails for a damaged file, a missing checksum and a file that is no backup", async () => {
    const before = await databases();
    const file = await createBackup(owner, folder);
    const good = readFileSync(file);
    const damaged = Buffer.from(good);
    damaged[Math.floor(good.length / 2)]! ^= 1;
    writeFileSync(file, damaged);
    await expect(checkBackup(file, owner)).rejects.toThrow("does not match its checksum");
    writeFileSync(file, good.subarray(0, 1000));
    await expect(checkBackup(file, owner)).rejects.toThrow("does not match its checksum");
    writeFileSync(file, good);
    renameSync(`${file}.sha256`, join(folder, "gone"));
    await expect(checkBackup(file, owner)).rejects.toThrow("has no checksum");
    expect(await databases()).toEqual(before);
  });
});

describe("restoring a backup", () => {
  beforeEach(async () => { await pool.query(`CREATE DATABASE ${emptyName}`); });
  afterEach(async () => { await pool.query(`DROP DATABASE ${emptyName} WITH (FORCE)`); });

  test("brings back the balances and the rules", async () => {
    const file = await createBackup(owner, folder);
    await restoreBackup(file, emptyUrl);
    const restored = new pg.Pool({ connectionString: emptyUrl });
    try {
      expect(await trialBalance(drizzle(restored), "2025-12-31")).toEqual(await trialBalance(db, "2025-12-31"));
      await expect(restored.query("UPDATE journal_entries SET description = 'x'")).rejects.toThrow("immutable");
      const { rows } = await restored.query("SELECT has_table_privilege('accounting_app', 'journal_lines', 'INSERT') AS app");
      expect(rows).toEqual([{ app: true }]);
    } finally {
      await restored.end();
    }
  });

  test("never writes into a database that already has tables", async () => {
    const file = await createBackup(owner, folder);
    await expect(restoreBackup(file, owner)).rejects.toThrow("is not empty");
  });
});

describe("the command", () => {
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ["src/backup/cli.ts", ...args], {
      encoding: "utf8", env: { ...process.env, OWNER_DATABASE_URL: owner, BACKUP_DIR: folder },
    });
    return { status, stdout, stderr };
  };

  test("creates a backup and checks the last one", () => {
    expect(run("check")).toMatchObject({ status: 1, stderr: expect.stringContaining("There is no backup") });
    expect(run()).toMatchObject({ status: 0, stderr: "", stdout: expect.stringContaining("Saved") });
    expect(run("check")).toMatchObject({ status: 0, stderr: "", stdout: expect.stringMatching(/restores.*\nEntries: \d+/) });
  });

  test.each([[["restore"]], [["crate"]], [["create", "x"]]])("explains its use for %j", (args) =>
    expect(run(...args)).toMatchObject({ status: 1, stderr: expect.stringContaining("Usage") }));
});

test("the daily schedule escapes the paths of this computer", () => {
  const plist = schedulePlist({ project: "/Users/a & b/<x>", node: "/bin/node", path: "/usr/bin" });
  expect(plist).toContain("<string>/Users/a &amp; b/&lt;x&gt;</string>");
  expect(plist).toContain("<key>Hour</key><integer>20</integer>");
  expect(plist).toContain("src/backup/cli.ts create &amp;&amp;");
});
