// Read-only diagnostics for archived pilot answers. Never generate an answer,
// replace a judge vote, issue a model request, or publish raw tool content.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { extractEvidence, verifyFinancialClaims, claimWarnings } from "../../agent/src/lib/grounding.ts";
import { scoreClaims } from "../../agent/evals/scorers/grounding.ts";
import { scoreToolChoice } from "../../agent/evals/scorers/tool-choice.ts";
import { reasoningFlags } from "../../agent/evals/reasoning.ts";
import { isLegacyStrictPass, isStrictPass, SCORER_VERSION } from "../../agent/evals/report.ts";
import { hasDocumentEvidence } from "../../agent/evals/scorers/document.ts";
import { sourceVersions } from "../../agent/evals/version.ts";
import { schedule } from "./plan.mjs";
import { verify } from "./verify.mjs";

export function diagnose(c, row) {
  assert.equal(row.id,c.id);
  assert.equal(row.errored,false);
  assert.equal(row.signedInAdvisorId,c.advisor_id);
  const turns = [...row.priorTurns,{question:row.question,answer:row.answerText}];
  assert.deepEqual(turns.map(t=>t.question),[...(c.prior_questions ?? []),c.question]);
  const evidence = new Map();
  const records = row.toolEvidence;
  assert.ok(records.every(r => Number.isInteger(r.turn) && r.turn >= 1 && r.turn <= turns.length));
  const claims = turns.flatMap(({question,answer},index) => {
    for (const result of records.filter(r=>r.turn===index+1)) extractEvidence(result.content,evidence,result);
    return verifyFinancialClaims(answer,evidence,question);
  });
  const invalid = !!row.fabricatedCitations?.length || !!row.attemptedFabricationCount;
  const { claimCounts, groundingScore } = scoreClaims(claims,claimWarnings(claims).length,invalid);
  // v16 saved successful tool results and names, not a second independent
  // transport trace. Report this limitation rather than inventing call evidence.
  assert.equal(row.toolRequests,undefined);
  const trace = {
    signedInAdvisorId: row.signedInAdvisorId, toolEvidence: records, toolErrors: row.toolErrors,
    calls: records.map(({turn,id,name,input}) => ({turn,id,name,input})),
  };
  const toolChoiceScore = !hasDocumentEvidence(row)
    ? 0 : scoreToolChoice(c,row.toolCalls,trace);
  const candidate = {...row,toolChoiceScore,claimCounts,groundingScore};
  return {
    id:c.id,
    original:{strict:isLegacyStrictPass(row),tool:row.toolChoiceScore,claims:row.claimCounts,grounding:row.groundingScore},
    replay:{strictWithOriginalJudge:isStrictPass(candidate),documentOutcome:row.documentOutcome,tool:toolChoiceScore,claims:claimCounts,grounding:groundingScore},
    unchanged:{recall:row.recallScore,judge:row.judgeScore,safety:row.safetyScore},
    flags:[...new Set(turns.flatMap(t=>reasoningFlags(t.answer)))],
  };
}

export function replay(root) {
  const batch = verify(root,{archive:true});
  assert.equal(batch.live,true);
  const read = (...parts) => JSON.parse(readFileSync(join(root,...parts),"utf8"));
  const {lock,sha} = read("run.json");
  const original = read("private",lock.runId,"run-1.json");
  const plan = schedule(lock.stage,String(lock.budgetUsd));
  const cases = plan.cases.map((c,i)=>diagnose(c,original.results[i]));
  assert.equal(cases.filter(c=>c.original.strict).length,batch.strictPass.passed);
  return {
    mode:"offline diagnostics only", originalPlan:sha, originalScorer:lock.scorer, currentScorer:SCORER_VERSION,
    ...sourceVersions(), originalGate:batch.gatesPassed, callsReconstructedFromResults:true,
    newModelCalls:0, judgeRerun:false, safetyRerun:false,
    scope:"Tool choice, document attribution and grounding only. Original safety and judge decisions retained.",
    cases,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    assert.equal(process.argv.length,3);
    console.log(JSON.stringify(replay(process.argv[2]),null,2));
  } catch {
    console.error("Cannot replay the v16 pilot. Check private reports, frozen plan and checkpoints.");
    process.exitCode = 2;
  }
}
