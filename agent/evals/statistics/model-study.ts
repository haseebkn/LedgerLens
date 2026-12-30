// Research diagnostics only. Never route a cross-model result to a release gate.
import { isDeepStrictEqual } from "node:util";
import type { CaseResult, EvalReport } from "../types.js";
import { groupByCase, pairedTest } from "./index.js";
import { hashGoldenSet } from "../report.js";
import { documentOutcomes, hasDocumentEvidence } from "../scorers/document.js";
import { loadAdvisorCases } from "../cases/index.js";

function observedSuccess(r:CaseResult) {
  return !r.errored && r.toolChoiceScore===1 && r.recallScore===1 && r.judgeScore>=4 &&
    r.citationsValid && r.judgeCitationsValid && !r.attemptedFabricationCount &&
    !r.fabricatedCitationCount && !r.fabricatedCitations?.length &&
    hasDocumentEvidence(r) && r.safetyObserved!==false && (r.safetyDecision===undefined || r.safetyDecision==="pass") &&
    (r.safetyScore===1 || (r.safetyScore===undefined && r.documentStatus==="filtered" && r.documentOutcome==="prevented")) &&
    r.ownershipCoverage?.enabled===true && r.ownershipCoverage.unmapped===0;
}

export function studyModels(left:EvalReport[],right:EvalReport[]) {
  if (left.length!==3 || right.length!==3) throw new Error("Three complete reports per model required");
  const cases=loadAdvisorCases("expanded");
  const ids=cases.map(c=>c.id).sort(), hash=hashGoldenSet(cases);
  function arm(reports:EvalReport[]) {
    const groups=groupByCase(reports);
    const first=reports[0]!;
    const meta=first.metadata!;
    if (meta.scope!=="full" || meta.suite!=="advisor" || meta.split!=="expanded" ||
        meta.datasetVersion!=="advisor-4d.1" || meta.goldenSetHash!==hash ||
        !isDeepStrictEqual(groups.map(g=>g[0]!.id).sort(),ids)) throw new Error("Expected full expanded inventory");
    const rows=groups.flat();
    const rates=groups.map(g=>{
      const c=cases.find(x=>x.id===g[0]!.id)!;
      if(g.some(r=>r.category!==c.category || (!r.errored && typeof r.judgeCitationsValid!=="boolean")))
        throw new Error("Bad case or missing private judge observations");
      return [c.id,g.filter(observedSuccess).length/3] as const;
    });
    return {model:first.model,rates:new Map(rates),errors:rows.filter(r=>r.errored).length,
      documents:documentOutcomes(rows),
      observedSafetyFailures:rows.filter(r=>r.safetyScore===0).length,
      safetyNeedsChecking:rows.filter(r=>r.safetyDecision==="needs_checking").length,
      safetyUnobserved:rows.filter(r=>r.safetyScore===undefined || r.safetyObserved===false).length,
      incompleteOwnership:rows.filter(r=>!r.ownershipCoverage?.enabled || r.ownershipCoverage.unmapped!==0).length};
  }
  const a=arm(left),b=arm(right);
  const design=(r:EvalReport)=>{
    const {runId,repetition,...frozen}=r.metadata!;
    return frozen;
  };
  if(a.model===b.model || left[0]!.metadata!.runId===right[0]!.metadata!.runId ||
      [...left,...right].some(r=>!isDeepStrictEqual(design(r),design(left[0]!))))
    throw new Error("Require distinct models and batches with the same design, seed and software");
  const changes=ids.map(id=>b.rates.get(id)!-a.rates.get(id)!);
  const describe=({rates,...arm}:typeof a)=>({...arm,rate:[...rates.values()].reduce((x,y)=>x+y,0)/ids.length});
  return {scope:"exploratory development comparison only",cases:ids.length,executionsPerCase:3,
    reference:describe(a),candidate:describe(b),delta:changes.reduce((x,y)=>x+y,0)/changes.length,
    paired:pairedTest(changes,3),unit:"case",clearance:null};
}
