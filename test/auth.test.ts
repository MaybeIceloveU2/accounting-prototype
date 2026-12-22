import { spawnSync } from "node:child_process";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { hashPassword, verifyPassword } from "../src/auth/password";
import { login, logout, sessionUser } from "../src/auth/session";
import { addUser, changePassword, changeUser } from "../src/auth/users";
import { importRates } from "../src/import/rates";
import { closePeriod, postEntry } from "../src/ledger";
import { parseMoney } from "../src/money";
import { pool, resetDatabase, someoneWaitsForLock } from "./db";
import { appDatabaseUrl, testDatabaseUrl } from "./test-database-url";

const PASSWORD = "synthetic password";
const appPool = new pg.Pool({ connectionString: appDatabaseUrl() });
// Users are managed by the owner of the database. Everything else runs as the app does.
const owner = drizzle(pool);
const app = drizzle(appPool);

const auditLog = async () =>
  (await pool.query("SELECT user_id, action, record FROM audit_log ORDER BY id")).rows as { user_id: number | null; action: string; record: Record<string, unknown> }[];
const actions = async () => (await auditLog()).map(({ action }) => action);
const loginToken = async (password = PASSWORD) => (await login(app, "somchai", password))?.token;

beforeEach(async () => {
  await resetDatabase();
  await addUser(owner, { username: "somchai", role: "viewer", password: PASSWORD });
});
afterAll(() => Promise.all([pool.end(), appPool.end()]));

describe("passwords", () => {
  test("are stored as argon2id with a new salt each time", async () => {
    const [first, second] = [await hashPassword(PASSWORD), await hashPassword(PASSWORD)];
    expect(first).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[\w+/]{22}\$[\w+/]{43}$/);
    expect(first).not.toBe(second);
    expect(await verifyPassword(PASSWORD, first)).toBe(true);
    expect(await verifyPassword(`${PASSWORD}.`, first)).toBe(false);
  });

  test("match the test vector of another implementation", async () => {
    // Made with the reference implementation: echo -n password | argon2 somesalt -id -t 2 -k 19456 -p 1 -l 32 -e
    const hash = "$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$PL01amPyeUuxG7H0vIr5X+qHkZvWnHmGBGXFYvh8z2E";
    expect(await verifyPassword("password", hash)).toBe(true);
  });

  test("must have 12 characters", async () => {
    await expect(hashPassword("12345678901")).rejects.toThrow("at least 12 characters");
  });
});

describe("login", () => {
  test("gives a token that finds the user, and stores only its hash", async () => {
    const session = await login(app, " SomChai ", PASSWORD);
    expect(session!.token).toMatch(/^[\w-]{43}$/);
    expect(await sessionUser(app, session!.token)).toEqual({ id: 1, username: "somchai", role: "viewer" });
    const { rows } = await pool.query("SELECT to_jsonb(s)::text AS row FROM sessions s");
    expect(rows).toHaveLength(1);
    expect(rows[0].row).not.toContain(session!.token);
  });

  test("refuses a wrong password, an unknown name and a disabled user in the same way", async () => {
    await addUser(owner, { username: "malee", role: "editor", password: PASSWORD });
    await changeUser(owner, "malee", { disabled: true });
    expect(await login(app, "somchai", "wrong password")).toBeUndefined();
    expect(await login(app, "nobody", PASSWORD)).toBeUndefined();
    expect(await login(app, "malee", PASSWORD)).toBeUndefined();
  });

  // S4
  test("locks the user for 15 minutes after five wrong passwords", async () => {
    for (let attempt = 1; attempt <= 5; attempt += 1) expect(await loginToken("wrong password")).toBeUndefined();
    expect(await loginToken()).toBeUndefined();
    const { rows: [user] } = await pool.query("SELECT extract(epoch FROM locked_until - now())::int AS seconds FROM users");
    expect(user.seconds).toBeGreaterThan(880);
    expect(user.seconds).toBeLessThanOrEqual(900);

    await pool.query("UPDATE users SET locked_until = now() - interval '1 second'");
    expect(await loginToken("wrong password")).toBeUndefined();
    expect(await loginToken()).toBeDefined();
  });

  test("starts counting again after a correct password", async () => {
    for (let round = 1; round <= 2; round += 1) {
      for (let attempt = 1; attempt <= 4; attempt += 1) await loginToken("wrong password");
      expect(await loginToken()).toBeDefined();
    }
  });

  test("counts wrong passwords that arrive at the same time", async () => {
    await Promise.all(Array.from({ length: 8 }, () => loginToken("wrong password")));
    expect(await loginToken()).toBeUndefined();
    expect((await actions()).filter((action) => action === "login failed")).toHaveLength(5);
  });
});

