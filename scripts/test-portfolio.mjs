// Rehearse a portfolio installation against a new loopback database. No
// cloud credentials, live model, or existing database are needed.
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withDisposablePostgres } from "./disposable-postgres.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = join(root, "agent/evals/reports/private/portfolio-" + Date.now());
mkdirSync(out, { recursive: true });

await withDisposablePostgres(out, async ({ env, run, pg, port, pass, book }) => {
  env.PORTFOLIO_DEMO = "true";
  run(process.execPath, ["agent/dist/db/seed.js", book]);
  env.PGPASSWORD = pass;
  env.DEMO_SUBJECT = randomUUID();
  env.SECOND_SUBJECT = randomUUID();
  run(pg("psql"), ["-X", "-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", "postgres",
    "-v", "demo_subject=" + env.DEMO_SUBJECT, "-v", "second_subject=" + env.SECOND_SUBJECT,
    "-f", "infra/aws/portfolio-login.sql"]);
  delete env.PGPASSWORD;
  const database = new URL(env.DATABASE_URL);
  const admin = new Pool({ connectionString: database.href });
  try {
    const password = randomBytes(24).toString("hex");
    await admin.query(`ALTER ROLE ledgerlens_portfolio PASSWORD '${password}'`);
    database.username = "ledgerlens_portfolio";
    database.password = password;
  } finally {
    await admin.end();
  }
  env.DATABASE_URL = database.href;
  run(process.execPath, ["scripts/smoke/local-portfolio.mjs"]);
});
