import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
const KEY = "synthetic key, only for these tests";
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
  test("writes a dump and its signature, which only the user can read", async () => {
    const file = await createBackup(owner, folder, KEY);
    expect(readdirSync(folder).toSorted()).toEqual([file, `${file}.hmac`].map((path) => path.slice(folder.length + 1)));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(`${file}.hmac`, "utf8")).toBe(createHmac("sha256", KEY).update(`${basename(file)}\0`).update(readFileSync(file)).digest("hex"));
  });

  test("refuses a folder that does not exist, such as a disk that is not connected", async () => {
    await expect(createBackup(owner, join(folder, "disk"), KEY)).rejects.toThrow("Is the disk connected?");
    await expect(createBackup(owner, "backups", KEY)).rejects.toThrow("must be an absolute path");
  });

  test("leaves nothing behind when the dump fails", async () => {
    await expect(createBackup(owner.replace(/_test$/, "_missing_test"), folder, KEY)).rejects.toThrow("does not exist");
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe("S6: checking a backup", () => {
  test("restores it apart from the ledger and finds the same entries", async () => {
    const before = await databases();
    const file = await createBackup(owner, folder, KEY);
    expect(await checkBackup(file, owner, KEY)).toEqual({ entries: 9, newer: 0 });
    expect(await databases()).toEqual(before);
  });

  test("counts what was posted after the backup", async () => {
    const file = await createBackup(owner, folder, KEY);
    await post();
    expect(await checkBackup(file, owner, KEY)).toEqual({ entries: 9, newer: 1 });
  });

  test("fails when an entry differs from the ledger", async () => {
    const file = await createBackup(owner, folder, KEY);
    const change = (text: string) => pool.query(`
      BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE journal_entries SET description = ${text} WHERE id = 1; COMMIT`);
    await change("description || '!'");
    try {
      await expect(checkBackup(file, owner, KEY)).rejects.toThrow("differ from the ledger");
    } finally {
      await change("rtrim(description, '!')");
    }
  });

  test("fails for a damaged file and a missing signature", async () => {
    const before = await databases();
    const file = await createBackup(owner, folder, KEY);
    const good = readFileSync(file);
    const damaged = Buffer.from(good);
    damaged[Math.floor(good.length / 2)]! ^= 1;
    writeFileSync(file, damaged);
    await expect(checkBackup(file, owner, KEY)).rejects.toThrow("does not match its signature");
    writeFileSync(file, good.subarray(0, 1000));
    await expect(checkBackup(file, owner, KEY)).rejects.toThrow("does not match its signature");
    writeFileSync(file, good);
    renameSync(`${file}.hmac`, join(folder, "gone"));
    await expect(checkBackup(file, owner, KEY)).rejects.toThrow("has no signature");
    expect(await databases()).toEqual(before);
  });
});

// A restore runs what is in the file as the owner of the database, so a file from somebody else is dangerous.
test("refuses a backup that was made without the key, before anything in it runs", async () => {
  const file = await createBackup(owner, folder, "somebody else, who can write to the disk");
  await expect(checkBackup(file, owner, KEY)).rejects.toThrow("does not match its signature");
  await expect(restoreBackup(file, emptyUrl, KEY)).rejects.toThrow("does not match its signature");
});

test("refuses an old backup under a new name, which would look like the last one", async () => {
  const file = await createBackup(owner, folder, KEY);
  const renamed = join(folder, "accounting-29990101T000000000Z.dump");
  renameSync(file, renamed);
  renameSync(`${file}.hmac`, `${renamed}.hmac`);
  await expect(checkBackup(renamed, owner, KEY)).rejects.toThrow("does not match its signature");
});

test("leaves no copy of the ledger in the temporary folder", async () => {
  const copies = () => readdirSync(tmpdir()).filter((name) => name.startsWith("accounting-private-"));
  const file = await createBackup(owner, folder, KEY);
  await checkBackup(file, owner, KEY);
  await expect(checkBackup(file, owner, `${KEY}!`)).rejects.toThrow("signature");
  expect(copies()).toEqual([]);
});

test("refuses a key that is easy to guess", async () => {
  await expect(createBackup(owner, folder, "short")).rejects.toThrow("BACKUP_KEY must have at least 32 characters");
  expect(readdirSync(folder)).toEqual([]);
});

describe("restoring a backup", () => {
  beforeEach(async () => { await pool.query(`CREATE DATABASE ${emptyName}`); });
  // A pool ends before its connections have closed. Without FORCE, the drop waits for them instead of breaking them.
  afterEach(async () => { await pool.query(`DROP DATABASE ${emptyName}`); });

  test("brings back the balances and the rules", async () => {
    const file = await createBackup(owner, folder, KEY);
    await restoreBackup(file, emptyUrl, KEY);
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
    const file = await createBackup(owner, folder, KEY);
    await expect(restoreBackup(file, owner, KEY)).rejects.toThrow("is not empty");
  });
});

describe("the command", () => {
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ["src/backup/cli.ts", ...args], {
      encoding: "utf8", env: { ...process.env, OWNER_DATABASE_URL: owner, BACKUP_DIR: folder, BACKUP_KEY: KEY },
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
