import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { expect, vi } from "vitest";

export const PASSWORD = "synthetic password";
const servers: ChildProcess[] = [];
let site: string;

/** Starts the built site on a free port. The other functions use the one that was started last. */
export async function startServer(databaseUrl: string): Promise<void> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, NODE_ENV: "production", DATABASE_URL: databaseUrl, NEXT_TELEMETRY_DISABLED: "1" }, stdio: "ignore",
  });
  servers.push(server);
  site = `http://127.0.0.1:${port}`;
  await vi.waitFor(async () => expect((await get("/login")).status).toBe(200), { timeout: 15_000, interval: 100 });
}

export const stopServers = () => { for (const server of servers) server.kill(); };

export const get = (path: string, { cookie = "", headers = {} }: { cookie?: string; headers?: Record<string, string> } = {}) =>
  fetch(`${site}${path}`, { redirect: "manual", headers: { cookie, ...headers } });

/** Sends the form of a page the way a browser without JavaScript does. */
export async function submit(path: string, fields: Record<string, string>, { cookie = "", origin = site } = {}) {
  const page = await (await get(path, { cookie })).text();
  const action = /name="(\$ACTION_ID_[0-9a-f]+)"/.exec(page)?.[1];
  if (!action) throw new Error(`${path} has no form`);
  const body = new FormData();
  body.set(action, "");
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  return fetch(`${site}${path}`, { method: "POST", body, redirect: "manual", headers: { cookie, origin } });
}

export async function login(username = "somchai", password = PASSWORD) {
  const response = await submit("/login", { username, password });
  return { response, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "" };
}

/** Text as somebody reads it, without tags and scripts. */
export async function read(path: string, cookie: string) {
  const response = await get(path, { cookie });
  expect(response.status).toBe(200);
  return (await response.text()).replaceAll(/<script.*?<\/script>/gs, "").replaceAll(/<!--.*?-->/g, "").replaceAll(/<[^>]+>/g, " ").replaceAll(/\s+/g, " ");
}

type Action = { id: string; name: string; path: string };

/** Every action of the build and a page that has it, so a new one is found without changing the tests. */
export function findActions(): Action[] {
  const { node } = JSON.parse(readFileSync(".next/server/server-reference-manifest.json", "utf8")) as {
    node: Record<string, { exportedName: string; workers: Record<string, unknown> }>;
  };
  return Object.entries(node).map(([id, { exportedName: name, workers }]) => ({
    id, name, path: `/${Object.keys(workers)[0]!.split("/").slice(1, -1).filter((part) => !part.startsWith("(")).join("/")}`,
  }));
}

/** Calls an action with a form, the way a script does that never opened the page. */
export function call({ id, path }: Action, fields: Record<string, string | File>, cookie = "") {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(`_1_${name}`, value);
  body.set("0", '["$K1"]');
  return fetch(`${site}${path}`, { method: "POST", body, redirect: "manual", headers: { cookie, origin: site, "Next-Action": id } });
}
