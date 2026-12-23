import { globSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addUser, changeUser } from "../../src/auth/users";
import { importDocuments } from "../../src/import/documents";
import { importAccounts, openYear } from "../../src/import/setup";
import { pool, resetDatabase } from "../db";
import { appDatabaseUrl, testDatabaseUrl } from "../test-database-url";
import { get, login, PASSWORD, read, startServer, stopServers, submit } from "./site";

const db = drizzle(pool);
const fixture = (name: string) => readFileSync(`test/fixtures/${name}.csv`);
/** Every page and route handler in src/app, so a new one is tested without changing this file. */
const paths = globSync("src/app/**/{page,route}.{ts,tsx}")
  .map((file) => `/${file.split("/").slice(2, -1).filter((part) => !part.startsWith("(")).join("/")}`);

beforeAll(async () => {
  await resetDatabase();
  await importAccounts(db, fixture("accounts"), { commit: true });
  await openYear(db, "2025");
  expect((await importDocuments(db, fixture("statement-documents"), { commit: true })).errors).toEqual([]);
  await addUser(db, { username: "somchai", role: "viewer", password: PASSWORD });
  await startServer(appDatabaseUrl());
}, 30_000);
afterAll(async () => {
  stopServers();
  await pool.end();
});

// S1
describe("without a login", () => {
  test("the list of pages is not empty", () => {
    expect(paths).toContain("/login");
    expect(paths.length).toBeGreaterThan(6);
  });

  describe.each(paths.filter((path) => path !== "/login"))("%s", (path) => {
    test.each([
      ["no cookie", {}],
      ["a made-up cookie", { cookie: `session=${"a".repeat(43)}` }],
    ])("sends to the login page: %s", async (_, options) => {
      const response = await get(path, options);
      expect([response.status, response.headers.get("location")]).toEqual([307, "/login"]);
    });

    // A link in the app asks for data instead of a page. Its answer has the status 200 and says where to go.
    test("sends a link in the app to the login page", async () => {
      const answer = await (await get(`${path}?_rsc`, { headers: { RSC: "1" } })).text();
      expect(answer).toContain("NEXT_REDIRECT;replace;/login;307;");
      expect(answer).not.toMatch(/<table|"table"|INV-|\d\.\d\d"/);
    });
  });
});

describe("logging in and out", () => {
  test("gives a cookie that scripts and other sites cannot use", async () => {
    const { response } = await login();
    expect([response.status, response.headers.get("location")]).toEqual([303, "/"]);
    expect(response.headers.get("set-cookie")).toMatch(/^session=[\w-]{43}; Path=\/; HttpOnly; SameSite=strict$/i);
  });

  // S4
  test("does not tell a wrong password from an unknown name", async () => {
    for (const [username, password] of [["somchai", "wrong password"], ["nobody", PASSWORD], ["", ""]]) {
      const { response, cookie } = await login(username, password);
      expect([response.status, response.headers.get("location"), cookie]).toEqual([303, "/login?failed=1", ""]);
    }
    expect(await read("/login?failed=1", "")).toContain("ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง");
  });

  // S3
  test("ends the session on the server", async () => {
    const { cookie } = await login();
    expect((await get("/vat", { cookie })).status).toBe(200);
    const response = await submit("/vat", {}, { cookie });
    expect([response.status, response.headers.get("location")]).toEqual([303, "/login"]);
    expect((await get("/vat", { cookie })).status).toBe(307);
  });

  test("a user who is disabled is out at the next page", async () => {
    await addUser(db, { username: "malee", role: "editor", password: PASSWORD });
    const { cookie } = await login("malee");
    expect((await get("/vat", { cookie })).status).toBe(200);
    await changeUser(db, "malee", { disabled: true });
    expect((await get("/vat", { cookie })).status).toBe(307);
  });

  test("refuses a form that another site sends", async () => {
    const { cookie } = await login();
    const response = await submit("/vat", {}, { cookie, origin: "http://evil.example" });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect((await get("/vat", { cookie })).status).toBe(200);
  });
});

describe("the reports", () => {
  let cookie: string;
  beforeAll(async () => { ({ cookie } = await login()); });

  test("the first page is the trial balance of the last month with entries", async () => {
    const response = await get("/", { cookie });
    expect(response.headers.get("location")).toBe("/trial-balance");
    const page = await read("/trial-balance", cookie);
    expect(page).toContain("somchai");
    const [, debit, credit] = /รวม ([\d,.]+) ([\d,.]+)/.exec(page)!;
    expect(debit).toMatch(/^\d{1,3}(,\d{3})*\.\d\d$/);
    expect(debit).toBe(credit);
  });

  // The same numbers as the tests of the commands.
  test.each([
    ["/profit?from=2025-01&to=2025-02", ["มกราคม 2568", "-1,000.00", "กำไรสุทธิ 7,000.00"]],
    ["/balance?month=2025-01", ["รวมสินทรัพย์ 8,630.00", "กำไรที่ยังไม่ปิดเข้ากำไรสะสม 7,000.00", "รวมหนี้สินและส่วนของเจ้าของ 8,630.00", "ผลต่าง 0.00"]],
    ["/vat?month=2025-01", ["CN-G4", "19,000.00 1,330.00", "ภาษีขายหักภาษีซื้อ 490.00", "no vat rate is known for 2025-01-05"]],
    ["/withholding?month=2025-01", ["R-G6", "10,000.00 300.00"]],
    ["/outstanding?month=2025-01", ["INV-G1", "รวมลูกหนี้ 4,630.00", "ไม่มีรายการ", "รวมเจ้าหนี้ 0.00"]],
  ])("%s", async (path, texts) => {
    const page = await read(path, cookie);
    for (const text of texts) expect(page).toContain(text);
  });

  // Shows that the check for leaked data without a login would find some.
  test("a link in the app gets the numbers after logging in", async () => {
    expect(await (await get("/vat?_rsc", { cookie, headers: { RSC: "1" } })).text()).toMatch(/"table"[^]*INV-/);
  });

  test("explains a period that ends before it starts", async () => {
    expect(await read("/profit?from=2025-02&to=2025-01", cookie)).toContain("เดือนสุดท้ายอยู่ก่อนเดือนแรก");
  });

  test.each(["/vat?month=2030-01", "/vat?month=x", "/vat?month=2025-01&month=2025-02", "/profit?from='&to=2025-01"])(
    "%s is not found", async (path) => expect((await get(path, { cookie })).status).toBe(404));

  test("are not kept by the browser or shown inside another site", async () => {
    const { headers } = await get("/vat", { cookie });
    expect(headers.get("cache-control")).toContain("no-store");
    expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(headers.get("x-powered-by")).toBeNull();
  });
});

test("the site refuses the owner of the database", async () => {
  await startServer(testDatabaseUrl());
  expect((await get("/vat", { cookie: "session=x" })).status).toBe(500);
}, 20_000);
