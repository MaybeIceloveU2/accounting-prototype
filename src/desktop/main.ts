import { app, BrowserWindow, dialog, Menu, protocol, session, shell } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { overSocket, withCookies } from "./forward.ts";
import { isWindows, postgresFolder } from "./platform.ts";

const SITE = "app://accounting";
const project = app.getAppPath();
const inResources = (name: string) => join(process.resourcesPath, name);
const node = app.isPackaged ? inResources(isWindows ? "node.exe" : "node") : process.env.npm_node_execpath ?? "node";
const postgres = app.isPackaged ? inResources("postgres") : join(project, postgresFolder);

let server: ChildProcess | undefined;
let window: BrowserWindow | undefined;
let isQuitting = false;

function fail(log: string): void {
  isQuitting = true;
  dialog.showErrorBox("เปิดโปรแกรมไม่ได้", `ฐานข้อมูลหรือระบบหยุดทำงาน ลองเปิดใหม่อีกครั้ง\n\nรายละเอียดอยู่ใน ${log}`);
  app.exit(1);
}

/** Starts the site with its database, and gives the socket to reach it. */
function startServer(): Promise<string> {
  const log = join(app.getPath("userData"), "app.log");
  const output = openSync(log, "w");
  server = spawn(node, ["src/desktop/serve.ts", join(app.getPath("userData"), "demo"), postgres], { cwd: project, stdio: ["ignore", output, output, "ipc"], windowsHide: true });
  closeSync(output);
  server.on("error", () => fail(log));
  server.on("exit", () => { if (!isQuitting) fail(log); });
  // The first start makes the database, which is slow on an old computer.
  const tooLong = setTimeout(() => { server?.disconnect(); fail(log); }, 120_000);
  return new Promise((resolve) => server!.once("message", (socket) => { clearTimeout(tooLong); resolve(String(socket)); }));
}

function openWindow(): void {
  window = new BrowserWindow({ width: 1200, height: 820, minWidth: 420, minHeight: 480, title: app.name, icon: join(project, "src/desktop/icon.png"), backgroundColor: "#fdfefd" });
  // The window only ever shows the site.
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => { if (new URL(event.url).host !== new URL(SITE).host) event.preventDefault(); });
  void window.loadURL(SITE);
}

function setMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: isWindows ? "fileMenu" : "appMenu" },
    { role: "editMenu" },
    { label: "มุมมอง", submenu: [{ role: "resetZoom", label: "ขนาดจริง" }, { role: "zoomIn", label: "ขยาย" }, { role: "zoomOut", label: "ย่อ" }] },
    { role: "windowMenu" },
    { label: "ไฟล์ตัวอย่าง", submenu: [{ label: "เปิดโฟลเดอร์ไฟล์สำหรับลองนำเข้า", click: () => void shell.openPath(join(project, "demo/try")) }] },
  ]));
}

protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

// Two of them would use the same database folder.
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { window?.restore(); window?.focus(); });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (isQuitting || !server) return;
    // Quits when the database has closed its files.
    event.preventDefault();
    isQuitting = true;
    server.on("exit", () => app.exit());
    if (server.connected) server.disconnect();
  });
  // Not `await`, because Electron is only ready when this file has ended.
  void app.whenReady().then(async () => {
    setMenu();
    session.defaultSession.setPermissionRequestHandler((_page, _permission, answer) => answer(false));
    const socket = await startServer();
    protocol.handle("app", withCookies((request) => overSocket(socket, request)));
    openWindow();
  });
}
