import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CHECKED_POSTGRES, licensesOf, packagesWithoutLicense } from "../src/desktop/licenses";

let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "accounting-licenses-")); });
afterEach(() => rmSync(folder, { recursive: true }));

function addPackage(path: string, files: Record<string, string>) {
  mkdirSync(join(folder, path), { recursive: true });
  for (const [name, text] of Object.entries({ "package.json": JSON.stringify({ name: path.split("node_modules/").at(-1) }), ...files })) writeFileSync(join(folder, path, name), text);
}

test("finds the packages that come without the text of their license", () => {
  addPackage("with-file", { LICENSE: "MIT" });
  addPackage("british", { "LICENCE.md": "MIT" });
  addPackage("in-readme", { "README.md": "## License\n\nPermission is hereby granted, free of charge" });
  addPackage("only-named", { "README.md": "License: MIT" });
  addPackage("@scope/none", {});
  addPackage("with-file/node_modules/nested", {});
  // Only tells Node.js how to read the files next to it.
  addPackage("with-file/dist", {});
  expect(packagesWithoutLicense(folder).sort()).toEqual(["@scope/none", "nested", "only-named"]);
});

test("gives the licenses for the libraries of PostgreSQL and for packages without one", () => {
  const names = licensesOf(["libssl.3.dylib", "libcrypto.3.dylib", "libpq.5.dylib"], ["drizzle-orm"]).map(({ name }) => name);
  expect(names).toEqual(["Node.js", "PostgreSQL", "OpenSSL", "drizzle-orm"]);
  // The names are different on Windows, and some of the versions too.
  const windows = licensesOf(["icuuc67.dll", "libintl-9.dll", "libiconv-2.dll", "libssl-3-x64.dll", "zlib1.dll", "msvcp140.dll"], []);
  expect(windows.map(({ name }) => name)).toEqual(["Node.js", "PostgreSQL", "ICU", "gettext", "libiconv", "OpenSSL", "zlib", "Microsoft Visual C++ Runtime"]);
  expect(windows.find(({ name }) => name === "ICU")!.url).toContain("release-67-1");
});

test("stops when nobody has looked up a license", () => {
  expect(() => licensesOf(["libnew.1.dylib"], [])).toThrow("libnew.1.dylib");
  expect(() => licensesOf([], ["new-package"])).toThrow("new-package");
});

test("a new version of PostgreSQL asks for another look at its libraries", () => {
  const { devDependencies } = JSON.parse(readFileSync("package.json", "utf8")) as { devDependencies: Record<string, string> };
  expect(devDependencies["embedded-postgres"]).toBe(CHECKED_POSTGRES);
});
