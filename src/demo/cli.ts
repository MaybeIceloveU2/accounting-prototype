import { spawn } from "node:child_process";
import { prepareDemo } from "./prepare.ts";
import { DEMO_PASSWORD, DEMO_USERS } from "./users.ts";

// Written here and in demo/compose.yaml instead of read from .env, so the demo cannot reach another database.
const OWNER_URL = "postgresql://demo:demo@127.0.0.1:5434/accounting_demo";
const APP_URL = "postgresql://accounting_app:demo@127.0.0.1:5434/accounting_demo";
const PORT = "3100";

await prepareDemo(OWNER_URL, APP_URL);

// Another name than the 127.0.0.1 of the real site, because a browser shares cookies between ports.
console.log(`\nDemo: http://localhost:${PORT}  (stop with Ctrl+C)`);
for (const { username, role } of DEMO_USERS) console.log(`  ${role}: ${username} / ${DEMO_PASSWORD}`);

const site = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", PORT], {
  stdio: "inherit",
  // The site would read .env for anything that is not set here.
  env: { ...process.env, DATABASE_URL: APP_URL, OWNER_DATABASE_URL: "", BACKUP_KEY: "", DEMO: "1", NEXT_TELEMETRY_DISABLED: "1" },
});
site.on("exit", (code) => { process.exitCode = code ?? 0; });
// Ctrl+C reaches both. Wait for the site to stop, so the terminal is free when this ends.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => site.kill());
