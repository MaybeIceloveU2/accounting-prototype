import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fail, withOwnerDatabase } from "../command.ts";
import { userRole } from "../db/schema.ts";
import { oneOf } from "../import/parse.ts";
import type { Db } from "../ledger.ts";
import { addUser, changePassword, changeUser, listUsers } from "./users.ts";

const USAGE = `Usage: npm run user -- <command>
  list                          users, their roles and whether they can log in
  add <name> <viewer|editor>    add a user, and ask for the password
  password <name>               change a password, and end the sessions of the user
  role <name> <viewer|editor>   change what a user may do
  disable <name>                keep a user out, and end the sessions of the user
  enable <name>                 let a user in again, also after too many wrong passwords
A viewer reads reports. An editor can also save.`;

/** Asks without showing what is typed. A password is never an argument, because the shell remembers those. */
async function askPassword(): Promise<string> {
  const { stdin, stderr } = process;
  const lines = createInterface({ input: stdin, output: new Writable({ write: (_, __, done) => done() }), terminal: stdin.isTTY });
  try {
    if (!stdin.isTTY) return (await lines[Symbol.asyncIterator]().next()).value ?? "";
    // Without this, Ctrl+C would leave the question open for ever.
    lines.on("SIGINT", () => process.exit(130));
    const ask = async (question: string) => {
      stderr.write(question);
      const answer = await lines.question("");
      stderr.write("\n");
      return answer;
    };
    const password = await ask("Password: ");
    if ((await ask("Again: ")) !== password) throw new Error("The passwords are not the same");
    return password;
  } finally {
    lines.close();
  }
}

const roleOf = (value: string) => oneOf(userRole.enumValues, "role", value);

const COMMANDS: Record<string, { args: number; run: (db: Db, name: string, role: string) => Promise<void> }> = {
  list: {
    args: 0,
    run: async (db) => {
      for (const { username, role, state } of await listUsers(db)) console.log(`${username.padEnd(34)}${role.padEnd(10)}${state}`);
    },
  },
  add: {
    args: 2,
    run: async (db, username, given) => {
      const role = roleOf(given);
      await addUser(db, { username, role, password: await askPassword() });
    },
  },
  password: { args: 1, run: async (db, name) => changePassword(db, name, await askPassword()) },
  role: { args: 2, run: (db, name, role) => changeUser(db, name, { role: roleOf(role) }) },
  disable: { args: 1, run: (db, name) => changeUser(db, name, { disabled: true }) },
  enable: { args: 1, run: (db, name) => changeUser(db, name, { disabled: false }) },
};

const [name = "", ...args] = process.argv.slice(2);
const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
if (command?.args !== args.length) fail(USAGE);
else {
  await withOwnerDatabase(async (db) => {
    await command.run(db, args[0] ?? "", args[1] ?? "");
    if (name !== "list") console.log("Done.");
  });
}
