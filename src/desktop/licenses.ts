// The licenses of what the app contains, for the parts that come without their own text.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The version of `embedded-postgres` whose libraries are in the list below. */
export const CHECKED_POSTGRES = "17.12.0-beta.19";

const GITHUB = "https://raw.githubusercontent.com";
type License = { name: string; url: string; sha256?: string };
const GNU = "https://ftp.gnu.org/gnu";

const PROGRAMS: License[] = [
  { name: "Node.js", url: `${GITHUB}/nodejs/node/${process.version}/LICENSE` },
  { name: "PostgreSQL", url: `${GITHUB}/postgres/postgres/REL_17_12/COPYRIGHT` },
];
/** The files of a Mac start with `lib`. Those of Windows often have other names, and some are of another version. */
const LIBRARIES: (License & { files: RegExp })[] = [
  { files: /^lib(ssl|crypto)[.-]/, name: "OpenSSL", url: `${GITHUB}/openssl/openssl/openssl-3.5.9/LICENSE.txt` },
  { files: /^lib(com_err|gssapi_krb5|k5crypto|krb5|krb5support)\./, name: "Kerberos", url: `${GITHUB}/krb5/krb5/krb5-1.22.3-final/NOTICE` },
  { files: /^libicu(data|i18n|uc)\./, name: "ICU", url: `${GITHUB}/unicode-org/icu/release-68-2/icu4c/LICENSE` },
  { files: /^icu(dt|in|uc)67\.dll$/, name: "ICU", url: `${GITHUB}/unicode-org/icu/release-67-1/icu4c/LICENSE` },
  { files: /^libxml2\./, name: "libxml2", url: `${GITHUB}/GNOME/libxml2/v2.15.4/Copyright` },
  { files: /^liblz4\./, name: "LZ4", url: `${GITHUB}/lz4/lz4/v1.11.1/lib/LICENSE` },
  { files: /^libzstd\./, name: "Zstandard", url: `${GITHUB}/facebook/zstd/v1.5.7/LICENSE` },
  { files: /^(libz\.|zlib1\.dll$)/, name: "zlib", url: `${GITHUB}/madler/zlib/v1.4/LICENSE` },
  // The LGPL also asks for the source code. The text of the license is inside.
  { files: /^libiconv\./, name: "libiconv", url: `${GNU}/libiconv/libiconv-1.19.tar.gz`, sha256: "88dd96a8c0464eca144fc791ae60cd31cd8ee78321e67397e25fc095c4a19aa6" },
  { files: /^libiconv-2\.dll$/, name: "libiconv", url: `${GNU}/libiconv/libiconv-1.15.tar.gz`, sha256: "ccf536620a45458d26ba83887a983b96827001e92a13847b45e4925cc8913178" },
  { files: /^libintl-9\.dll$/, name: "gettext", url: `${GNU}/gettext/gettext-0.19.8.tar.xz`, sha256: "9c1781328238caa1685d7bc7a2e1dcf1c6c134e86b42ed554066734b621bd12f" },
  { files: /^(vcruntime|msvcp)140/, name: "Microsoft Visual C++ Runtime", url: "" },
];
const PACKAGES: License[] = [
  { name: "client-only", url: `${GITHUB}/facebook/react/v19.3.1/LICENSE` },
  { name: "drizzle-orm", url: `${GITHUB}/drizzle-team/drizzle-orm/0.45.4/LICENSE` },
];

/** Names the packages in a `node_modules` folder that have no license file, and no license text in their README. */
export function packagesWithoutLicense(modules: string): string[] {
  return readdirSync(modules, { recursive: true, encoding: "utf8" })
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => /(^|\/node_modules\/)(@[^/]+\/)?[^/@.][^/]*\/package\.json$/.test(path))
    .map((path) => join(modules, path, ".."))
    .filter((folder) => {
      const readme = join(folder, "README.md");
      return !readdirSync(folder).some((name) => /^licen[cs]e/i.test(name)) && !(existsSync(readme) && /permission is hereby granted/i.test(readFileSync(readme, "utf8")));
    })
    .map((folder) => (JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { name: string }).name);
}

/** Throws for a part that is not in the lists, so nobody can forget one. */
export function licensesOf(libraries: string[], packages: string[]): License[] {
  const find = <T extends License>(list: T[], name: string, matches: (license: T) => boolean) => {
    const license = list.find(matches);
    if (!license) throw new Error(`Look up the license of ${name} and add it to src/desktop/licenses.ts`);
    return license;
  };
  return [...new Set<License>([
    ...PROGRAMS,
    ...libraries.filter((file) => !/^libpq\./.test(file)).map((file) => find(LIBRARIES, file, ({ files }) => files.test(file))),
    ...packages.map((name) => find(PACKAGES, name, (license) => license.name === name)),
  ])];
}

export async function saveLicenses(licenses: License[], folder: string): Promise<void> {
  mkdirSync(folder, { recursive: true });
  await Promise.all(licenses.map(async ({ name, url, sha256 }) => {
    // Not under a free license. Microsoft allows programs to bring these files, and publishes the terms only as a page.
    if (!url) return writeFileSync(join(folder, `${name}.txt`), "vcruntime140.dll, vcruntime140_1.dll and msvcp140.dll are redistributable files of Microsoft Visual Studio.\nCopyright (c) Microsoft Corporation. All rights reserved.\nTerms: https://visualstudio.microsoft.com/license-terms/\n");
    const answer = await fetch(url);
    if (!answer.ok) throw new Error(`${url} answered ${answer.status}`);
    const content = Buffer.from(await answer.arrayBuffer());
    if (sha256 && createHash("sha256").update(content).digest("hex") !== sha256) throw new Error(`${url} has changed`);
    writeFileSync(join(folder, name + (/\.tar\.\w+$/.exec(url)?.[0] ?? ".txt")), content);
  }));
}
