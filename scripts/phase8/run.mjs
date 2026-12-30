// Run from the repository root in a fresh Node process. Nothing defaults to a live call.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { withDisposablePostgres } from "../disposable-postgres.mjs";
import { loadBook } from "../../agent/evals/isolated-book.ts";
import { executeEvaluation } from "../../agent/evals/reliability.ts";
import { checkProviderAccess } from "../../agent/evals/budget/provider.ts";
import { claimApproval, digest, freeze, model, save, schedule, serialize } from "./plan.mjs";
import { scriptedProvider } from "./rehearsal.mjs";

const root = fileURLToPath(new URL("../../agent/evals/reports/private/phase8/", import.meta.url));
const plans = join(root, "plans");
const [action,...args] = process.argv.slice(2);
const live = action === "execute";
const rehearsal = action === "rehearse";

async function run() {
  if (action === "check-access" && !args.length) {
    await checkProviderAccess(model);
    console.log("Provider accepted the token count for " + model + ". No generation or approval used.");
    return;
  }
  if (!live && !rehearsal && action !== "plan") throw new Error("Use check-access, plan, rehearse or execute.");
  const {values} = parseArgs({args,options:{
    stage: {type:"string", default:"pilot"}, "budget-usd": {type:"string"},
    "max-case-usd": {type:"string"},
    ...(live ? {live:{type:"boolean"}, "approved-sha256":{type:"string"}} : {}),
  }});
  const {stage,"budget-usd":usd,"approved-sha256":approval,"max-case-usd":maxCaseUsd} = values;
  const plan = schedule(stage,usd,live,maxCaseUsd);
  if (live && (!values.live || !approval || !process.env.ANTHROPIC_API_KEY?.trim()))
    throw new Error("Execution requires --live, the approved digest and an evaluation key.");
  if (process.env.ANTHROPIC_BASE_URL || process.env.EMBEDDING_API_URL)
    throw new Error("Remove endpoint overrides.");
  if (rehearsal && stage !== "pilot") throw new Error("The scripted exercise is pilot-only.");
  // A local SDK configuration must not log private payloads or switch credentials.
  delete process.env.ANTHROPIC_LOG;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  if (!live) delete process.env.ANTHROPIC_API_KEY;

  mkdirSync(plans,{recursive:true,mode:0o700});
  const attempt = randomUUID();
  const out = join(root, action + "-" + attempt);
  mkdirSync(out,{mode:0o700});
  console.log(JSON.stringify({action,stage,live,out}));
  await withDisposablePostgres(out,async ({book,env,version}) => {
    const fixture = loadBook(book);
    const lock = live ? await claimApproval(plans,approval,stage,usd,fixture,maxCaseUsd) : freeze(stage,usd,fixture,attempt,maxCaseUsd);
    const sha = digest(serialize(lock));
    if (action === "plan") {
      save(join(plans,sha + ".json"),lock);
      console.log(JSON.stringify({sha,stage,cases:lock.ids.length,turns:lock.turns,judgeCalls:lock.judgeCalls,
        documentCases:lock.documentCases,model:lock.model,budgetUsd:lock.budgetUsd,
        maxCaseUsd:lock.thresholds.maxCaseUsd,caseHash:lock.caseHash}));
      return;
    }

    const script = rehearsal ? scriptedProvider() : undefined;
    Object.assign(process.env,{DATABASE_URL:env.DATABASE_URL, AGENT_MODEL:lock.model, EVAL_JUDGE_MODEL:lock.judgeModel,
      AUTH_MODE:"none", MAX_TOOL_ITERATIONS:"8", TASK_BUDGET_TOKENS:"64000",
      ANTHROPIC_MAX_RETRIES:"2", ANTHROPIC_TIMEOUT_MS:"60000", AGENT_TURN_TIMEOUT_MS:"120000"});
    if (rehearsal) process.env.ANTHROPIC_API_KEY = "offline-scripted-only";
    save(join(out,"run.json"),{live,version,sha,lock});
    const summary = await executeEvaluation(plan,fixture,out,lock.runId,true,script?.respond);
    const gatesPassed = summary.complete && summary.gates.length === lock.repetitions &&
      summary.gates.every(g => g.passed);
    const hashes = [];
    for (let i=1;i<=summary.gates.length;i++) {
      const raw = readFileSync(join(out,"private",lock.runId,"run-" + i + ".json"));
      const report = JSON.parse(raw);
      const m = report.metadata;
      if (m.goldenSetHash !== lock.caseHash || m.seedHash !== lock.seedHash ||
          m.runId !== lock.runId || m.repetition !== i || m.judgeModel !== lock.judgeModel ||
          report.model !== lock.model || m.agentVersion !== lock.agentVersion || m.evaluatorVersion !== lock.evaluatorVersion ||
          JSON.stringify(report.results.map(r=>r.id)) !== JSON.stringify(lock.ids))
        throw new Error("Report binding failed.");
      hashes.push(digest(raw));
    }
    const result = { stage,live,complete:summary.complete,gatesPassed,reportDigests:hashes,
      simulation:script?.counts, estimatedSpendUsd:live ? summary.budget.spentUsd : 0 };
    save(join(out,"result.json"),result);
    console.log(JSON.stringify(result));
    if (rehearsal) {
      if (!summary.complete || gatesPassed || script.counts.judged !== lock.judgeCalls ||
          script.counts.reviewCalls !== 1 || script.counts.tablesSeen !== 1 ||
          script.counts.streamed !== lock.turns + 1) throw new Error("Scripted negative control failed.");
    } else if (!gatesPassed) process.exitCode = 1;
  });
}
run().catch(error => {
  // Don't print prompt data, private records or raw provider error bodies.
  const msg = error instanceof Error ? error.message : "";
  const safe = /^(Use check-access|Provider check|Execution requires|Approval binding|Budget, stage|Invalid plan|Choose pilot|Supply a positive|Remove endpoint|Scripted negative|Report binding|The scripted|Set PG_BIN|Expected PostgreSQL|Evaluation interrupted|Pilot selection)/;
  console.error(safe.test(msg) ? msg : error?.code === "EEXIST" ? "Plan already started or output exists."
    : "Phase 8 stopped. Check command, fingerprints, private checkpoints and meter before any new approval.");
  process.exitCode = 2;
});
