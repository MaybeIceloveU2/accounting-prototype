import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fail } from "../command.ts";
import { checkBackup, createBackup, restoreBackup } from "./backup.ts";
import { schedulePlist } from "./schedule.ts";

const USAGE = `Usage: npm run backup -- [command]
  create           save the database in BACKUP_DIR (the default)
  check [file]     restore a backup into a temporary database and compare it, by default the last one
  restore <file>   restore a backup into the empty database of OWNER_DATABASE_URL
  schedule         print a launchd job that does create and check every day`;

function setting(name: "OWNER_DATABASE_URL" | "BACKUP_DIR" | "BACKUP_KEY"): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function lastBackup(): Promise<string> {
  const folder = setting("BACKUP_DIR");
  // The names contain the time, so the last name is the newest.
  const last = (await readdir(folder)).filter((name) => /^accounting-\w+\.dump$/.test(name)).toSorted().at(-1);
  if (!last) throw new Error(`There is no backup in ${folder}`);
  return join(folder, last);
}

const COMMANDS: Record<string, { args: [least: number, most: number]; run: (file?: string) => Promise<void> }> = {
  create: {
    args: [0, 0],
    run: async () => console.log(`Saved ${await createBackup(setting("OWNER_DATABASE_URL"), setting("BACKUP_DIR"), setting("BACKUP_KEY"))}`),
  },
  check: {
    args: [0, 1],
    run: async (given) => {
      const file = given ? resolve(given) : await lastBackup();
      const { entries, newer } = await checkBackup(file, setting("OWNER_DATABASE_URL"), setting("BACKUP_KEY"));
      console.log(`${file} restores and agrees with the ledger.\nEntries: ${entries}. Posted since: ${newer}.`);
    },
  },
  restore: {
    args: [1, 1],
    run: async (file) => {
      await restoreBackup(resolve(file!), setting("OWNER_DATABASE_URL"), setting("BACKUP_KEY"));
      console.log("Restored. Now run: npm run db:migrate");
    },
  },
  schedule: {
    args: [0, 0],
    run: async () => console.log(schedulePlist({ project: process.cwd(), node: process.execPath, path: process.env.PATH ?? "" })),
  },
};

const [name = "create", ...args] = process.argv.slice(2);
const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
if (!command || args.length < command.args[0] || args.length > command.args[1]) fail(USAGE);
else await command.run(args[0]).catch((error: Error) => fail(error.message));
