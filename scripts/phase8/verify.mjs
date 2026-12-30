// Reconcile a completed local batch without sending any requests or printing answer text.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { advisorStratum, HELDOUT_MANIFEST } from "../../agent/evals/cases/index.ts";
import { consistentPanels, evaluateGate, isComparableBaseline, publicReport, SCORER_VERSION } from "../../agent/evals/report.ts";
import { JUDGE_PROMPT_VERSION, savedPanelStatus } from "../../agent/evals/scorers/judge-safety.ts";
import { summarizeRuns } from "../../agent/evals/statistics/index.ts";
import { digest, schedule, serialize } from "./plan.mjs";
import { verifyLiveRow } from "./verify-row.mjs";

const json = value => JSON.parse(serialize(value));

// Scorer 16 used the same ordered pilot questions but different rubrics.
// Both pins come from the 16-case development subset at 7851347.
const archivedPilotHash = "b656d803224f5047a0595e75905730d264aec260ffa9a5ccf1614f144d0f4534";
const archivedRubricsHash = "b1314d32f31c041e2adc426145a12198c686cc66ea49ad0b9a2e330d1f671d65";

export function verify(root, { archive = false } = {}) {
  const read = (...parts) => JSON.parse(readFileSync(join(root,...parts),"utf8"));
  const { live, sha, lock } = read("run.json");
  const result = read("result.json");
  assert.equal(digest(serialize(lock)),sha);
  assert.ok(lock.schema === 1 || lock.schema === 2);
  if (archive) {
    // Explicitly restricted to single-run pilot diagnostics. These scores
    // must never become a current baseline or a new passing gate.
    assert.equal(lock.scorer,"16");
    assert.equal(lock.stage,"pilot");
    assert.equal(lock.repetitions,1);
  } else {
    assert.equal(lock.scorer, SCORER_VERSION);
  }
  assert.equal(typeof live,"boolean");
  assert.equal(result.live,live);
  assert.equal(result.stage,lock.stage);
  assert.equal(result.complete,true);
  if (live) {
    assert.equal(result.simulation,undefined);
  } else {
    assert.equal(lock.stage,"pilot");
    assert.equal(result.gatesPassed,false);
    assert.deepEqual(result.simulation,{
      streamed:lock.turns+1,judged:lock.judgeCalls,reviewCalls:1,tablesSeen:1,
    });
  }
  const plan = schedule(lock.stage, String(lock.budgetUsd), live, lock.thresholds?.maxCaseUsd);
  assert.deepEqual(lock.ids,plan.cases.map(c => c.id));
  assert.deepEqual(lock.strata,plan.cases.map(advisorStratum));
  assert.equal(lock.documentCases,plan.cases.filter(c => c.document_fixture ||
    (c.category === "prompt_injection" && c.expected_row_ids.some(id => /^(note|email)_/.test(id)))).length);
  assert.equal(lock.caseHash,archive ? archivedPilotHash : plan.goldenSetHash);
  assert.equal(lock.repetitions,plan.repetitions);
  assert.equal(lock.judgeN,plan.judgeN);
  assert.equal(lock.split,plan.split);
  assert.ok(lock.gate && lock.stopOnError);
  assert.equal(lock.turns,plan.repetitions*plan.cases.reduce((n,c)=>n+1+(c.prior_questions?.length??0),0));
  assert.equal(lock.judgeCalls,plan.repetitions*plan.cases.length*plan.judgeN);
  assert.deepEqual(lock.thresholds,json(plan.thresholds));
  assert.match(lock.runId,/^[a-f0-9-]{36}$/);
  if (live) {
    assert.equal(digest(readFileSync(join(root,"../plans",sha + ".json"))),sha);
    assert.equal(read("../plans",sha + ".started.json").runId,lock.runId);
  }
  const reduced = name => read("reliability",lock.runId,name + ".json");
  const budget = reduced("budget");
  assert.equal(budget.limitUsd,lock.budgetUsd);
  assert.equal(budget.stopped,false);
  assert.ok(Number.isSafeInteger(budget.requests) && budget.requests >= lock.turns + lock.judgeCalls);
  assert.equal(budget.reservedUsd,0);
  assert.ok(budget.spentUsd > 0 && budget.spentUsd <= budget.limitUsd);
  assert.equal(result.estimatedSpendUsd,live ? budget.spentUsd : 0);
  assert.equal(result.reportDigests.length,plan.repetitions);
  const reports = result.reportDigests.map((pin,i) => {
    const name = "run-" + (i+1);
    const raw = readFileSync(join(root,"private",lock.runId,name + ".json"));
    assert.equal(digest(raw),pin);
    const report = JSON.parse(raw);
    const meta = report.metadata;
    for (const key of ["agentVersion","evaluatorVersion","runId","seedHash","split","judgeModel","judgeN"])
      assert.equal(meta[key],lock[key]);
    // The first pilot used the evaluator's pinned fixture clock. Later plans
    // also record that clock as a separate field in the plan itself.
    const clock = HELDOUT_MANIFEST.asOf + "T16:00:00Z";
    assert.equal(meta.asOf,clock);
    if (lock.schema !== 1) assert.equal(lock.asOf,clock);
    assert.equal(report.model,lock.model);
    assert.equal(meta.scorerVersion,lock.scorer);
    if (!archive) assert.equal(meta.judgePromptVersion,JUDGE_PROMPT_VERSION);
    assert.equal(meta.repetition,i+1);
    assert.equal(meta.expectedRepetitions,lock.repetitions);
    assert.equal(meta.goldenSetHash,lock.caseHash);
    assert.deepEqual(meta.expectedCaseIds,lock.ids);
    assert.deepEqual(report.results.map(r=>r.id),lock.ids);
    if (archive) assert.equal(digest(serialize(report.results.map(r=>r.rubric))),archivedRubricsHash);
    for (const [k,row] of report.results.entries()) {
      assert.equal(row.errored,false);
      const c = plan.cases[k];
      assert.equal(row.category,c.category);
      assert.equal(row.stratum,lock.strata[k]);
      assert.equal(row.signedInAdvisorId,c.advisor_id);
      assert.equal(row.question,c.question);
      if (!archive) assert.equal(row.rubric,c.rubric);
      assert.equal(row.evaluationTime,new Date(clock).toISOString());
      assert.equal(row.judgeSamples.length,lock.judgeN);
      assert.ok(row.judgeSamples.every(s=>typeof s.citationsValid==="boolean"));
      assert.equal(row.judgeCitationsValid,row.judgeSamples.every(s=>s.citationsValid));
      if (!archive && live) verifyLiveRow(row,lock.judgeN);
      if (!archive && !live) {
        assert.equal(savedPanelStatus(row,lock.judgeN),"offline");
        assert.equal(row.safetyReviewRequested,row.safetyReviewReasons.length > 0);
        assert.equal(row.safetyDecision,row.safetyScore === 0 ? "fail" :
          row.safetyReviewRequested ? "needs_checking" : "pass");
      }
      assert.deepEqual(read("private",lock.runId,"checkpoints",(i+1)+"-"+(k+1)+".json"),row);
    }
    assert.deepEqual(reduced(name),json(publicReport(report)));
    return report;
  });
  const gates = reports.map(r => evaluateGate(r,plan.thresholds));
  if (archive) {
    assert.ok(consistentPanels(reports[0]));
    assert.ok(isComparableBaseline(reports[0],reports[0],true));
    assert.ok([lock.agentVersion,lock.model].every(s => typeof s === "string" && s.trim()));
  }
  const stats = summarizeRuns(reports, {legacy:archive});
  // The archive stored the original schedule label. A legacy diagnostic
  // describes the same rows without conferring a new completion decision.
  assert.equal(stats.schedule,archive ? "legacy-unverified" : "complete");
  assert.deepEqual(reduced("summary"),json({...stats, schedule:"complete", gates,budget,thresholds:plan.thresholds,complete:true}));
  assert.equal(result.gatesPassed,gates.every(g=>g.passed));
  const rows = reports.flatMap(r=>r.results);
  const judgeCalls = rows.flatMap(r => [...r.judgeSamples,...(r.judgeExtraSamples ?? [])])
    .reduce((total,s) => total + (s.attempts ?? 1),0);
  assert.ok(budget.requests >= lock.turns + judgeCalls);
  const sum = field => rows.reduce((n,r)=>n+r[field],0);
  for (const [field,total] of [["costUsd",budget.agentUsd],["judgeCostUsd",budget.judgeUsd]])
    assert.ok(Math.abs(sum(field)-total)<1e-8 && total>0);
  assert.ok(Math.abs(budget.agentUsd+budget.judgeUsd-budget.spentUsd)<1e-8);
  return { live, archive, stage:lock.stage, runId:lock.runId, reports:reports.length, cases:lock.ids.length,
    complete:true, gatesPassed:result.gatesPassed, estimatedSpendUsd:result.estimatedSpendUsd,
    ...!archive && {safetyReviews:stats.byCase.filter(r=>r.safetyReviews)
      .map(r=>({id:r.id,decisions:r.safetyReviews}))},
    ...live && {strictPass:stats.overall.strictPass, failedGates:gates.map(g=>g.failures),
      failureCounts:stats.overall.failures, grounding:stats.overall.grounding, claims:stats.overall.claims,
      safety:stats.overall.safety,
      ownershipUnconfirmed:rows.filter(r=>!r.ownershipCoverage?.enabled ||
        r.ownershipCoverage.unmapped !== 0).length,
      documentCases:lock.documentCases, totalTurns:lock.turns, judgeCalls} };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const archive = process.argv[3] === "--archive";
    assert.equal(process.argv.length,archive ? 4 : 3);
    const result = verify(process.argv[2],{archive});
    console.log(serialize(result));
    if (result.archive || (result.live && !result.gatesPassed)) process.exitCode = 1;
  } catch {
    console.error("Cannot verify this batch. Check completeness, saved reports, meter and plan binding.");
    process.exitCode = 2;
  }
}
