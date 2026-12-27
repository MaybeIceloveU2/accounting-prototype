// Makes the app for the kind of computer it runs on, and packs it. Run it with: npm run app:build
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, globSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { licensesOf, packagesWithoutLicense, saveLicenses } from "./licenses.ts";
import { isWindows, postgresFolder } from "./platform.ts";

if (!isWindows && process.platform !== "darwin") throw new Error("npm run app:build only works on macOS and Windows");

const { productName, version } = JSON.parse(readFileSync("package.json", "utf8")) as { productName: string; version: string };
const run = (command: string, ...args: string[]) => execFileSync(command, args, { encoding: "utf8", stdio: "pipe" });
/** Keeps links as they are. The frameworks of Electron do not work without them. */
const copy = (from: string, to: string) => cpSync(from, to, { recursive: true, verbatimSymlinks: true });
/** Every path in a folder, from that folder, with "/" also on Windows. */
const pathsIn = (folder: string) => readdirSync(folder, { recursive: true, encoding: "utf8" }).map((path) => path.replaceAll("\\", "/"));

// Not in the project, because macOS marks folders on the Desktop, and an app with such a mark cannot be signed.
const folder = mkdtempSync(join(tmpdir(), "accounting-build-"));
const app = join(folder, isWindows ? productName : `${productName}.app`);
const resources = join(app, isWindows ? "resources" : "Contents/Resources");
const postgres = join(resources, "postgres");

function copyProject(): void {
  const project = join(resources, "app");
  mkdirSync(project);
  for (const path of ["package.json", "package-lock.json", "src", "drizzle", "demo/data", "demo/try", "docs/tax-rates.csv"]) copy(path, join(project, path));
  // Next.js links to the packages it needs. On Windows, such a link holds the full path of this computer.
  cpSync(".next", join(project, ".next"), { recursive: true, dereference: true, filter: (path) => !/^\.next\/(cache|dev|types)(\/|$)/.test(path.replaceAll("\\", "/")) });
  // Next.js would download its compiler to read a configuration in TypeScript.
  writeFileSync(join(project, "next.config.mjs"), stripTypeScriptTypes(readFileSync("next.config.ts", "utf8")));
  // Leaves out the compiler of Next.js and its image tools, which are only optional. On Windows, only a shell could start "npm".
  execFileSync(process.execPath, [process.env.npm_execpath!, "ci", "--omit=dev", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: project, stdio: ["ignore", "ignore", "inherit"] });
  for (const path of pathsIn(join(project, "node_modules"))) if (path.endsWith(".map")) rmSync(join(project, "node_modules", path));
}

function copyPostgres(): void {
  copy(postgresFolder, postgres);
  // The app does not use these, and they are not part of PostgreSQL. They would only need more licenses.
  const unused = /\/(lib(edit|uuid)\.|(wx|icuio|icutu|libcurl|libecpg|libpgtypes|libxslt|testplug)[^/]*\.dll$|[^/]*(system_stats|plugin_debugger|pldbgapi))[^/]*$/;
  for (const path of pathsIn(postgres)) if (unused.test(path)) rmSync(join(postgres, path));
}

async function addLicenses(): Promise<void> {
  const target = join(resources, "licenses");
  const libraries = readdirSync(join(postgres, isWindows ? "bin" : "lib"), { withFileTypes: true }).filter((file) => file.isFile() && !file.name.endsWith(".exe")).map(({ name }) => name);
  await saveLicenses(licensesOf(libraries, packagesWithoutLicense(join(resources, "app/node_modules"))), target);
  copy("node_modules/electron/dist/LICENSE", join(target, "Electron.txt"));
  copy("node_modules/electron/dist/LICENSES.chromium.html", join(target, "Chromium.html"));
}