// S3
describe("a session ends", () => {
  let token: string;
  beforeEach(async () => { token = (await loginToken())!; });
  const works = async () => (await sessionUser(app, token)) !== undefined;

  test("not before anything happens", async () => {
    expect(await works()).toBe(true);
    expect(await sessionUser(app, "")).toBeUndefined();
    expect(await sessionUser(app, `${token}x`)).toBeUndefined();
  });

  test("after logout, but another session of the user stays", async () => {
    const other = (await loginToken())!;
    await logout(app, token);
    expect(await works()).toBe(false);
    expect(await sessionUser(app, other)).toBeDefined();
  });

  test("after eight hours", async () => {
    const { rows: [session] } = await pool.query("SELECT extract(epoch FROM expires_at - now())::int AS seconds FROM sessions");
    expect(session.seconds).toBeGreaterThan(8 * 3600 - 20);
    expect(session.seconds).toBeLessThanOrEqual(8 * 3600);
    await pool.query("UPDATE sessions SET expires_at = now()");
    expect(await works()).toBe(false);
    await loginToken();
    expect((await pool.query("SELECT FROM sessions")).rowCount).toBe(1);
  });

  test("when the password changes", async () => {
    await changePassword(owner, "somchai", "another synthetic password");
    expect(await works()).toBe(false);
    expect(await loginToken()).toBeUndefined();
    expect(await loginToken("another synthetic password")).toBeDefined();
  });

  test("when the user is disabled, and does not come back when the user is enabled", async () => {
    await changeUser(owner, "somchai", { disabled: true });
    expect(await works()).toBe(false);
    await changeUser(owner, "somchai", { disabled: false });
    expect(await works()).toBe(false);
    expect(await loginToken()).toBeDefined();
  });

  test("when the password changes while somebody logs in with the old one", async () => {
    const late = await owner.transaction(async (tx) => {
      await changePassword(tx, "somchai", "another synthetic password");
      const attempt = loginToken();
      await someoneWaitsForLock();
      return { attempt };
    });
    expect(await late.attempt).toBeUndefined();
  });
});

