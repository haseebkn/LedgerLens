// Use --ci for integration followed by a populated upgrade in a second database.
// Use --upgrade-only for the migration rehearsal alone. PG_BIN may point to
// another PostgreSQL 16 bin directory with the pgvector extension installed.
import { finishCluster } from "./finish-cluster.mjs";
import { verifyIntegration } from "./verify-integration.mjs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const agent = join(root, "agent");
const bin = resolve(process.env.PG_BIN || join(root, ".demo/advisor-eval-runtime-dec04/pgserver/pgserver/pginstall/bin"));
const pg = name => join(bin, name + (process.platform === "win32" ? ".exe" : ""));
if (!existsSync(pg("postgres"))) throw new Error("Set PG_BIN to the PostgreSQL 16 bin directory with pgvector installed.");
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(PG|DATABASE_URL|EMBEDDING_|ANTHROPIC_|OPENAI_|ADVISOR_BOOK_PATH)/i.test(key)) delete env[key];
}
function run(exe, args, cwd = root, capture = false) {
  const r = spawnSync(exe, args, { cwd, env, windowsHide: true, encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${exe} failed (exit ${r.status})`);
  return r.stdout;
}
const version = run(pg("postgres"), ["--version"], root, true).trim();
if (!/PostgreSQL\) 16\./.test(version)) throw new Error("Expected PostgreSQL 16");
const probe = createServer();
await new Promise((ok, fail) => probe.once("error", fail).listen(0, "127.0.0.1", ok));
const port = probe.address().port;
await new Promise(ok => probe.close(ok));
const out = join(agent, "evals/reports/private/postgres-" + Date.now());
mkdirSync(out, { recursive: true });
const temp = mkdtempSync(join(tmpdir(), "ledgerlens-pg-"));
const data = join(temp, "data");
const pass = randomBytes(24).toString("hex");
const pwfile = join(temp, "pw");
const book = join(temp, "book.json");
const report = join(out, "tests.json");
console.log(version, "on loopback port", port, "reports in", out);
let started = false;
try {
  run(process.env.PYTHON || "python", ["scripts/seed/generate_advisor_book.py", "--with-alpaca-fixture", "--out", book]);
  writeFileSync(pwfile, pass + "\n", { mode: 0o600 });
  run(pg("initdb"), ["-D", data, "-U", "postgres", "-A", "scram-sha-256", "--pwfile=" + pwfile,
    "--encoding=UTF8", "--locale=C", "--no-sync"]);
  rmSync(pwfile);
  run(pg("pg_ctl"), ["-D", data, "-l", join(out, "postgres.log"), "-o", "-h 127.0.0.1 -p " + port, "-w", "start"]);
  started = true;
  Object.assign(env, { DATABASE_URL: `postgres://postgres:${pass}@127.0.0.1:${port}/postgres`,
    DB_APP_ROLE: "ledgerlens_app", DB_RO_ROLE: "ledgerlens_ro", RETRIEVAL_MODE: "local",
    ADVISOR_BOOK_PATH: book, AUTH_MODE: "none", ANTHROPIC_API_KEY: "sk-ant-test-placeholder-not-a-real-key" });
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
    env.LEDGERLENS_UPGRADE_TEMP = temp;
    env.UPGRADE_REPORT = join(out,"upgrade.json");
    run(process.execPath, ["--import", "tsx", join(root, "scripts/check-owner-upgrade.mjs")], agent);
  }
} finally {
  finishCluster({
    started,
    hasPid: () => existsSync(join(data, "postmaster.pid")),
    stop: () => run(pg("pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"]),
    retained: () => console.error("Server shutdown unconfirmed. Retained disposable cluster at", temp),
    remove() {
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
      console.log("Removed disposable cluster and fixture.");
    },
  });
}
