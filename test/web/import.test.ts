import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { addUser, changeUser } from "../../src/auth/users";
import { importAccounts, openYear } from "../../src/import/setup";
import { pool, resetDatabase } from "../db";
import { appDatabaseUrl } from "../test-database-url";
import { call, findActions, login, PASSWORD, read, startServer, stopServers } from "./site";

type Answer = { problem?: string; committed?: boolean; saved?: number; skipped?: number; newPartners?: string[]; errors?: { line: number; message: string }[]; ticket?: string };

const db = drizzle(pool);
const csv = (text: string) => new File([text], "test.csv");
const documents = readFileSync("test/fixtures/documents.csv", "utf8");
const journal = readFileSync("test/fixtures/journal.csv", "utf8");
const actions = findActions();
let editor: string;
let viewer: string;

const countSaved = async () => (await pool.query("SELECT count(*)::int AS entries FROM journal_entries")).rows[0].entries as number;

/** Calls an action of the import page, and reads the answer from the stream that React sends. */
async function act(name: string, fields: Record<string, string | File>, cookie = editor): Promise<Answer> {
  const response = await call(actions.find((action) => action.name === name)!, fields, cookie);
  expect(response.status).toBe(200);
  const answer = /^\d+:(\{"(?:problem|committed)".*\})$/m.exec(await response.text())?.[1];
  if (!answer) throw new Error(`${name} gave no answer`);
  return JSON.parse(answer) as Answer;
}
const preview = (kind: string, text: string, cookie?: string) => act("previewImportAction", { kind, file: csv(text) }, cookie);
const save = (kind: string, text: string, ticket: string, cookie?: string) => act("saveImportAction", { kind, file: csv(text), ticket }, cookie);

beforeAll(() => startServer(appDatabaseUrl()), 30_000);
beforeEach(async () => {
  await resetDatabase();
  await importAccounts(db, readFileSync("test/fixtures/accounts.csv"), { commit: true });
  await openYear(db, "2026");
  await addUser(db, { username: "malee", role: "editor", password: PASSWORD });
  await addUser(db, { username: "somchai", role: "viewer", password: PASSWORD });
  [{ cookie: editor }, { cookie: viewer }] = [await login("malee"), await login("somchai")];
});
afterAll(async () => {
  stopServers();
  await pool.end();
});

describe("every action", () => {
  const guarded = actions.filter(({ name }) => name !== "logInAction" && name !== "logOutAction");
  // Enough to save something if an action forgot to check.
  const fields = { kind: "documents", file: csv(documents), ticket: "" };

  test("is known, so a new one gets a decision about who may use it", () => {
    expect(actions.map(({ name }) => name).toSorted()).toEqual(["logInAction", "logOutAction", "previewImportAction", "saveImportAction"]);
  });

  // S1
  test.each(guarded)("$name sends somebody without a login away", async (action) => {
    for (const cookie of ["", `session=${"a".repeat(43)}`]) {
      const response = await call(action, fields, cookie);
      expect(response.headers.get("x-action-redirect")).toBe("/login;push");
    }
    expect(await countSaved()).toBe(0);
  });

  // S2
  test.each(guarded)("$name refuses a viewer", async (action) => {
    const { ticket } = await preview("documents", documents);
    expect((await call(action, { ...fields, ticket: ticket! }, viewer)).status).toBe(500);
    expect(await countSaved()).toBe(0);
  });

  test("refuses an editor who became a viewer after logging in", async () => {
    const { ticket } = await preview("documents", documents);
    await changeUser(db, "malee", { role: "viewer" });
    const action = actions.find(({ name }) => name === "saveImportAction")!;
    expect((await call(action, { ...fields, ticket: ticket! }, editor)).status).toBe(500);
    expect(await countSaved()).toBe(0);
  });
});

describe("importing a file", () => {
  test("shows what would be saved, saves it, and records who did it", async () => {
    const before = await preview("documents", documents);
    expect(before).toMatchObject({ committed: false, saved: 6, skipped: 0, newPartners: ["C001", "V001", "C002"], errors: [] });
    expect(await countSaved()).toBe(0);

    expect(await save("documents", documents, before.ticket!)).toMatchObject({ committed: true, saved: 6, errors: [] });
    expect(await countSaved()).toBe(6);
    const { rows } = await pool.query(`
      SELECT u.username, count(*)::int FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE action = 'post entry' GROUP BY 1`);
    expect(rows).toEqual([{ username: "malee", count: 6 }]);

    expect(await preview("documents", documents)).toMatchObject({ saved: 0, skipped: 6 });
  });

  test("works for the general journal", async () => {
    const { ticket } = await preview("journal", journal);
    expect(await save("journal", journal, ticket!)).toMatchObject({ committed: true, saved: 2 });
    expect(await countSaved()).toBe(2);
  });

  test("lists the errors with their lines, and gives no way to save", async () => {
    const answer = await preview("documents", documents.replace("4000,500.00", "4999,500.00"));
    expect(answer.errors).toContainEqual({ line: 5, message: "There is no account 4999" });
    expect(answer.ticket).toBeUndefined();
  });

  test("saves nothing when the file became wrong after the preview", async () => {
    const { ticket } = await preview("documents", documents);
    await pool.query("INSERT INTO partners (code, name) VALUES ('C001', 'another name')");
    const answer = await save("documents", documents, ticket!);
    expect(answer.committed).toBe(false);
    expect(answer.errors!.length).toBeGreaterThan(0);
    expect(await countSaved()).toBe(0);
  });

  test("saves only the file that this user previewed", async () => {
    await addUser(db, { username: "another", role: "editor", password: PASSWORD });
    const { cookie: another } = await login("another");
    const { ticket } = await preview("documents", documents);
    const refused = { problem: "preview" };
    expect(await save("documents", documents, "")).toEqual(refused);
    expect(await save("documents", documents, "ab")).toEqual(refused);
    expect(await save("documents", documents.replace("10,700.00", "10,700.01"), ticket!)).toEqual(refused);
    expect(await save("journal", documents, ticket!)).toEqual(refused);
    expect(await save("documents", documents, ticket!, another)).toEqual(refused);
    expect(await countSaved()).toBe(0);
  });

  test("explains a request without a usable file", async () => {
    expect(await act("previewImportAction", { kind: "documents" })).toEqual({ problem: "file" });
    expect(await preview("documents", "")).toEqual({ problem: "file" });
    expect(await act("previewImportAction", { kind: "documents", file: "text" })).toEqual({ problem: "file" });
    expect(await preview("constructor", documents)).toEqual({ problem: "file" });
  });

  test("refuses a file that is too big", async () => {
    const response = await call(actions.find(({ name }) => name === "previewImportAction")!, { kind: "documents", file: csv("x".repeat(1_100_000)) }, editor);
    expect(response.status).toBe(500);
  });
});

describe("the import page", () => {
  test("offers the form to an editor", async () => {
    expect(await read("/import", editor)).toMatch(/นำเข้าไฟล์.*ตรวจไฟล์/);
    expect(await read("/vat", editor)).toContain("นำเข้าไฟล์");
  });

  test("tells a viewer why there is none", async () => {
    const page = await read("/import", viewer);
    expect(page).toContain("ดูได้อย่างเดียว");
    expect(page).not.toContain("ตรวจไฟล์");
    expect(await read("/vat", viewer)).not.toContain("นำเข้าไฟล์");
  });
});
