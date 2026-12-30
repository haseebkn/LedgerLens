import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { release } from "./deploy.mjs";

const releaseId = process.env.REHEARSAL_ID ?? "a".repeat(40) + "-42-1";
const sha = releaseId.slice(0, 40);
const account = "123456789012";
const prefix = `releases/${releaseId}/`;

// Use the production release commands with a simulated AWS CLI, CloudFront
// cache, S3 object preconditions and Lambda revisions. Never load credentials.
function fixture(t, { initial = false, dist } = {}) {
  const temp = mkdtempSync(join(tmpdir(), "ledgerlens-release-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = {
    DEPLOY_PROFILE: "portfolio", AWS_REGION: "us-east-1", LAMBDA_FUNCTION_NAME: "test-agent",
    WEB_BUCKET: "test-web-" + account, ARTIFACTS_BUCKET: "test-artifacts-" + account,
    CLOUDFRONT_DISTRIBUTION_ID: "TEST", APP_URL: "https://example.cloudfront.net",
    RELEASE_ID: releaseId, COMMIT_SHA: sha, RUNNER_TEMP: temp,
  };
  if (dist) dist = resolve(dist);
  else {
    dist = join(temp, "dist");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), `<script src="/${prefix}assets/demo.js"></script>`);
    writeFileSync(join(dist, "assets/demo.js"), "new code");
  }
  writeFileSync(join(temp, releaseId + ".zip"), "bundle");
  const original = '<script src="/assets/previous.js"></script>';
  const web = new Map(initial ? [] : [
    ["index.html", Buffer.from(original)], ["assets/previous.js", Buffer.from("old code")],
  ]);
  const backup = new Map();
  const state = { version: "7", rev: "before", etag: '"0"', cache: new Map(web), writes: [],
    budget: { BudgetType: "COST", TimeUnit: "MONTHLY", BudgetLimit: { Amount: "1.0", Unit: "USD" },
      CostTypes: { IncludeCredit: false, IncludeRefund: false },
      CalculatedSpend: { ActualSpend: { Amount: "0.03", Unit: "USD" } } },
    plan: { accountId: account, accountPlanType: "FREE", accountPlanStatus: "ACTIVE",
      accountPlanExpirationDate: "2099-01-01", accountPlanRemainingCredits: { amount: 8, unit: "USD" } },
    config: { revision: "cfg", portfolio: "true", advisor: "true", auth: "cognito", memory: 512, timeout: 30 },
    alerts: [25, 50, 90], alarm: "OK", concurrency: 1 };
  const aws = (service, operation, ...args) => {
    const arg = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    const key = arg("--key");
    const cmd = service + " " + operation;
    if (state.fail === cmd) {
      state.fail = null;
      throw new Error("Simulated failure in " + cmd);
    }
    switch (cmd) {
      case "lambda get-function-configuration": return state.config;
      case "sts get-caller-identity": return account;
      case "freetier get-account-plan-state": return state.plan;
      case "budgets describe-budget":
        assert.equal(arg("--budget-name"), "test-portfolio");
        return { Budget: state.budget };
      case "budgets describe-notifications-for-budget":
        return { Notifications: state.alerts.map(Threshold => ({
          Threshold, NotificationType: "ACTUAL", ComparisonOperator: "GREATER_THAN", ThresholdType: "PERCENTAGE",
        })) };
      case "cloudwatch describe-alarms":
        return { MetricAlarms: [{ AlarmName: "test-agent-turn-error-rate", StateValue: state.alarm,
          ActionsEnabled: true, Metrics: ["Turns", "TurnErrors"].map(MetricName => ({
            MetricStat: { Metric: { Namespace: "test/Agent", MetricName } },
          })) }] };
      case "cloudfront get-distribution": return { enabled: true, status: "Deployed", domain: "example.cloudfront.net" };
      case "lambda get-function-concurrency": return { ReservedConcurrentExecutions: state.concurrency };
      case "lambda get-alias": return { FunctionVersion: state.version, RevisionId: state.rev };
      case "lambda update-function-code":
        assert.equal(arg("--revision-id"), "cfg");
        assert.equal(backup.get(arg("--s3-key")).toString(), "bundle");
        state.writes.push("publish");
        return "8";
      case "lambda wait": return {};
      case "lambda update-alias":
        assert.equal(arg("--revision-id"), state.rev);
        assert.ok(backup.has(prefix + "rollback.json"));
        state.version = arg("--function-version");
        state.rev += "+";
        state.writes.push("alias:" + state.version);
        if (state.lostResponse === "alias" && state.version === "8") throw new Error("Alias response lost");
        return {};
      case "s3api list-objects-v2":
        return { Contents: [...web].map(([Key, data]) => ({ Key, ETag: state.etag, Size: data.length })) };
      case "s3api get-object":
        if (arg("--bucket") === env.ARTIFACTS_BUCKET) {
          writeFileSync(args.at(-1), backup.get(key));
          return {};
        }
        assert.equal(arg("--if-match"), state.etag);
        writeFileSync(args.at(-1), web.get(key));
        return {};
      case "s3 cp":
        assert.equal(args[1], `s3://${env.WEB_BUCKET}/${prefix}`);
        assert.equal(arg("--exclude"), "index.html");
        state.writes.push("stage");
        for (const file of readdirSync(args[0], { recursive: true, withFileTypes: true })) {
          if (!file.isFile() || file.name === "index.html") continue;
          const filePath = join(file.parentPath, file.name);
          web.set(prefix + filePath.slice(dist.length + 1).replaceAll("\\", "/"), readFileSync(filePath));
        }
        return {};
      case "s3api put-object": {
        const data = readFileSync(arg("--body"));
        if (arg("--bucket") === env.ARTIFACTS_BUCKET) {
          assert.equal(arg("--if-none-match"), "*");
          assert.ok(!backup.has(key));
          backup.set(key, data);
        } else {
          assert.equal(key, "index.html");
          if (web.has(key)) assert.equal(arg("--if-match"), state.etag);
          else assert.equal(arg("--if-none-match"), "*");
          web.set(key, data);
          state.etag += "+";
          if (state.lostResponse === "index" && state.version === "8") throw new Error("Index response lost");
        }
        state.writes.push(key);
        return {};
      }
      case "s3api delete-object":
        assert.equal(key, "index.html");
        assert.equal(arg("--if-match"), state.etag);
        web.delete(key);
        return {};
      case "cloudfront create-invalidation":
        assert.deepEqual(args.slice(-2), ["/", "/index.html"]);
        return { Invalidation: { Id: "invalidation" } };
      case "cloudfront wait":
        assert.equal(arg("--id"), "invalidation");
        state.cache = new Map(web);
        return {};
      default: throw new Error("Unexpected command " + cmd);
    }
  };
  const fetchImpl = async url => {
    assert.equal(new URL(url).origin, env.APP_URL);
    const key = new URL(url).pathname.slice(1) || "index.html";
    if (state.badAsset && key.endsWith(".js")) return new Response("stale content");
    const data = state.cache.get(key);
    return new Response(data, { status: data ? 200 : 404 });
  };
  const restored = () => {
    assert.equal(state.version, "7");
    for (const source of [web, state.cache]) {
      if (initial) assert.ok(!source.has("index.html"));
      else {
        assert.equal(source.get("index.html").toString(), original);
        assert.equal(source.get("assets/previous.js").toString(), "old code");
      }
    }
  };
  const replacement = () => {
    const other = mkdtempSync(join(tmpdir(), "ledgerlens-recovery-"));
    t.after(() => rmSync(other, { recursive: true, force: true }));
    return release({ ...env, RUNNER_TEMP: other }, aws, fetchImpl, join(other, "no-build"));
  };
  return { state, env, web, backup, restored, replacement, ...release(env, aws, fetchImpl, dist) };
}

