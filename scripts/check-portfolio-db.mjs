// Operator preflight for a closed deployment. Never print a connection
// string, Cognito subject, row or raw driver exception on failure.
import { Pool } from "pg";
import { portfolioDatabaseUrl } from "../agent/dist/db/connection-url.js";
import { checkPortfolioBooks, checkPortfolioDatabase } from "../agent/dist/db/portfolio-readiness.js";

const { DATABASE_URL, DEMO_SUBJECT, SECOND_SUBJECT } = process.env;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
if (!portfolioDatabaseUrl(DATABASE_URL) || !uuid.test(DEMO_SUBJECT) ||
    (SECOND_SUBJECT !== undefined && (!uuid.test(SECOND_SUBJECT) || SECOND_SUBJECT === DEMO_SUBJECT))) {
  console.error("Supply the direct Neon guided login URL with sslmode=verify-full and distinct lowercase Cognito subject UUIDs.");
  process.exitCode = 1;
} else {
  const pool = new Pool({ connectionString: DATABASE_URL, max: 1, connectionTimeoutMillis: 10000,
    statement_timeout: 5000, options: "-c default_transaction_read_only=on" });
  let stage = "connection, permissions, synthetic seed and pgvector";
  try {
    const checks = (await checkPortfolioDatabase(pool)).rows[0];
    if (!checks?.warehouse || !checks.retrieval) throw new Error();
    stage = "subject mappings and advisor isolation";
    if (!await checkPortfolioBooks(pool, DEMO_SUBJECT, SECOND_SUBJECT)) throw new Error();
    console.log("Portfolio database passed read-only checks for the guided login, subject mappings and both advisor books.");
  } catch {
    console.error("Portfolio database check failed during " + stage + ". Keep traffic closed.");
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
