import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { Pool } from "pg";
import { PostgresUsageLimiter } from "../../agent/dist/db/usage-limiter.js";
import { checkPortfolioBooks } from "../../agent/dist/db/portfolio-readiness.js";

const database = new URL(process.env.DATABASE_URL);
assert.equal(database.hostname, "127.0.0.1");
assert.equal(database.username, "ledgerlens_portfolio");
assert.ok(process.env.DEMO_SUBJECT);
assert.ok(process.env.SECOND_SUBJECT);
assert.notEqual(process.env.SECOND_SUBJECT, process.env.DEMO_SUBJECT);

// A local issuer and a fresh verification key exercise Cognito access-token
// checks without creating a user pool or contacting a key endpoint.
const userPoolId = "us-east-1_PortfolioTest";
const clientId = "portfolio-demo";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const kid = randomUUID();
const verifier = CognitoJwtVerifier.create({ userPoolId, clientId, tokenUse: "access" });
verifier.cacheJwks({ keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }] });
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
function issue(sub, client = clientId) {
  const payload = encode({
    iss: "https://cognito-idp.us-east-1.amazonaws.com/" + userPoolId,
    exp: Math.floor(Date.now() / 1000) + 600, sub, client_id: client, token_use: "access",
  });
  const input = encode({ alg: "RS256", kid }) + "." + payload;
  return input + "." + sign("sha256", Buffer.from(input), privateKey).toString("base64url");
}
const pool = new Pool({ connectionString: database.href, max: 2 });
try {
  assert.equal(await checkPortfolioBooks(pool, process.env.DEMO_SUBJECT, process.env.SECOND_SUBJECT), true);
  const { createApp } = await import("../../agent/dist/index.js");
  const app = createApp({
    authMode: "cognito", portfolio: true, advisorPool: pool, originVerifySecret: "test-origin",
    limiter: new PostgresUsageLimiter(pool, { turnsPerHour: 20, userTokensPerDay: 300000, globalTokensPerDay: 3000000 }, 64000),
    verify: token => verifier.verify(token),
    demoSignIn: async () => ({ accessToken: issue(process.env.DEMO_SUBJECT), expiresIn: 600 }),
  });
  assert.equal((await app.request("/api/auth/config")).status, 403);
  process.env.EXPECT_PORTFOLIO = "true";
  process.env.PORTFOLIO_SECOND_TOKEN = issue(process.env.SECOND_SUBJECT);
  process.env.BASE_URL = "https://portfolio.example.test";
  // The simulated CloudFront origin is the only allowed HTTP destination.
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).origin, process.env.BASE_URL);
    const headers = new Headers(init?.headers);
    headers.set("X-Origin-Verify", "test-origin");
    return app.request(url, { ...init, headers });
  };
  for (const [token, status] of [[issue(process.env.DEMO_SUBJECT, "unrelated-client"), 401], [issue(randomUUID()), 403]]) {
    const response = await fetch(process.env.BASE_URL + "/api/chat", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Which clients hold MSFT?" }),
    });
    assert.equal(response.status, status);
  }
  await import("./smoke.mjs");
  const { snapshot } = await import("./portfolio-snapshot.mjs");
  await snapshot(pool, process.argv.includes("--write-snapshot"));
} finally {
  await pool.end();
}