test("a clean runner can restore the paired release from the private snapshot alone", async t => {
  const f = fixture(t);
  await f.deploy();
  const other = f.replacement();
  await other.rollback();
  assert.equal(f.state.version, "8");
  await other.recover();
  f.restored();
});

test("refuses a snapshot from a different target", async t => {
  const f = fixture(t);
  await f.deploy();
  const path = prefix + "rollback.json";
  const state = JSON.parse(f.backup.get(path));
  f.backup.set(path, JSON.stringify({ ...state, fn: "unrelated" }));
  await assert.rejects(f.replacement().recover(), /Recovery target/);
  assert.equal(f.state.version, "8");
});

test("a personal deployment keeps its profile and has the same rollback protection", async t => {
  const f = fixture(t);
  f.env.DEPLOY_PROFILE = "personal";
  await assert.rejects(f.deploy(), /Expected a personal deployment/);
  f.state.config.portfolio = "false";
  await f.deploy();
  await f.rollback();
  f.restored();
});

test("publishes a coherent release, then restores the prior alias and page after a smoke failure", async t => {
  const f = fixture(t, { dist: process.env.REHEARSAL_DIST });
  await f.deploy();
  assert.equal(f.state.version, "8");
  assert.match(f.state.cache.get("index.html").toString(), /releases\//);
  assert.equal(f.web.get("assets/previous.js").toString(), "old code");
  assert.equal(JSON.parse(f.backup.get(prefix + "rollback.json")).previous, "7");
  await f.rollback();
  f.restored();
  await f.rollback();
  f.restored();
});

test("rolls back the very first release to an empty entry point", async t => {
  const f = fixture(t, { initial: true });
  await f.deploy();
  await f.rollback();
  f.restored();
});

test("rejects unsafe billing, runtime and alarm settings before any write", async t => {
  for (const change of [
    s => s.budget.CalculatedSpend.ActualSpend.Amount = "0.50",
    s => delete s.budget.CalculatedSpend,
    s => s.budget.CostTypes.IncludeCredit = true,
    s => s.budget.CostFilters = { Service: ["AWS Lambda"] },
    s => s.plan.accountPlanType = "PAID",
    s => s.alerts.pop(), s => s.alarm = "ALARM", s => s.concurrency = 0, s => s.concurrency = 2,
    s => s.config.portfolio = "false", s => s.config.memory = 1024, s => s.config.vpc = "vpc-demo",
    s => s.fail = "budgets describe-budget",
  ]) {
    const f = fixture(t);
    change(f.state);
    await assert.rejects(f.deploy(), /blocked|Free account|Simulated failure/);
    await f.rollback();
    assert.deepEqual(f.state.writes, []);
    f.restored();
  }
});

test("refuses an oversized asset inventory before uploading a release", async t => {
  const f = fixture(t);
  f.web.set("releases/archive/data", { length: 64 * 1024 * 1024 });
  await assert.rejects(f.deploy(), /64 MiB/);
  assert.deepEqual(f.state.writes, []);
});

for (const point of ["s3 cp", "lambda wait", "cloudfront wait", "alias", "index", "asset"]) {
  test(`recovers after failure at ${point}`, async t => {
    const f = fixture(t);
    if (point === "asset") f.state.badAsset = true;
    else if (point.includes(" ")) f.state.fail = point;
    else f.state.lostResponse = point;
    await assert.rejects(f.deploy(), /Simulated failure|response lost|did not serve/);
    await f.rollback();
    f.restored();
  });
}

test("does not overwrite another release that has since taken ownership", async t => {
  const f = fixture(t);
  await f.deploy();
  f.state.version = "9";
  await assert.rejects(f.rollback(), /unrelated live Lambda/);
  assert.equal(f.state.version, "9");
  const g = fixture(t);
  await g.deploy();
  g.web.set("index.html", Buffer.from("different site"));
  await assert.rejects(g.rollback(), /Rollback incomplete/);
  assert.equal(g.web.get("index.html").toString(), "different site");
});

test("reports incomplete rollback but still restores the page if the alias API fails", async t => {
  const f = fixture(t);
  await f.deploy();
  f.state.fail = "lambda update-alias";
  await assert.rejects(f.rollback(), /Rollback incomplete/);
  assert.match(f.state.cache.get("index.html").toString(), /previous\.js/);
  assert.equal(f.state.version, "8");
  await f.rollback();
  f.restored();
});
