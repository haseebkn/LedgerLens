import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { finishCluster } from "./finish-cluster.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

// Pass only runtime and platform settings to the fixture generator, database
// server and local tools. In particular, never copy API keys or DB credentials.
function childEnvironment() {
  const allowed = new Set([
    "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "USERPROFILE",
    "LOCALAPPDATA", "APPDATA", "HOME", "USERNAME", "USER", "TMP", "TEMP", "TMPDIR",
    "TZ", "LANG", "LC_ALL", "LC_CTYPE", "PYTHONUTF8", "PYTHONIOENCODING", "CI", "NO_COLOR",
  ]);
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toUpperCase())));
}

/** Start a loopback-only cluster. Its generated credentials and synthetic
 * fixture belong to this callback and are valid only until it settles. */
export async function withDisposablePostgres(out, callback) {
  if (!isAbsolute(out) || !statSync(out).isDirectory()) {
    throw new Error("Expected an absolute, existing private report directory.");
  }
  const bin = resolve(process.env.PG_BIN || join(root, ".demo/advisor-eval-runtime-dec04/pgserver/pgserver/pginstall/bin"));
  const pg = name => join(bin, name + (process.platform === "win32" ? ".exe" : ""));
  if (!existsSync(pg("postgres"))) throw new Error("Set PG_BIN to the PostgreSQL 16 bin directory with pgvector installed.");
  const systemEnv = childEnvironment();
  let env = { ...systemEnv };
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
  const temp = mkdtempSync(join(tmpdir(), "ledgerlens-pg-"));
  const data = join(temp, "data");
  const pwfile = join(temp, "pw");
  const book = join(temp, "book.json");
  console.log(version, "on loopback port", port, "reports in", out);
  let started = false;
  try {
    const pass = randomBytes(24).toString("hex");
    run(process.env.PYTHON || "python", ["scripts/seed/generate_advisor_book.py", "--with-alpaca-fixture", "--out", book]);
    writeFileSync(pwfile, pass + "\n", { mode: 0o600 });
    run(pg("initdb"), ["-D", data, "-U", "postgres", "-A", "scram-sha-256", "--pwfile=" + pwfile,
      "--encoding=UTF8", "--locale=C", "--no-sync"]);
    rmSync(pwfile);
    run(pg("pg_ctl"), ["-D", data, "-l", join(out, "postgres.log"), "-o", "-h 127.0.0.1 -p " + port, "-w", "start"]);
    started = true;
    Object.assign(env, { DATABASE_URL: `postgres://postgres:${pass}@127.0.0.1:${port}/postgres`,
      DB_APP_ROLE: "ledgerlens_app", DB_RO_ROLE: "ledgerlens_ro", RETRIEVAL_MODE: "local",
      ADVISOR_BOOK_PATH: book, AUTH_MODE: "none" });
    return await callback({ env, run, pg, port, pass, version, book });
  } finally {
    // A callback may have set child overrides. Do not carry them into pg_ctl.
    env = systemEnv;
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
}
