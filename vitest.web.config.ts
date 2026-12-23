import config from "./vitest.config.ts";

// These tests start the real server, so `npm run test:web` builds it first.
export default { ...config, test: { ...config.test, include: ["test/web/**/*.test.ts"], exclude: [] } };
