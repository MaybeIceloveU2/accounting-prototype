// Makes the app for this Mac and packs it, with the tools of macOS. Run it with: npm run app:build
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { licensesOf, packagesWithoutLicense, saveLicenses } from "./licenses.ts";

if (process.platform !== "darwin") throw new Error("npm run app:build only works on macOS");

const { productName, version } = JSON.parse(readFileSync("package.json", "utf8")) as { productName: string; version: string };
const run = (command: string, ...args: string[]) => execFileSync(command, args, { encoding: "utf8", stdio: "pipe" });
/** Keeps links as they are. The frameworks of Electron do not work without them. */
const copy = (from: string, to: string, filter?: (path: string) => boolean) => cpSync(from, to, { recursive: true, verbatimSymlinks: true, filter });

// Not in the project, because macOS marks folders on the Desktop, and an app with such a mark cannot be signed.
const folder = mkdtempSync(join(tmpdir(), "accounting-build-"));
const app = join(folder, `${productName}.app`);
const contents = join(app, "Contents");
const resources = join(contents, "Resources");

function copyProject(): void {
  const project = join(resources, "app");
  mkdirSync(project);
  for (const path of ["package.json", "package-lock.json", "src", "drizzle", "demo/data", "demo/try", "docs/tax-rates.csv"]) copy(path, join(project, path));
  copy(".next", join(project, ".next"), (path) => !/^\.next\/(cache|dev|types)(\/|$)/.test(path));
  // Next.js would download its compiler to read a configuration in TypeScript.
  writeFileSync(join(project, "next.config.mjs"), stripTypeScriptTypes(readFileSync("next.config.ts", "utf8")));
  // Leaves out the compiler of Next.js and its image tools, which are only optional.
  execFileSync("npm", ["ci", "--omit=dev", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: project, stdio: ["ignore", "ignore", "inherit"] });
  for (const name of readdirSync(join(project, "node_modules"), { recursive: true, encoding: "utf8" })) if (name.endsWith(".map")) rmSync(join(project, "node_modules", name));
}

/** Many programs hold a copy for each of the two kinds of processor. */
function keepOneProcessor(file: string): void {
  if (run("lipo", "-archs", file).trim().includes(" ")) run("lipo", file, "-thin", process.arch === "arm64" ? "arm64" : "x86_64", "-output", file);
}

/** The package has every library three times. */
function copyPostgres(): void {
  const target = join(resources, "postgres");
  copy(`node_modules/@embedded-postgres/darwin-${process.arch}/native`, target);
  // The app does not use these, and they are not part of PostgreSQL. They would only need more licenses.
  for (const path of readdirSync(target, { recursive: true, encoding: "utf8" })) {
    if (/\/(lib(edit|uuid)\.|[^/]*(system_stats|plugin_debugger|pldbgapi))[^/]*$/.test(path)) rmSync(join(target, path));
  }
  const kept = new Map<string, string>();
  for (const name of readdirSync(join(target, "lib")).sort((a, b) => b.length - a.length)) {
    const path = join(target, "lib", name);
    if (!lstatSync(path).isFile()) continue;
    const content = run("shasum", path).split(" ")[0]!;
    const same = kept.get(content);
    if (same) {
      rmSync(path);
      symlinkSync(same, path);
    } else kept.set(content, name);
  }
  const files = readdirSync(target, { recursive: true, withFileTypes: true }).filter((file) => file.isFile()).map((file) => join(file.parentPath, file.name));
  for (const file of files.filter((path) => path.includes("/bin/") || path.endsWith(".dylib"))) {
    keepOneProcessor(file);
    chmodSync(file, 0o755);
    run("codesign", "--force", "--sign", "-", file);
  }
}

async function addLicenses(): Promise<void> {
  const target = join(resources, "licenses");
  const libraries = readdirSync(join(resources, "postgres/lib"), { withFileTypes: true }).filter((file) => file.isFile()).map(({ name }) => name);
  await saveLicenses(licensesOf(libraries, packagesWithoutLicense(join(resources, "app/node_modules"))), target);
  copy("node_modules/electron/dist/LICENSE", join(target, "Electron.txt"));
  copy("node_modules/electron/dist/LICENSES.chromium.html", join(target, "Chromium.html"));
}

function makeIcon(): void {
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

function nameApp(): void {
  renameSync(join(contents, "MacOS/Electron"), join(contents, "MacOS", productName));
  const names = {
    CFBundleName: productName, CFBundleDisplayName: productName, CFBundleExecutable: productName,
    CFBundleIdentifier: "accounting-prototype.demo-app", CFBundleShortVersionString: version, CFBundleVersion: version,
  };
  for (const [name, value] of Object.entries(names)) run("plutil", "-replace", name, "-string", value, join(contents, "Info.plist"));
}

try {
  // The package only downloads Electron when somebody needs it.
  run(process.execPath, "node_modules/electron/install.js");
  copy("node_modules/electron/dist/Electron.app", app);
  rmSync(join(resources, "default_app.asar"));
  copyProject();
  copyPostgres();
  // The one that runs this script, which .nvmrc pins. It keeps the signature of the Node.js project.
  copy(process.execPath, join(resources, "node"));
  keepOneProcessor(join(resources, "node"));
  await addLicenses();
  makeIcon();
  nameApp();
  // No Apple certificate, so macOS asks whoever downloads the app to allow it once.
  run("codesign", "--force", "--deep", "--sign", "-", app);
  run("codesign", "--verify", "--deep", "--strict", app);

  mkdirSync("dist", { recursive: true });
  const file = `dist/${productName.replaceAll(" ", "-")}-${version}-mac-${process.arch}.zip`;
  rmSync(file, { force: true });
  run("ditto", "-c", "-k", "--keepParent", app, file);
  console.log(file);
} finally {
  rmSync(folder, { recursive: true });
}
