export const isWindows = process.platform === "win32";

/** Where the package for this computer keeps PostgreSQL. */
export const postgresFolder = `node_modules/@embedded-postgres/${isWindows ? "windows" : process.platform}-${process.arch}/native`;
