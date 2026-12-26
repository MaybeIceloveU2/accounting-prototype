import config from "./vitest.config.ts";

// These tests start the real server, so `npm run test:web` builds it first.
const web = { ...config.test, include: ["test/web/**/*.test.ts"], exclude: [] };
// `npm run test:app` tests a packed app, which brings its own database. It also runs where there is no Docker.
const app = { ...web, include: ["test/web/desktop.test.ts"], globalSetup: [] };

export default { ...config, test: process.env.DESKTOP_APP ? app : web };
