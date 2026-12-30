// Rehearse a portfolio installation against a new loopback database. No
// cloud credentials, live model, or existing database are needed.
import { randomBytes, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
import { checkPortfolioBooks, checkPortfolioDatabase } from "../agent/dist/db/portfolio-readiness.js";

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
  const password = randomBytes(24).toString("hex");
  database.username = "ledgerlens_portfolio";
  database.password = password;
  const runtime = new Pool({ connectionString: database.href });
  try {
    await admin.query(`ALTER ROLE ledgerlens_portfolio PASSWORD '${password}'`);
    const ready = async () => (await checkPortfolioDatabase(runtime)).rows[0].warehouse;
    assert.equal(await ready(), true);
    const books = () => checkPortfolioBooks(runtime, env.DEMO_SUBJECT, env.SECOND_SUBJECT);
    assert.equal(await books(), true);
    assert.equal(await checkPortfolioBooks(runtime, env.SECOND_SUBJECT, env.DEMO_SUBJECT), false);
    await admin.query("UPDATE advisors SET auth_subject='advisor-marcus' WHERE advisor_id='adv_marcus'");
    assert.equal(await checkPortfolioBooks(runtime, env.DEMO_SUBJECT), true);
    await admin.query("UPDATE advisors SET auth_subject=$1 WHERE advisor_id='adv_marcus'", [env.SECOND_SUBJECT]);
    await admin.query("CREATE POLICY leaky_read ON households FOR SELECT USING (true)");
    assert.equal(await books(), false);
    assert.equal(await ready(), false);
    await admin.query("DROP POLICY leaky_read ON households");
    assert.equal(await books(), true);
    console.log("ok   read-only preflight checks both mappings and detects a permissive household policy");
    for (const sql of [
      "SET ROLE ledgerlens_app", "SET ROLE ledgerlens_ro", "SELECT * FROM threads",
      "SELECT * FROM proposals", "SELECT * FROM emails", "SELECT * FROM audit_log",
      "UPDATE households SET name = 'changed' WHERE false", "DELETE FROM accounts WHERE false",
      "UPDATE advisors SET auth_subject = 'changed' WHERE false",
    ]) await assert.rejects(runtime.query(sql), { code: "42501" });
    console.log("ok   guided login denied private roles, records and client writes");
    for (const [change, restore] of [
      ["GRANT ledgerlens_app TO ledgerlens_portfolio", "REVOKE ledgerlens_app FROM ledgerlens_portfolio"],
      ["GRANT SELECT ON emails TO ledgerlens_portfolio", "REVOKE SELECT ON emails FROM ledgerlens_portfolio"],
      ["GRANT UPDATE (name) ON households TO ledgerlens_portfolio", "REVOKE UPDATE (name) ON households FROM ledgerlens_portfolio"],
      ["ALTER TABLE positions NO FORCE ROW LEVEL SECURITY", "ALTER TABLE positions FORCE ROW LEVEL SECURITY"],
      ["UPDATE firms SET is_synthetic=false", "UPDATE firms SET is_synthetic=true"],
      ["UPDATE advisors SET auth_subject='demo' WHERE advisor_id='adv_sarah'",
        `UPDATE advisors SET auth_subject='${env.DEMO_SUBJECT}' WHERE advisor_id='adv_sarah'`],
    ]) {
      await admin.query(change);
      assert.equal(await ready(), false, change);
      await admin.query(restore);
      assert.equal(await ready(), true, restore);
    }
    console.log("ok   readiness rejected role, private read, column write, RLS, synthetic flag and identity drift");
    env.DATABASE_URL = database.href;
    delete env.DB_APP_ROLE;
    delete env.DB_RO_ROLE;
    env.READY_ATTEMPTS = "1";
    const refresh = process.argv.includes("--write-snapshot");
    run(process.execPath, ["scripts/smoke/local-portfolio.mjs", ...(refresh ? ["--write-snapshot"] : [])]);
    const count = async table => (await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
    assert.equal(await count("agent_turns"), 3);
    assert.equal(await count("advisor_chat_requests"), 3);
    assert.equal(await count("advisor_model_usage WHERE settled"), 3);
    console.log("ok   all three allowed turns have traces, request keys and settled usage");
  } finally {
    await runtime.end();
    await admin.end();
  }
});
