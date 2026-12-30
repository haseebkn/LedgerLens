import assert from "node:assert/strict";
import { Pool } from "pg";
import { PostgresUsageLimiter } from "../../agent/dist/db/usage-limiter.js";

const database = new URL(process.env.DATABASE_URL);
assert.equal(database.hostname, "127.0.0.1");
assert.equal(database.username, "ledgerlens_portfolio");
assert.ok(process.env.DEMO_SUBJECT);
const pool = new Pool({ connectionString: database.href, max: 2 });
try {
  const { createApp } = await import("../../agent/dist/index.js");
  const app = createApp({
    authMode: "cognito", portfolio: true, advisorPool: pool, originVerifySecret: "test-origin",
    limiter: new PostgresUsageLimiter(pool, { turnsPerHour: 20, userTokensPerDay: 300000, globalTokensPerDay: 3000000 }, 64000),
    verify: async token => {
      assert.equal(token, "test-token");
      return { sub: process.env.DEMO_SUBJECT };
    },
    demoSignIn: async () => ({ accessToken: "test-token", expiresIn: 3600 }),
  });
  assert.equal((await app.request("/api/auth/config")).status, 403);
  process.env.EXPECT_PORTFOLIO = "true";
  process.env.BASE_URL = "https://portfolio.example.test";
  // Substitute only the two Cognito operations and CloudFront transport.
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).origin, process.env.BASE_URL);
    const headers = new Headers(init?.headers);
    headers.set("X-Origin-Verify", "test-origin");
    return app.request(url, { ...init, headers });
  };
  await import("./smoke.mjs");
} finally {
  await pool.end();
}
