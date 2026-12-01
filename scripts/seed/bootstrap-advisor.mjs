import { readFile } from "node:fs/promises";
import { createPool } from "./dist/db/client.js";
import { runMigrations } from "./dist/db/migrate.js";
import { seedAdvisorBook } from "./dist/db/seed.js";

// The advisor-demo image places this script next to the compiled agent. Only
// this one-shot service has database-owner credentials. The web API uses a
// different login and selects its app or read-only role for tenant queries.
const pool = createPool(process.env.DATABASE_URL);
const client = await pool.connect();
try {
  await client.query("SELECT pg_advisory_lock(79013415)");
  await runMigrations(pool);
  await client.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledgerlens_demo') THEN
        CREATE ROLE ledgerlens_demo LOGIN NOINHERIT NOBYPASSRLS PASSWORD 'local_demo_only';
      END IF;
    END $$;
    GRANT ledgerlens_app, ledgerlens_ro TO ledgerlens_demo;
    GRANT SELECT ON advisors, firms TO ledgerlens_demo;
    CREATE TABLE IF NOT EXISTS demo_seed_versions (version text PRIMARY KEY);
  `);
  const revision = "advisor-book-v1";
  const seeded = await client.query("SELECT 1 FROM demo_seed_versions WHERE version = $1", [revision]);
  if (!seeded.rowCount) {
    const book = JSON.parse(await readFile("/data/book.json", "utf8"));
    const counts = await seedAdvisorBook(pool, book);
    await client.query("INSERT INTO demo_seed_versions VALUES ($1)", [revision]);
    console.log("Loaded synthetic advisor book", counts);
  }
} finally {
  // Closing this connection also releases its session-level advisory lock.
  client.release(true);
  await pool.end();
}
