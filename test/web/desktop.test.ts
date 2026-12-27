import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { overSocket, withCookies } from "../../src/desktop/forward";
import { isWindows, postgresFolder } from "../../src/desktop/platform";
import { DEMO_PASSWORD } from "../../src/demo/users";

const SITE = "app://accounting";
/** Set to the folder of a packed app to test that one instead of the source code. On a Mac, that is "Accounting Demo.app". */
const APP = process.env.DESKTOP_APP && resolve(process.env.DESKTOP_APP);
const resources = join(APP ?? "", isWindows ? "resources" : "Contents/Resources");
const NODE = APP ? join(resources, isWindows ? "node.exe" : "node") : process.execPath;
const PROJECT = APP ? join(resources, "app") : ".";
const POSTGRES = APP ? join(resources, "postgres") : postgresFolder;
let folder: string;
let data: string;
let server: { child: ChildProcess; socket: string; output: () => string };

/** Starts the site and its own database the way the window does, but without a window. */
async function start(data: string): Promise<typeof server> {
  const child = spawn(NODE, ["src/desktop/serve.ts", data, POSTGRES], { cwd: PROJECT, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let output = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (text) => { output += String(text); });
  const socket = await Promise.race([
    once(child, "message").then(([message]) => String(message)),
    once(child, "exit").then(() => { throw new Error(output); }),
  ]);
  return { child, socket, output: () => output };
}
async function stop(signal?: NodeJS.Signals, { child } = server) {
  const ended = once(child, "exit");
  if (signal) child.kill(signal);
  else child.disconnect();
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
/** PostgreSQL writes down where it listens. */
function address(folder = data) {
  const [pid, , , port, sockets, host] = readFileSync(join(folder, "postmaster.pid"), "utf8").split("\n");
  return { pid: Number(pid), port: Number(port), sockets: sockets!, host: host! };
}
const passwordOf = (folder = data) => readFileSync(join(folder, "app-password"), "utf8");
async function query(sql: string, password = passwordOf()) {
  const { port, sockets, host } = address();
  const client = new pg.Client({ host: sockets || host, port, user: "demo", password, database: "accounting_demo" });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "accounting desktop-"));
  data = join(folder, "demo");
  // Left behind by a first start that was interrupted.
  writeFileSync(`${data}.unfinished`, "");
  mkdirSync(data);
  writeFileSync(join(data, "PG_VERSION"), "17");
  server = await start(data);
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
test.skipIf(isWindows)("opens no port", async () => {
  expect(await query("SHOW listen_addresses")).toEqual([{ listen_addresses: "" }]);
});

test.runIf(isWindows)("opens a port only to this computer, and asks for the password", async () => {
  expect(address().host).toBe("127.0.0.1");
  expect(await query("SHOW listen_addresses")).toEqual([{ listen_addresses: "127.0.0.1" }]);
  await expect(query("SELECT", "demo")).rejects.toThrow("password authentication failed");
});

test("makes a password of its own, and gives the site only the role of the app", async () => {
  expect(passwordOf()).toMatch(/^[0-9a-f]{48}$/);
  await (await logIn(open())).text();
  expect(await query("SELECT DISTINCT usename FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()")).toEqual([{ usename: "accounting_app" }]);
});

test("keeps what was saved when it is closed, and when it is killed", async () => {
  const count = "SELECT count(*)::int AS logins FROM audit_log";
  const before = await query(count);
  expect(before[0].logins).toBeGreaterThan(0);
  await stop();
  server = await start(data);
  expect(await query(count)).toEqual(before);

  const [{ pid }] = await query("SELECT pg_backend_pid() AS pid");
  expect(pid).toBeGreaterThan(0);
  await stop("SIGKILL");
  server = await start(data);
  expect(await query(count)).toEqual(before);
}, 60_000);

test("ignores what a power cut left, even when another program now has that number", async () => {
  await stop();
  // This test itself is the other program. PostgreSQL started an hour before the computer did.
  const startedAt = Math.floor(Date.now() / 1000 - uptime() - 3600);
  writeFileSync(join(data, "postmaster.pid"), [process.pid, data, startedAt, 5432, "", "", "", "ready"].join("\n"));
  server = await start(data);
  expect(address().pid).not.toBe(process.pid);
}, 60_000);

test("still opens a demo that was made before there was a password", async () => {
  await query("ALTER ROLE demo PASSWORD 'demo'; ALTER ROLE accounting_app PASSWORD 'demo'");
  await stop();
  rmSync(join(data, "app-password"));
  server = await start(data);
  expect((await logIn(open())).status).toBe(303);
}, 60_000);

// The name of the user is part of the path, also in Thai.
test("works in a folder with a Thai name", async () => {
  mkdirSync(join(folder, "สมชาย"));
  const other = await start(join(folder, "สมชาย/demo"));
  expect((await overSocket(other.socket, new Request(`${SITE}/login`))).status).toBe(200);
  await stop(undefined, other);
}, 60_000);

test("stops its database and leaves nothing behind when the window is gone", async () => {
  const { pid, sockets } = address();
  process.kill(pid, 0);
  await stop();
  expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  await expect(open()(new Request(`${SITE}/login`))).rejects.toThrow();
  if (sockets) expect(existsSync(sockets)).toBe(false);
});

test.runIf(APP)("the packed app opens its window at the login page, and stops its database when the window closes", async () => {
  const home = join(folder, "window");
  const child = spawn(join(APP!, isWindows ? "Accounting Demo.exe" : "Contents/MacOS/Accounting Demo"), [`--user-data-dir=${home}`, "--remote-debugging-port=0"], { stdio: "ignore" });
  const ended = once(child, "exit");
  let page: { id: string; url: string } | undefined;
  let port = "";
  for (const end = Date.now() + 90_000; !page; await sleep(200)) {
    if (Date.now() > end || child.exitCode !== null) {
      child.kill();
      throw new Error(existsSync(join(home, "app.log")) ? readFileSync(join(home, "app.log"), "utf8") : "The app wrote no log");
    }
    // Chromium writes the number of the port here.
    if (!existsSync(join(home, "DevToolsActivePort"))) continue;
    port = readFileSync(join(home, "DevToolsActivePort"), "utf8").split("\n")[0]!;
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { id: string; url: string }[];
    page = pages.find(({ url }) => url === `${SITE}/login`);
  }
  const { pid } = address(join(home, "demo"));
  process.kill(pid, 0);
  await fetch(`http://127.0.0.1:${port}/json/close/${page.id}`);
  await ended;
  expect(() => process.kill(pid, 0)).toThrow("ESRCH");
}, 120_000);

test.runIf(APP)("the packed app has the licenses of what it contains", () => {
  const names = readdirSync(join(resources, "licenses"));
  for (const name of ["Node.js.txt", "PostgreSQL.txt", "Electron.txt", "Chromium.html", "libiconv.tar.gz"]) expect(names).toContain(name);
});

// Most computers have these already, so the other tests would not notice.
test.runIf(APP && isWindows)("the packed app brings the libraries of Visual C++", () => {
  const names = readdirSync(join(resources, "postgres/bin")).map((name) => name.toLowerCase());
  for (const name of ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"]) expect(names).toContain(name);
});
