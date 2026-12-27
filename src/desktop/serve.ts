// The app runs this with a real Node.js, because the one in Electron has no Argon2 for the passwords.
// It starts a database of its own and the site, tells the window which socket to use, and ends with the window.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir, uptime } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import pg from "pg";
import { prepareDemo } from "../demo/prepare.ts";
import { overSocket } from "./forward.ts";
import { isWindows } from "./platform.ts";

const [dataPath, programsPath] = process.argv.slice(2).map((path) => resolve(path));
if (!dataPath || !programsPath || !process.send) throw new Error("The app starts this: serve.ts <data folder> <PostgreSQL folder>");
// The data folder does not exist before the first start, but the one around it does.
const data = join(forPostgres(dirname(dataPath)), basename(dataPath));
const programs = forPostgres(programsPath);

const NAME = "accounting_demo";
/** Only there until the first start has finished, so a start that is interrupted leaves nothing half done. */
const unfinished = `${data}.unfinished`;
const passwordFile = join(data, "app-password");
// Only this user can open the folder.
const sockets = mkdtempSync(join(forPostgres(tmpdir()), "accounting-"));
// Node.js cannot use a socket file on Windows, so PostgreSQL needs a port there. It only listens to this computer.
const port = isWindows ? await freePort() : 5432;

/**
 * On Windows, PostgreSQL cannot read a path with letters that the language of the system does not have, such as a Thai name
 * on an English Windows. Windows also has a short name for most folders, without such letters.
 */
function forPostgres(folder: string): string {
  if (!isWindows || /^[ -~]*$/.test(folder)) return folder;
  const command = "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:LONG_PATH).ShortPath";
  const short = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { env: { ...process.env, LONG_PATH: folder }, encoding: "utf8", windowsHide: true }).trim();
  return /^[ -~]+$/.test(short) ? short : folder;
}

/** shortcut: another program can take the port before PostgreSQL does. Opening the app again finds another one. */
async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

function urlOf(user: string, name = NAME): string {
  // Version 0.1.0 used this password, behind the socket file of a Mac.
  const password = existsSync(passwordFile) ? readFileSync(passwordFile, "utf8") : "demo";
  return isWindows ? `postgresql://${user}:${password}@127.0.0.1:${port}/${name}` : `postgresql://${user}:${password}@localhost/${name}?host=${encodeURIComponent(sockets)}`;
}

function run(program: "initdb" | "pg_ctl", ...args: string[]): void {
  // Without LC_ALL, PostgreSQL does not start on a Mac when the app is opened from Finder.
  execFileSync(join(programs, "bin", program), args, { env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
}

/** "fast" ends open connections. Without it, PostgreSQL would wait for them. */
const stopDatabase = () => run("pg_ctl", "stop", "-D", data, "-m", "fast", "-w");

/** Ends a PostgreSQL that is still running because an earlier start was killed. */
function stopEarlierDatabase(): void {
  const file = join(data, "postmaster.pid");
  if (!existsSync(file)) return;
  const startedAt = Number(readFileSync(file, "utf8").split("\n")[2]);
  // From before the computer started. Its number may belong to another program by now, which must not be stopped.
  if (startedAt < Date.now() / 1000 - uptime()) return rmSync(file);
  try {
    stopDatabase();
  } catch {
    // Only the file was left. PostgreSQL finds that out by itself.
  }
}

function startDatabase(): void {
  const settings = { listen_addresses: isWindows ? "127.0.0.1" : "", port, unix_socket_directories: isWindows ? "" : sockets, timezone: "UTC" };
  writeFileSync(join(data, "postgresql.auto.conf"), Object.entries(settings).map(([name, value]) => `${name} = '${String(value).replaceAll("'", "''")}'\n`).join(""));
  // Waits until PostgreSQL answers. On Windows, it also gives up the rights of an administrator, with which PostgreSQL refuses to start.
  run("pg_ctl", "start", "-D", data, "-w");
}

function createDatabase(): void {
  rmSync(data, { recursive: true, force: true });
  const password = randomBytes(24).toString("hex");
  const file = join(sockets, "password");
  writeFileSync(file, password);
  run("initdb", "-D", data, "--username=demo", `--pwfile=${file}`, "--auth=scram-sha-256", "--encoding=UTF8", "--locale=C", "--locale-provider=builtin", "--builtin-locale=C.UTF-8");
  rmSync(file);
  writeFileSync(passwordFile, password, { mode: 0o600 });
}

let isStopping = false;
function stop(code: number): never {
  isStopping = true;
  try {
    if (existsSync(join(data, "postmaster.pid"))) stopDatabase();
  } finally {
    rmSync(sockets, { recursive: true, force: true });
    process.exit(code);
  }
}
// The window is gone, also when it crashed.
process.on("disconnect", () => stop(0));

try {
  if (existsSync(data)) stopEarlierDatabase();
  const isNew = !existsSync(data) || existsSync(unfinished);
  if (isNew) {
    writeFileSync(unfinished, "");
    createDatabase();
  }
  startDatabase();
  if (isNew) {
    const client = new pg.Client({ connectionString: urlOf("demo", "postgres") });
    await client.connect();
    await client.query(`CREATE DATABASE ${NAME}`);
    await client.end();
  }
  await prepareDemo(urlOf("demo"), urlOf("accounting_app"));
  rmSync(unfinished, { force: true });

  // PostgreSQL runs on its own, so this open connection tells when it has stopped.
  const watch = new pg.Client({ connectionString: urlOf("accounting_app") });
  const lost = () => {
    if (isStopping) return;
    console.error("PostgreSQL stopped");
    stop(1);
  };
  watch.on("error", lost).on("end", lost);
  await watch.connect();

  // The random name keeps other programs on Windows from guessing it.
  const socket = isWindows ? `\\\\.\\pipe\\accounting-${randomUUID()}` : join(sockets, "site");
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
  stop(1);
}
