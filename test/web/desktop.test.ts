import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { overSocket, withCookies } from "../../src/desktop/forward";
import { DEMO_PASSWORD } from "../../src/demo/users";

const SITE = "app://accounting";
/** Set to an "Accounting Demo.app" to test that one instead of the source code. */
const APP = process.env.DESKTOP_APP && resolve(process.env.DESKTOP_APP);
const resources = join(APP ?? "", "Contents/Resources");
const NODE = APP ? join(resources, "node") : process.execPath;
const PROJECT = APP ? join(resources, "app") : ".";
const POSTGRES = APP ? join(resources, "postgres") : `node_modules/@embedded-postgres/${process.platform}-${process.arch}/native`;
let folder: string;
let data: string;
let server: { child: ChildProcess; socket: string; output: () => string };

/** Starts the site and its own database the way the window does, but without a window. */
async function start(): Promise<typeof server> {
  const child = spawn(NODE, ["src/desktop/serve.ts", data, POSTGRES], { cwd: PROJECT, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let output = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (text) => { output += String(text); });
  const socket = await Promise.race([
    once(child, "message").then(([message]) => String(message)),
    once(child, "exit").then(() => { throw new Error(output); }),
  ]);
  return { child, socket, output: () => output };
}
async function stop(signal?: NodeJS.Signals) {
  const ended = once(server.child, "exit");
  if (signal) server.child.kill(signal);
  else server.child.disconnect();
  await ended;
}
const open = () => withCookies((request) => overSocket(server.socket, request));
type Send = ReturnType<typeof open>;

async function logIn(send: Send, username = "malee") {
  const page = await (await send(new Request(`${SITE}/login`))).text();
  const body = new FormData();
  body.set(/name="(\$ACTION_ID_[0-9a-f]+)"/.exec(page)![1]!, "");
  body.set("username", username);
  body.set("password", DEMO_PASSWORD);
  return send(new Request(`${SITE}/login`, { method: "POST", body, headers: { origin: SITE } }));
}
async function query(sql: string) {
  const client = new pg.Client({ host: dirname(server.socket), user: "demo", password: "demo", database: "accounting_demo" });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "accounting-desktop-"));
  data = join(folder, "demo");
  // Left behind by a first start that was interrupted.
  mkdirSync(`${data}.new`);
  writeFileSync(join(`${data}.new`, "PG_VERSION"), "17");
  server = await start();
}, 60_000);
afterAll(async () => {
  if (server.child.exitCode === null) await stop();
  rmSync(folder, { recursive: true });
});

test("shows the books after a login, and keeps the cookie away from the page", async () => {
  const send = open();
  expect((await send(new Request(`${SITE}/trial-balance`))).headers.get("location")).toBe("/login");
  const answer = await logIn(send);
  expect(answer.status).toBe(303);
  expect(answer.headers.get("set-cookie")).toBeNull();
  const page = await send(new Request(`${SITE}/trial-balance`));
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("174,674.50");
  // Another window has not logged in.
  expect((await open()(new Request(`${SITE}/trial-balance`))).status).toBe(307);
});

test("tells a visitor how to log in", async () => {
  const page = await (await open()(new Request(`${SITE}/login`))).text();
  for (const text of ["malee", "somchai", DEMO_PASSWORD]) expect(page).toContain(text);
});

test("asks itself over the socket when an action redirects, not whatever listens on a port", async () => {
  const send = open();
  await logIn(send);
  const { node } = JSON.parse(readFileSync(join(PROJECT, ".next/server/server-reference-manifest.json"), "utf8")) as { node: Record<string, { exportedName: string }> };
  const [id] = Object.entries(node).find(([, { exportedName }]) => exportedName === "logOutAction")!;
  const answer = await send(new Request(`${SITE}/trial-balance`, { method: "POST", body: "[]", headers: { origin: SITE, "next-action": id, "content-type": "text/plain" } }));
  expect(answer.headers.get("x-action-redirect")).toContain("/login");
  expect(await answer.text()).toContain("เข้าสู่ระบบ");
  expect((await send(new Request(`${SITE}/trial-balance`))).status).toBe(307);
  expect(server.output()).not.toContain("failed to get redirect response");
});

// S7
test("opens no port, and the site has only the role of the app", async () => {
  expect(await query("SHOW listen_addresses")).toEqual([{ listen_addresses: "" }]);
  await (await logIn(open())).text();
  expect(await query("SELECT DISTINCT usename FROM pg_stat_activity WHERE client_port = -1 AND pid <> pg_backend_pid()")).toEqual([{ usename: "accounting_app" }]);
});

test("keeps what was saved when it is closed, and when it is killed", async () => {
  const count = "SELECT count(*)::int AS logins FROM audit_log";
  const before = await query(count);
  expect(before[0].logins).toBeGreaterThan(0);
  await stop();
  server = await start();
  expect(await query(count)).toEqual(before);

  const [{ pid }] = await query("SELECT pg_backend_pid() AS pid");
  expect(pid).toBeGreaterThan(0);
  await stop("SIGKILL");
  server = await start();
  expect(await query(count)).toEqual(before);
}, 60_000);

test("stops its database and leaves nothing behind when the window is gone", async () => {
  const pid = Number(readFileSync(join(data, "postmaster.pid"), "utf8").split("\n")[0]);
  process.kill(pid, 0);
  await stop();
  expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  expect(existsSync(dirname(server.socket))).toBe(false);
});

test.runIf(APP)("the packed app opens its window at the login page, and closes", async () => {
  const child = spawn(join(APP!, "Contents/MacOS/Accounting Demo"), [`--user-data-dir=${join(folder, "window")}`, "--remote-debugging-port=0"], { stdio: ["ignore", "ignore", "pipe"] });
  const ended = once(child, "exit");
  let output = "";
  child.stderr.on("data", (text) => { output += String(text); });
  let pages: { url: string }[] = [];
  for (const end = Date.now() + 60_000; !pages.some(({ url }) => url === `${SITE}/login`); await sleep(200)) {
    if (Date.now() > end || child.exitCode !== null) {
      child.kill();
      throw new Error(`No login page: ${JSON.stringify(pages)}\n${output}`);
    }
    const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(output)?.[1];
    if (port) pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as typeof pages;
  }
  const pid = Number(readFileSync(join(folder, "window/demo/postmaster.pid"), "utf8").split("\n")[0]);
  process.kill(pid, 0);
  child.kill();
  await ended;
  expect(() => process.kill(pid, 0)).toThrow("ESRCH");
}, 90_000);

test.runIf(APP)("the packed app has the licenses of what it contains", () => {
  const names = readdirSync(join(resources, "licenses"));
  for (const name of ["Node.js.txt", "PostgreSQL.txt", "Electron.txt", "Chromium.html", "libiconv.tar.gz"]) expect(names).toContain(name);
});
