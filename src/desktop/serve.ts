// The app runs this with a real Node.js, because the one in Electron has no Argon2 for the passwords.
// It starts a database of its own and the site, tells the window which socket to use, and ends with the window.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { prepareDemo } from "../demo/prepare.ts";
import { overSocket } from "./forward.ts";

const [data, programs] = process.argv.slice(2).map((path) => resolve(path));
if (!data || !programs || !process.send) throw new Error("The app starts this: serve.ts <data folder> <PostgreSQL folder>");

const NAME = "accounting_demo";
// Only this user can open the folder, so the passwords of the demo do not have to be secret.
const sockets = mkdtempSync(join(tmpdir(), "accounting-"));
const urlOf = (user: string, name = NAME) => `postgresql://${user}:demo@localhost/${name}?host=${encodeURIComponent(sockets)}`;
const program = (name: string) => join(programs, "bin", name);
// Without this, PostgreSQL does not start on a Mac when the app is opened from Finder.
const env = { ...process.env, LC_ALL: "C" };

async function answers(): Promise<boolean> {
  const client = new pg.Client({ connectionString: urlOf("demo", "postgres") });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

async function startDatabase(folder: string): Promise<ChildProcess> {
  // Still running when an earlier start was killed.
  if (existsSync(join(folder, "postmaster.pid"))) {
    try {
      execFileSync(program("pg_ctl"), ["stop", "-D", folder, "-m", "fast", "-w"], { env, stdio: "ignore" });
    } catch {
      // Only the file was left. PostgreSQL finds that out by itself.
    }
  }
  const settings = { listen_addresses: "", unix_socket_directories: sockets, timezone: "UTC" };
  const database = spawn(program("postgres"), ["-D", folder, ...Object.entries(settings).flatMap(([name, value]) => ["-c", `${name}=${value}`])], { env, stdio: "inherit" });
  for (const end = Date.now() + 60_000; !(await answers()); await sleep(50)) {
    if (database.exitCode !== null || Date.now() > end) throw new Error("PostgreSQL did not start");
  }
  return database;
}

async function stopDatabase(database: ChildProcess): Promise<void> {
  if (database.exitCode !== null || database.signalCode !== null) return;
  const ended = once(database, "exit");
  // SIGINT ends open connections. SIGTERM would wait for them.
  database.kill("SIGINT");
  await ended;
}

/** Makes the demo in another folder first, so a start that is interrupted leaves nothing half done. */
async function createData(): Promise<void> {
  const fresh = `${data}.new`;
  rmSync(fresh, { recursive: true, force: true });
  const password = join(sockets, "password");
  writeFileSync(password, "demo");
  execFileSync(program("initdb"), ["-D", fresh, "--username=demo", `--pwfile=${password}`, "--auth=scram-sha-256", "--encoding=UTF8", "--locale=C", "--locale-provider=builtin", "--builtin-locale=C.UTF-8"], { env, stdio: ["ignore", "ignore", "inherit"] });
  rmSync(password);
  const database = await startDatabase(fresh);
  const client = new pg.Client({ connectionString: urlOf("demo", "postgres") });
  await client.connect();
  await client.query(`CREATE DATABASE ${NAME}`);
  await client.end();
  await prepareDemo(urlOf("demo"), urlOf("accounting_app"));
  await stopDatabase(database);
  renameSync(fresh, data!);
}

let database: ChildProcess | undefined;
async function stop(code: number): Promise<void> {
  database?.removeAllListeners("exit");
  if (database) await stopDatabase(database);
  rmSync(sockets, { recursive: true, force: true });
  process.exit(code);
}
// The window is gone, also when it crashed.
process.on("disconnect", () => stop(0));

try {
  if (!existsSync(data)) await createData();
  database = await startDatabase(data);
  database.on("exit", () => { console.error("PostgreSQL stopped"); process.exit(1); });
  await prepareDemo(urlOf("demo"), urlOf("accounting_app"));

  const socket = join(sockets, "site");
  Object.assign(process.env, { NODE_ENV: "production", DATABASE_URL: urlOf("accounting_app"), OWNER_DATABASE_URL: "", BACKUP_KEY: "", DEMO: "1", NEXT_TELEMETRY_DISABLED: "1" });
  // Next.js asks itself for the page after a redirect. Without this, it would send the cookie to a port that may belong to another program.
  globalThis.fetch = (input, init) => overSocket(socket, new Request(input, init));
  const { default: next } = await import("next");
  const site = next({ dev: false, dir: process.cwd() });
  await site.prepare();
  const handle = site.getRequestHandler();
  createServer((request, response) => { void handle(request, response); }).listen(socket, () => process.send!(socket));
} catch (error) {
  console.error(error);
  await stop(1);
}