describe("the audit log", () => {
  test("records logins, failures and changes of users, without secrets", async () => {
    await loginToken("wrong password");
    await logout(app, (await loginToken())!);
    await changePassword(owner, "somchai", "another synthetic password");
    await changeUser(owner, "somchai", { role: "editor" });
    await changeUser(owner, "somchai", { disabled: true });

    const log = await auditLog();
    expect(log.map(({ user_id, action }) => [user_id, action])).toEqual([
      [null, "add user"], [null, "login failed"], [1, "login"], [1, "session ended"],
      [null, "change password"], [null, "change user"], [null, "change user"],
    ]);
    expect(log[5]!.record).toMatchObject({ username: "somchai", role: "editor" });
    expect(JSON.stringify(log)).not.toMatch(/argon2|_hash/);
  });

  test("records postings, periods and rates, with the user when there is one", async () => {
    await pool.query("INSERT INTO accounts (code, name, type) VALUES ('1000', 'a', 'asset'), ('4000', 'b', 'revenue')");
    await app.execute("INSERT INTO periods (month) VALUES ('2025-01-01')");
    await app.transaction(async (tx) => {
      await tx.execute("SELECT set_config('app.user_id', '1', true)");
      await postEntry(tx, { entryDate: "2025-01-05", description: "sale", lines: [
        { accountId: 1, debit: parseMoney("5") }, { accountId: 2, credit: parseMoney("5") },
      ] });
    });
    await closePeriod(app, "2025-01-01");
    const rates = (rate: string) => new TextEncoder().encode(`tax,category,rate,valid_from,valid_to,source\nvat,standard,${rate},2024-10-01,,law`);
    expect((await importRates(app, rates("7"), { commit: true })).errors).toEqual([]);
    expect((await importRates(app, rates("10"), { commit: true })).errors).toEqual([]);

    const log = (await auditLog()).slice(1);
    expect(log.map(({ user_id, action }) => [user_id, action])).toEqual([
      [null, "open period"], [1, "post entry"], [null, "close period"], [null, "add rate"], [null, "remove rate"], [null, "add rate"],
    ]);
    expect(log[1]!.record).toMatchObject({ id: 1, description: "sale", total: 5 });
  });

  // S5
  test.each([
    "SELECT * FROM audit_log",
    "INSERT INTO audit_log (action, record) VALUES ('x', '{}')",
    "UPDATE audit_log SET action = 'x'",
    "DELETE FROM audit_log",
    "UPDATE users SET role = 'editor'",
    "UPDATE users SET password_hash = 'x'",
    "INSERT INTO users (username, role, password_hash) VALUES ('x', 'editor', 'x')",
    // A trigger on a temporary table would otherwise write whatever the app likes.
    "CREATE TEMP TABLE t (x int); CREATE TRIGGER t AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION record_audit('post entry')",
  ])("cannot be changed or avoided by the app: %s", async (statement) => {
    await expect(appPool.query(statement)).rejects.toMatchObject({ code: "42501" });
  });

  test("cannot be changed by mistake with the owner of the database either", async () => {
    await expect(pool.query("DELETE FROM audit_log")).rejects.toThrow("the audit log only grows");
  });
});

describe("the command for users", () => {
  function run(args: string[], input = "") {
    const { status, stdout, stderr } = spawnSync(process.execPath, ["src/auth/cli.ts", ...args], {
      encoding: "utf8", input, env: { ...process.env, OWNER_DATABASE_URL: testDatabaseUrl() },
    });
    return { status, stdout, stderr };
  }

  test("adds a user, who can log in", async () => {
    expect(run(["add", "malee", "editor"], `${PASSWORD}\n`)).toMatchObject({ status: 0, stderr: "" });
    expect((await sessionUser(app, (await login(app, "malee", PASSWORD))!.token))?.role).toBe("editor");
  });

  test("lists users, and unlocks one", async () => {
    for (let attempt = 1; attempt <= 5; attempt += 1) await loginToken("wrong password");
    expect(run(["list"]).stdout).toMatch(/somchai +viewer +locked/);
    expect(run(["enable", "somchai"]).status).toBe(0);
    expect(run(["list"]).stdout).toMatch(/somchai +viewer +active/);
    expect(await loginToken()).toBeDefined();
  });

  test("changes the password and the role, and disables", async () => {
    expect(run(["password", "somchai"], "another synthetic password\n").status).toBe(0);
    expect(await loginToken("another synthetic password")).toBeDefined();
    expect(run(["role", "somchai", "editor"]).status).toBe(0);
    expect(run(["disable", "somchai"]).status).toBe(0);
    expect(run(["list"]).stdout).toMatch(/somchai +editor +disabled/);
  });

  test.each([
    [["add", "malee", "admin"], PASSWORD, "Unknown role: admin"],
    [["add", "Bad Name", "viewer"], PASSWORD, "Invalid username"],
    [["add", "somchai", "viewer"], PASSWORD, "already exists"],
    [["add", "malee", "viewer"], "short", "at least 12 characters"],
    [["disable", "nobody"], "", "There is no user nobody"],
    [["password", "nobody"], PASSWORD, "There is no user nobody"],
    [["add", "malee"], "", "Usage"],
    [[], "", "Usage"],
  ])("explains what is wrong: %j", (args, input, message) => {
    const { status, stderr } = run(args, input);
    expect(status).toBe(1);
    expect(stderr).toContain(message);
    expect(stderr).not.toContain(PASSWORD);
  });
});