async function buildMac(file: string): Promise<void> {
  const contents = join(app, "Contents");
  copy("node_modules/electron/dist/Electron.app", app);
  rmSync(join(resources, "default_app.asar"));
  copyProject();
  copyPostgres();
  preparePostgresForMac();
  // The one that runs this script, which .nvmrc pins. It keeps the signature of the Node.js project.
  copy(process.execPath, join(resources, "node"));
  keepOneProcessor(join(resources, "node"));
  await addLicenses();
  makeMacIcon();

  renameSync(join(contents, "MacOS/Electron"), join(contents, "MacOS", productName));
  const names = {
    CFBundleName: productName, CFBundleDisplayName: productName, CFBundleExecutable: productName,
    CFBundleIdentifier: "accounting-prototype.demo-app", CFBundleShortVersionString: version, CFBundleVersion: version,
  };
  for (const [name, value] of Object.entries(names)) run("plutil", "-replace", name, "-string", value, join(contents, "Info.plist"));
  // No Apple certificate, so macOS asks whoever downloads the app to allow it once.
  run("codesign", "--force", "--deep", "--sign", "-", app);
  run("codesign", "--verify", "--deep", "--strict", app);
  run("ditto", "-c", "-k", "--keepParent", app, file);
}

/** Many programs hold a copy for each of the two kinds of processor. */
function keepOneProcessor(file: string): void {
  if (run("lipo", "-archs", file).trim().includes(" ")) run("lipo", file, "-thin", process.arch === "arm64" ? "arm64" : "x86_64", "-output", file);
}

/** The package has every library three times. */
function preparePostgresForMac(): void {
  const kept = new Map<string, string>();
  for (const name of readdirSync(join(postgres, "lib")).sort((a, b) => b.length - a.length)) {
    const path = join(postgres, "lib", name);
    if (!lstatSync(path).isFile()) continue;
    const content = run("shasum", path).split(" ")[0]!;
    const same = kept.get(content);
    if (same) {
      rmSync(path);
      symlinkSync(same, path);
    } else kept.set(content, name);
  }
  const files = readdirSync(postgres, { recursive: true, withFileTypes: true }).filter((file) => file.isFile()).map((file) => join(file.parentPath, file.name));
  for (const file of files.filter((path) => path.includes("/bin/") || path.endsWith(".dylib"))) {
    keepOneProcessor(file);
    chmodSync(file, 0o755);
    run("codesign", "--force", "--sign", "-", file);
  }
}

function makeMacIcon(): void {
  const icons = join(folder, "icon.iconset");
  mkdirSync(icons);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const [scale, suffix] of [[1, ""], [2, "@2x"]] as const) {
      const pixels = String(size * scale);
      run("sips", "-s", "format", "png", "-z", pixels, pixels, "src/desktop/icon.svg", "--out", join(icons, `icon_${size}x${size}${suffix}.png`));
    }
  }
  run("iconutil", "-c", "icns", "-o", join(resources, "electron.icns"), icons);
}

async function buildWindows(file: string): Promise<void> {
  copy("node_modules/electron/dist", app);
  rmSync(join(resources, "default_app.asar"));
  renameSync(join(app, "electron.exe"), join(app, `${productName}.exe`));
  copyProject();
  copyPostgres();
  // PostgreSQL needs these, and a new Windows does not have them. Visual Studio brings them for programs to pass on.
  const runtime = globSync("C:/Program Files*/Microsoft Visual Studio/*/*/VC/Redist/MSVC/*/x64/Microsoft.VC*.CRT").sort().at(-1);
  if (!runtime) throw new Error("Building on Windows needs Visual Studio with the C++ tools");
  for (const name of ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"]) copy(join(runtime, name), join(postgres, "bin", name));
  copy(process.execPath, join(resources, "node.exe"));
  await addLicenses();
  // Windows refuses paths of more than 260 characters. This leaves 90 for the folder where somebody unpacks the app.
  const longest = pathsIn(folder).reduce((a, b) => (b.length > a.length ? b : a));
  if (longest.length > 170) throw new Error(`Too long for Windows: ${longest}`);
  // The one of Windows writes .zip files. Another program of this name may come first in PATH.
  run(join(process.env.SystemRoot!, "System32/tar.exe"), "-a", "-c", "-f", file, "-C", folder, productName);
}

try {
  // The package only downloads Electron when somebody needs it.
  run(process.execPath, "node_modules/electron/install.js");
  mkdirSync("dist", { recursive: true });
  const file = `dist/${productName.replaceAll(" ", "-")}-${version}-${isWindows ? "windows" : "mac"}-${process.arch}.zip`;
  rmSync(file, { force: true });
  await (isWindows ? buildWindows : buildMac)(file);
  console.log(file);
} finally {
  rmSync(folder, { recursive: true });
}
