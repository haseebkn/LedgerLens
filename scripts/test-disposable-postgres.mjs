// Use --ci for integration followed by a populated upgrade in a second database.
// Use --upgrade-only for the migration rehearsal alone. PG_BIN may point to
// another PostgreSQL 16 bin directory with the pgvector extension installed.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
import { verifyIntegration } from "./verify-integration.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const agent = join(root, "agent");
const out = join(agent, "evals/reports/private/postgres-" + Date.now());
mkdirSync(out, { recursive: true });

await withDisposablePostgres(out, ({ env, run, pg, port, pass, version, book }) => {
  const report = join(out, "tests.json");
  env.ANTHROPIC_API_KEY = "sk-ant-test-placeholder-not-a-real-key";
  const upgradeOnly = process.argv.includes("--upgrade-only");
  if (!upgradeOnly) {
    run(process.execPath, [join(createRequire(join(agent,"package.json")).resolve("vitest/package.json"), "../vitest.mjs"), "run", "--no-file-parallelism",
      "--reporter=default", "--reporter=json", "--outputFile.json=" + report,
      ".integration.test.ts", "evals/advisor-golden.test.ts"], agent);
    const results = JSON.parse(readFileSync(report, "utf8"));
    const verified = verifyIntegration(results);
    run(process.execPath,[join(root, "scripts/check-integration-report.mjs"), report]);
    env.PGPASSWORD = pass;
    const vector = run(pg("psql"), ["-XAt", "-h", "127.0.0.1", "-p", String(port), "-U", "postgres",
      "-d", "postgres", "-c", "SELECT extversion FROM pg_extension WHERE extname='vector'"], root, true).trim();
    if (!vector) throw new Error("Missing pgvector");
    const summary = { version, vector, ...verified };
    writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
    console.log(summary);
  }
  if (upgradeOnly || process.argv.includes("--ci")) {
    if (!upgradeOnly) {
      run(pg("createdb"), ["-h","127.0.0.1","-p",String(port),"-U","postgres","ledgerlens_upgrade"]);
      env.DATABASE_URL = new URL("/ledgerlens_upgrade", env.DATABASE_URL).href;
    }
    env.LEDGERLENS_UPGRADE_TEMP = dirname(book);
    env.UPGRADE_REPORT = join(out,"upgrade.json");
    run(process.execPath, ["--import", "tsx", join(root, "scripts/check-owner-upgrade.mjs")], agent);
  }
});
