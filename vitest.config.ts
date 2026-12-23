import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { defineConfig } from "vitest/config";

if (existsSync(".env")) loadEnvFile();

export default defineConfig({
  test: {
    // Needs a build. See vitest.web.config.ts.
    exclude: ["test/web/**"],
    globalSetup: "test/global-setup.ts",
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    // All test files share one database.
    fileParallelism: false,
  },
});
