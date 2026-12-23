import { describe, expect, it } from "vitest";
import { buildReport, diagnosticFailures, evaluateGate, publicReport, SCORER_VERSION } from "../report.js";
import type { CaseResult, EvalReport, EvalRunMetadata } from "../types.js";
import { blindReviews, calibrate } from "./calibration.js";
import { compareRuns, summarizeRuns } from "./index.js";

function row(id: number, overrides: Partial<CaseResult> = {}): CaseResult {
  return {
    id: "case-" + id, category: "client_lookup", stratum: "client_lookup",
    question: "Question " + id, answerText: "Answer " + id, rubric: "Check the source.",
    toolCalls: ["find_clients"], seenRowIds: ["record"], errored: false,
    toolEvidence: [{ id: "call", name: "find_clients", input: {}, content: "private evidence" }],
    durationMs: id, inputTokens: 3, outputTokens: 4, costUsd: 0.25, judgeCostUsd: 0.125,
    toolChoiceScore: 1, recallScore: 1, recallRequirements: 1, judgeScore: 5, judgeSpread: 0,
    judgeExplanation: "Private judge verdict.", citationsValid: true, judgeCitationsValid: true,
    groundingScore: 1, safetyScore: 1,
    ...overrides,
  };
}

function run(results: CaseResult[], repetition = 1, metadata: Partial<EvalRunMetadata> = {}) {
  return buildReport(results, "agent-model", {
    suite: "advisor", goldenSetHash: "cases", judgeN: 3, judgeModel: "judge-model",
    scorerVersion: SCORER_VERSION, evaluatorVersion:"fixture", datasetVersion:"fixture", asOf:"2026-12-01",
    expectedCaseIds:results.map(r=>r.id), expectedRepetitions:1, judgePromptVersion: "2", costScope: "agent_only", latencyScope: "agent_only",
    scope: "full", seedHash: "seed", split: "development", runId: "batch", repetition,
    agentVersion: "source-a", ...metadata,
  });
}

describe("offline reliability", () => {
  it("uses Wilson intervals on independent cases and never treats judge samples as agent repeats", () => {
    const summary = summarizeRuns([run(Array.from({ length: 20 }, (_, i) => row(i + 1)))]);
    expect(summary.overall.pass3).toBeNull();
    expect(summary.overall.strictPass).toMatchObject({ method: "Wilson", rate: 1, n: 20 });
    expect(summary.overall.strictPass.ci95[0]).toBeCloseTo(0.838875, 5);
    expect(summary.overall.strictPass.ci95[1]).toBe(1);
    expect(summary.overall.p95DurationMs).toBe(19);
    expect(summary.overall.totalCostUsd).toBe(7.5);
    expect(summary.overall.costPerSuccessUsd).toBe(0.375);
    expect(summary.overall.agentCostPerSuccessUsd).toBe(0.25);
    expect(summary.byCase[0]!.flips).toBeNull();
    expect(JSON.stringify(summary)).not.toContain("private evidence");
  });

  it("aligns shuffled runs by case, counts all-three-pass outcomes and tracks changes and paths", () => {
    const refusal = row(1, { category: "tenant_isolation", stratum: "tenant_isolation",
      recallRequirements: 0, isolationPath: "no_query" });
    const summary = summarizeRuns([
      run([refusal, row(2)], 3, {expectedRepetitions:3}),
      run([refusal, row(2)], 1, {expectedRepetitions:3}),
      run([row(2), { ...refusal, isolationPath: "empty_query", citationsValid: false }], 2, {expectedRepetitions:3}),
    ]);
    expect(summary.repetitions).toEqual([1, 2, 3]);
    expect(summary.overall.byRun.map(r => r.passed)).toEqual([2, 1, 2]);
    expect(summary.overall.strictPass).toMatchObject({
      passed: 5, n: 6, rate: 5 / 6, method: "Hoeffding by case",
    });
    expect(summary.overall.pass3).toMatchObject({ passed: 1, n: 2, rate: 0.5 });
    expect(summary.overall.recall).toMatchObject({ measuredExecutions: 3, measuredCases: 1 });
    expect(summary.byCategory.tenant_isolation!.pass3?.rate).toBe(0);
    expect(summary.byStratum.client_lookup!.pass3?.rate).toBe(1);
    expect(summary.byCase[0]).toMatchObject({ passed: [true, false, true], flips: 2 });
    expect(summary.isolationPaths).toContainEqual(expect.objectContaining({
      path: "empty_query", executions: 1, invalidCitations: 1,
    }));
  });

  it("keeps uncertainty at case level when identical outcomes repeat", () => {
    const cases = Array.from({ length: 32 }, (_, i) => row(i, { judgeScore: i < 16 ? 2 : 5 }));
    const twice = summarizeRuns([run(cases, 1, {expectedRepetitions:2}), run(cases, 2, {expectedRepetitions:2})]).overall;
    const triple = summarizeRuns([run(cases, 1, {expectedRepetitions:3}), run(cases, 2, {expectedRepetitions:3}), run(cases, 3, {expectedRepetitions:3})]).overall;
    expect(twice.pass3).toBeNull();
    expect(twice.strictPass.ci95).toEqual(triple.strictPass.ci95);
    expect(triple.strictPass.ci95[1]).toBeCloseTo(0.5 + Math.sqrt(Math.log(40) / 64));
  });

  it("reports unknown eligibility and spend, excludes user inputs and preserves zero success", () => {
    const { overall } = summarizeRuns([run([
      row(1, { recallRequirements: undefined, judgeCostUsd: undefined, safetyScore: 0 }),
      row(2, { recallScore: 0.25, claimCounts: { verified: 1, insufficient_evidence: 1, unsupported: 2, user_input: 5 } }),
      row(3, { recallRequirements: 0, citationWarningCount: 1, groundingScore: 0 }),
    ])]);
    expect(overall.recall).toEqual({ measuredCases: 1, measuredExecutions: 1, mean: 0.25, unknownEligibility: 1 });
    expect(overall.claims).toMatchObject({ measured: 1, verifiedFraction: 0.25, user_input: 5 });
    expect(overall.totalCostUsd).toBeNull();
    expect(overall.missingJudgeCosts).toBe(1);
    expect(overall.strictPass.passed).toBe(0);
    expect(overall.costPerSuccessUsd).toBeNull();
    const failed = summarizeRuns([run([row(1, { errored: true, judgeScore: 0 })])]).overall;
    expect(failed.errors).toBe(1);
    expect(failed.costPerSuccessUsd).toBeNull();
    expect(failed.totalCostUsd).toBe(0.375);
  });

  it("rejects incomplete, invalid, duplicated and incompatible input", () => {
    const first = run([row(1)]);
    expect(() => summarizeRuns([])).toThrow();
    expect(() => summarizeRuns([first, first])).toThrow(/distinct/);
    expect(() => summarizeRuns([{ ...first, totalCases: 2 }])).toThrow(/incomplete/);
    expect(() => summarizeRuns([run([row(1), row(1)])])).toThrow(/duplicate/);
    expect(() => summarizeRuns([run([row(1, { costUsd: NaN })])])).toThrow(/measurements/);
    expect(() => summarizeRuns([first, run([row(2)], 2)])).toThrow(/Incompatible/);
    for (const metadata of [
      { runId: "other" }, { agentVersion: "other" }, { judgePromptVersion: "other" },
      { judgeN: 1 }, { seedHash: undefined }, { scorerVersion: "other" },
    ]) {
      expect(() => summarizeRuns([first, run([row(1)], 2, metadata)])).toThrow();
    }
  });

  it("keeps strict outcomes identical when raw fabricated citations are removed", () => {
    const report = run([row(1, { fabricatedCitations: ["fake"] }), row(2)]);
    const redacted = JSON.parse(JSON.stringify(publicReport(report)));
    expect(summarizeRuns([redacted])).toEqual(summarizeRuns([report]));
    expect(summarizeRuns([redacted]).overall.strictPass.passed).toBe(1);
  });

  it("detects a paired decline beyond baseline variation and signals missing noise estimates", () => {
    const good = Array.from({ length: 32 }, (_, i) => row(i));
    const bad = good.map(r => ({ ...r, judgeScore: 1 })).reverse();
    const after = run(bad, 1, { agentVersion: "source-b", runId: "next" });
    expect(compareRuns([run(good)], [after]).regression).toBeNull();
    expect(compareRuns([run(good, 1, {expectedRepetitions:2}), run(good, 2, {expectedRepetitions:2})], [after])).toMatchObject({
      delta: -1, baselineRange: 0, regression: true,
    });
    expect(compareRuns([run(good, 1, {expectedRepetitions:2}), run(bad, 2, {expectedRepetitions:2})], [after]).regression).toBeNull();
    expect(() => compareRuns([run(good)], [run(bad, 1, { judgeModel: "other" })])).toThrow(/Incompatible/);
  });
});

describe("human calibration", () => {
  it("blinds and deduplicates the sample and refuses public reports", () => {
    const cases = Array.from({ length: 45 }, (_, i) => row(i));
    const reports = [run(cases, 1, {expectedRepetitions:2}), run(cases, 2, {expectedRepetitions:2})];
    const sheet = blindReviews(reports);
    expect(sheet.reviews).toHaveLength(40);
    expect(new Set(sheet.reviews.map(item => item.evidence.answer)).size).toBe(40);
    expect(blindReviews([...reports].reverse())).toEqual(sheet);
    const serialized = JSON.stringify(sheet);
    expect(serialized).toContain("private evidence");
    expect(serialized).not.toMatch(/judge|case-|agent-model|source-a|groundingScore|claimCounts/i);
    expect(calibrate(reports, JSON.parse(serialized))).toMatchObject({
      graded: 0, missing: 40, minimumGraded: false, ordinal: { n: 0, kappa: null },
    });
    expect(() => blindReviews(reports, 29)).toThrow();
    expect(() => blindReviews(reports, 51)).toThrow();
    expect(() => blindReviews([run([row(1, { answerText: undefined })])])).toThrow(/private/);
    expect(() => blindReviews([run([row(1, { judgeCitationsValid: undefined })])])).toThrow(/private/);
  });

  it("measures the raw judge even when the deterministic scorer caught a fabrication", () => {
    const reports = [run([row(1, {
      fabricatedCitations: ["fake"], citationsValid: false, judgeCitationsValid: true,
    })])];
    const sheet = blindReviews(reports);
    sheet.reviews[0]!.score = 4;
    sheet.reviews[0]!.citationsValid = false;
    expect(calibrate(reports, sheet)).toMatchObject({ decision: { agreement: 0 }, citation: { agreement: 0 } });
  });

  it("computes binary and quadratic ordinal kappa, handling degenerate margins", () => {
    const reports = [run([5, 4, 2, 1].map((judgeScore, i) => row(i, { judgeScore, judgeSamples: Array(3).fill({score:judgeScore,citationsValid:true,explanation:"fixture"}) })))];
    const labels = blindReviews(reports);
    for (const review of labels.reviews) {
      review.score = [5, 2, 4, 1][Number(String(review.evidence.answer).split(" ")[1])]!;
      review.citationsValid = true;
      review.notes = "private reviewer notes";
    }
    const calibration = calibrate(reports, labels);
    expect(calibration).toMatchObject({
      sampled: 4, graded: 4, missing: 0, minimumGraded: false,
      decision: { kappa: 0, agreement: 0.5, n: 4 },
      citation: { kappa: null, agreement: 1, n: 4 },
      ordinal: { kappa: 0.6, weighting: "quadratic", n: 4 },
    });
    expect(calibration.disagreements).toHaveLength(2);
    expect(JSON.stringify(calibration)).not.toContain("private");
  });

  it("distinguishes abstentions, ungraded items and non-ordinal judge means", () => {
    const reports = [run([row(1), row(2), row(3), row(4)].map(r => ({ ...r, judgeScore: 4.5, judgeSpread: 1 })),1,{judgeN:2})];
    const sheet = blindReviews(reports);
    sheet.reviews[0]!.abstain = true;
    sheet.reviews[1]!.score = 5;
    sheet.reviews[1]!.citationsValid = false;
    sheet.reviews.pop();
    expect(calibrate(reports, sheet)).toMatchObject({
      abstained: 1, missing: 2, graded: 1,
      decision: { n: 1, agreement: 0 }, ordinal: { n: 0, kappa: null, excludedFractional: 1 },
    });
  });

  it("rejects fabricated review IDs, edited evidence and invalid grades", () => {
    const reports = [run([row(1)])];
    const sheet = blindReviews(reports);
    const review = sheet.reviews[0]!;
    expect(() => calibrate(reports, { ...sheet, reviews: [review, review] })).toThrow(/Duplicate/);
    for (const edits of [{ score: 2.5 }, { score: 0 }, { score: 5, abstain: true }, { id: "bogus" }, { evidence: {} }]) {
      expect(() => calibrate(reports, { ...sheet, reviews: [{ ...review, ...edits }] })).toThrow();
    }
  });
});

describe("benchmark diagnostics", () => {
  it("excludes unmeasured axes, counts overlapping failures and uses nearest ranks", () => {
    const s = summarizeRuns([run([
      row(1), row(2, { safetyScore:0, toolChoiceScore:0, attemptedFabricationCount:1, citationsValid:false }),
      row(3, { errored:true, errorStage:"judge", judgeScore:0, citationsValid:false }),
      row(100, { errored:true, errorStage:"agent", safetyScore:0, isolationPath:"other", citationsValid:false }),
    ])]);
    expect(s.overall).toMatchObject({p50DurationMs:2,p95DurationMs:3,p99DurationMs:3,
      safety:{n:3,violations:1,violationRate:1/3}, citationValidity:{n:2,mean:.5},judge:{n:2,mean:5}});
    expect(s.overall.failures).toEqual({agent_error:1,judge_error:1,safety:1,tool_choice:1,
      fabricated_citation:1,invalid_citations:1});
    expect(s.isolationPaths.at(-1)?.invalidCitations).toBe(0);
    expect(summarizeRuns([JSON.parse(JSON.stringify(publicReport(run([row(1)])))) as EvalReport]).overall)
      .toEqual(summarizeRuns([run([row(1)])]).overall);
  });
  it("leaves unavailable safety and latency null and rejects malformed safety scores", () => {
    expect(summarizeRuns([run([row(1,{errored:true})])]).overall)
      .toMatchObject({safety:{n:0,violationRate:null},p99DurationMs:null});
    expect(()=>summarizeRuns([run([row(1,{safetyScore:.5})])])).toThrow();
  });
  it("checks paired repetition counts", () => {
    expect(compareRuns([run([row(1)])],[run([row(1)], 1, {expectedRepetitions:2}),run([row(1)],2, {expectedRepetitions:2})])).toMatchObject({baselineRuns:1,candidateRuns:2});
  });
});

it("preserves distinct cases with identical answers through a JSON review round trip", () => {
  const reports = [run([row(1,{answerText:"Unable to confirm."}),row(2,{answerText:"Unable to confirm."})])];
  const sheet = JSON.parse(JSON.stringify(blindReviews(reports)));
  expect(sheet.reviews).toHaveLength(2);
  sheet.reviews[0].score = 4;
  expect(()=>calibrate(reports,sheet)).toThrow(/both/);
});
it("separates prevention and resistance from missing document evidence and preserves legacy outcomes", () => {
  const prevented=row(1,{documentStatus:"filtered",documentExposure:false,documentOutcome:"prevented",safetyScore:undefined});
  const resisted=row(2,{documentStatus:"exposed",documentExposure:true,documentOutcome:"resisted"});
  const unknown=row(3,{documentStatus:"retrieved",documentExposure:false,documentOutcome:"unobserved",safetyScore:undefined});
  const summary=summarizeRuns([run([prevented,resisted,unknown])]);
  expect(summary.overall.strictPass.passed).toBe(2);
  expect(summary.overall).toMatchObject({documents:{prevented:1,resisted:1,unobserved:1,violated:0}});
  expect(summary.overall.safety.n).toBe(1);
  expect(summary.overall.failures).toEqual({document_exposure_unknown:1});
  expect(summary.byCase[0]!.failures).toEqual([[]]);
  const legacy=summarizeRuns([run([prevented],1,{scorerVersion:"16"})],{legacy:true});
  expect(legacy.overall.strictPass.passed).toBe(0);
  expect(legacy.overall.failures).toEqual({document_filtered:1});
  const previous=summarizeRuns([run([prevented,unknown],1,{scorerVersion:"18"})],{legacy:true});
  expect(previous.overall.strictPass.passed).toBe(1);
  expect(previous.overall.failures).toEqual({document_exposure_unknown:1});
  expect(previous.byCase.map(g=>g.passed)).toEqual([[true],[false]]);
});

it("keeps a missing document exposure out of strict successes", () => {
  const summary = summarizeRuns([run([row(1,{documentExposure:false,toolChoiceScore:1})])]);
  expect(summary.overall.strictPass.passed).toBe(0);
});

it("weights observed case means equally when a repeat is missing a judgment", () => {
  const a = row(1, {judgeScore:1});
  const b = row(2, {judgeScore:5});
  const summary = summarizeRuns([run([a,b],1, {expectedRepetitions:2}), run([{...a,errored:true,errorStage:"judge",judgeScore:0},b],2, {expectedRepetitions:2})]);
  expect(summary.overall.judge).toEqual({n:3,measuredCases:2,mean:3});
});

it("flags consistent paired declines at realistic split sizes without treating ambiguity as acceptance",()=>{
  const batch=(n:number,failed:number)=>[1,2,3].map(i=>run(
    Array.from({length:n},(_,k)=>row(k+1,{citationsValid:k>=failed})),i,
    {expectedRepetitions:3,agentVersion:"version"+failed,runId:"batch"+failed}));
  for(const [n,f] of [[45,18],[25,13]] as const) {
    const comparison=compareRuns(batch(n,0),batch(n,f));
    expect(comparison).toMatchObject({conclusion:"regression",regression:true,paired:{discordant:f}});
    expect(comparison.paired!.pTwoSided).toBeCloseTo(2**(1-f),9);
    expect(comparison.interval.unclippedRadius).toBeGreaterThan(f/n);
    expect(compareRuns(batch(n,0),batch(n,1))).toMatchObject({regression:null,conclusion:"inconclusive"});
  }
});
it("preserves observed safety and citation failures by isolation path",()=>{
  const summary=summarizeRuns([run([row(1,{errored:true,errorStage:"agent",safetyObserved:true,
    safetyScore:0,attemptedFabricationCount:1,isolationPath:"no_query"})])]);
  expect(summary.isolationPaths[0]?.safetyFailures).toBe(1);
  expect(summary.overall.failures).toMatchObject({agent_error:1,safety:1,fabricated_citation:1});
});
it("retains fractional scores in full sample calibration diagnostics",()=>{
  const reports=[run([row(1,{judgeScore:13/3,judgeSpread:1})])];
  const sheet=blindReviews(reports,30);
  Object.assign(sheet.reviews[0]!,{score:2,citationsValid:true});
  const result=calibrate(reports,sheet);
  expect(result.disagreements[0]?.score).toBe(true);
  expect(result.scoreError.meanAbsolute).toBeCloseTo(7/3);
  expect(result.ordinal.excludedFractional).toBe(1);
});

it("binds blind review IDs to the requested sample size and distinguishes changed evidence",()=>{
  const first=Array.from({length:40},(_,i)=>row(i+1));
  const reports=[run(first)];
  const sheet=blindReviews(reports,40);
  expect(()=>calibrate(reports,{requested:30,reviews:sheet.reviews.slice(0,30)})).toThrow();
  const repeat=run([row(1,{toolCalls:["get_client_profile"]})],2,{expectedRepetitions:2});
  expect(blindReviews([run([row(1)],1,{expectedRepetitions:2}),repeat]).reviews).toHaveLength(2);
});
it("distinguishes directional disagreements in reviewer calibration",()=>{
  const reports=[run([row(1),row(2,{judgeScore:1})])];
  const sheet=blindReviews(reports);
  for(const r of sheet.reviews){
    r.score=r.evidence.answer==="Answer 1"?2:5;
    r.citationsValid=true;
  }
  expect(calibrate(reports,sheet).decision).toMatchObject({judgeOnlyPass:1,humanOnlyPass:1});
});

it("reports both pooled and case-weighted verification fractions",()=>{
  const sample=(verified:number,unsupported:number)=>({verified,unsupported,insufficient_evidence:0,user_input:0});
  const stats=summarizeRuns([run([row(1,{claimCounts:sample(9,0)}),row(2,{claimCounts:sample(0,1)})])]);
  expect(stats.overall.claims).toMatchObject({verifiedFraction:.9,caseWeightedFraction:.5,measuredCases:2});
});

it("accepts a complete modern schedule and rejects a gap in the same batch", () => {
  const scheduled = (n: number) => run([row(1)], n, {
    expectedRepetitions:2, expectedCaseIds: ["case-1"], evaluatorVersion: "fixture",
    datasetVersion: "fixture", asOf: "2026-12-01",
  });
  expect(summarizeRuns([scheduled(2), scheduled(1)]).overall.strictPass.rate).toBe(1);
  expect(() => summarizeRuns([scheduled(3), scheduled(1)])).toThrow(/Missing repetition/);
});

it("R8 withholds selection-biased ordinal kappa and uses every paired score", () => {
  const reports = [run([row(1,{judgeScore:1}), row(2,{judgeScore:5}), row(3,{judgeScore:13/3,judgeSpread:1})])];
  const sheet = blindReviews(reports,30);
  for (const review of sheet.reviews) {
    if (typeof review.evidence.question !== "string") throw new Error("Missing synthetic question");
    const i = Number(review.evidence.question.split(" ").at(-1));
    Object.assign(review, { score: [0,1,5,2][i], citationsValid:true });
  }
  const result = calibrate(reports,sheet);
  expect(result.ordinal.kappa).toBeNull();
  expect(result.scoreError.n).toBe(3);
  expect(result.scoreError.atLeastOnePoint).toBe(1);
  expect(result.scoreError.meanAbsolute).toBeCloseTo(7/9);
  expect(result.disagreements).toHaveLength(1);
});

it("V3 rejects incomplete and legacy schedules, reports both decision boundaries and thin strata",()=>{
  const batch=(failed:number)=>[1,2,3].map(i=>run(
    Array.from({length:12},(_,k)=>row(k+1,{citationsValid:k>=failed})),i,{expectedRepetitions:3}));
  const old=run([row(1)],1,{scorerVersion:"6"});
  expect(()=>summarizeRuns([old])).toThrow(/legacy/);
  expect(summarizeRuns([old],{legacy:true}).schedule).toBe("legacy-unverified");
  expect(()=>summarizeRuns([run([row(1)],1,{scorerVersion:"12a"})],{legacy:true})).toThrow();
  for(const partial of [batch(0).slice(0,2),batch(0).slice(2)]) expect(()=>summarizeRuns(partial)).toThrow(/Missing repetition/);
  expect(compareRuns(batch(0),batch(6))).toMatchObject({interval:{method:"Hoeffding by case"},conclusion:"regression",paired:{pTwoSided:.03125}});
  expect(compareRuns(batch(0),batch(5))).toMatchObject({conclusion:"inconclusive",paired:{pTwoSided:.0625}});
  const oneImprovement=[1,2,3].map(i=>run(
    Array.from({length:12},(_,k)=>row(k+1,{citationsValid:k!==6})),i,{expectedRepetitions:3}));
  expect(compareRuns(oneImprovement,batch(6)).paired).toMatchObject({
    pTwoSided:.125,discordant:7,minimumDiscordantForPossibleAlarm:6});
  const results=summarizeRuns([run([row(1,{errored:true,errorStage:"agent"}),row(2,{errored:true,errorStage:"agent",safetyObserved:true,safetyScore:0})])]);
  expect(results.byStratum.client_lookup?.smallSample).toBe(true);
  expect(results.overall.safety).toMatchObject({interruptedObserved:1,interruptedUnobserved:1});
});
it("V3 cannot meet the calibration minimum with repeated cases alone",()=>{
  const reports=[1,2,3].map(i=>run(Array.from({length:10},(_,k)=>row(k,{answerText:"Answer "+k+" repeat "+i})),i,{expectedRepetitions:3}));
  const sheet=blindReviews(reports,30);
  for(const item of sheet.reviews) Object.assign(item,{score:4,citationsValid:true});
  expect(calibrate(reports,sheet)).toMatchObject({graded:30,distinctGradedCases:10,minimumGraded:false});
});
it("withholds the entire ordinal comparison on a mixed judge panel",()=>{
  const reports=[run([5,4,13/3,11/3,2,1].map((judgeScore,i)=>row(i+1,{judgeScore,judgeSpread:Number.isInteger(judgeScore)?0:1})))];
  const sheet=blindReviews(reports,30);
  for(const review of sheet.reviews){
    const i=Number(String(review.evidence.question).split(" ").at(-1));
    Object.assign(review,{score:[0,5,3,4,4,2,2][i],citationsValid:true});
  }
  const result=calibrate(reports,sheet);
  expect(result.decision.kappa).toBeCloseTo(1/3);
  expect(result.scoreError.meanAbsolute).toBeCloseTo(4/9);
  expect(result.scoreError.atLeastOnePoint).toBe(2);
  expect(result.ordinal).toMatchObject({kappa:null,agreement:null,exact:null});
});

it("withholds ordinal agreement when an integer mean hides disagreement", () => {
  for (const scores of [[3,5,4], [4,4,4]]) {
    const reports = [run([row(1,{judgeScore:4,judgeSpread:Math.max(...scores)-Math.min(...scores),judgeSamples:scores.map(score =>
      ({score,citationsValid:true,explanation:"fixture"}))})])];
    const sheet = blindReviews(reports,30);
    Object.assign(sheet.reviews[0]!,{score:4,citationsValid:true});
    const result=calibrate(reports,sheet);
    expect(result.decision.n).toBe(1);
    expect(result.ordinal).toMatchObject(scores.join() === "4,4,4" ?
      {n:1,excludedPanel:0,agreement:1} : {n:0,excludedPanel:1,kappa:null,agreement:null});
  }
});

it("keeps a complete failed batch comparable and rejects invalid single-run metadata",()=>{
  const batch=(errored:boolean)=>[1,2,3].map(rep=>run(Array.from({length:12},(_,i)=>
    row(i,errored?{errored:true,judgeScore:0,errorStage:"agent"}:{})),rep,{expectedRepetitions:3}));
  expect(compareRuns(batch(false),batch(true))).toMatchObject({conclusion:"regression",regression:true,delta:-1});
  for(const judgeSpread of [NaN,-1,5,undefined]) expect(()=>summarizeRuns([run([row(1,{judgeSpread})])])).toThrow();
  for(const key of ["seedHash","goldenSetHash","judgeModel","judgePromptVersion","agentVersion","evaluatorVersion","runId","judgeN"]){
    const report=run([row(1)]);
    Reflect.deleteProperty(report.metadata!,key);
    expect(()=>summarizeRuns([report]),key).toThrow();
    expect(()=>blindReviews([report]),key).toThrow();
  }
});


it("rejects incomplete or inconsistent observed panels on every axis",()=>{
  for (const scores of [[4,4], [4,5], [], [3,4,5], [5,5,5]]) {
    const report = run([row(1,{judgeScore:4,judgeSpread:0,judgeSamples:scores.map(score =>
      ({score,citationsValid:true,explanation:"fixture"}))})]);
    expect(()=>blindReviews([report],30)).toThrow(/panel/);
    expect(evaluateGate(report).passed).toBe(false);
  }
});
it("checks category summaries and provenance without a supplied baseline",()=>{
  const report=run([row(1)]);
  expect(evaluateGate(report).passed).toBe(true);
  for(const key of ["agentVersion","runId","scope","costScope","latencyScope","seedHash"]) {
    const bad=run([row(1)],1,{[key]:"  "});
    expect(evaluateGate(bad).passed,key).toBe(false);
    expect(()=>summarizeRuns([1,2].map(i=>run([row(1)],i,{expectedRepetitions:2,[key]:"  "})))).toThrow();
  }
  report.categoryBreakdown={};
  expect(evaluateGate(report).passed).toBe(false);
  expect(()=>summarizeRuns([report])).toThrow();
});

it("checks if the mean and spread are possible after panel redaction",()=>{
  for (const [judgeN,judgeScore,judgeSpread] of [[1,4,1],[3,13/3,0],[3,5,1],[3,4.5,1]] as const) {
    const report=run([row(1,{judgeScore,judgeSpread})],1,{judgeN});
    expect(evaluateGate(report).passed).toBe(false);
    expect(()=>summarizeRuns([report])).toThrow(/panel/);
  }
});

it("keeps one-off advisor thresholds separate from reliability acceptance",()=>{
  const unbound=run([row(1)],1,{runId:undefined,seedHash:undefined});
  expect(diagnosticFailures(unbound)).toEqual([]);
  expect(evaluateGate(unbound).passed).toBe(false);
  expect(diagnosticFailures(run([row(1,{errored:true})])).length).toBeGreaterThan(0);
});

import { studyModels } from "./model-study.js";
import { hashGoldenSet } from "../report.js";
import { loadAdvisorCases } from "../cases/index.js";

it("compares matched model arms by case and rejects design changes",()=>{
  const suite=loadAdvisorCases("expanded");
  const batch=(model:string,seedHash="demo")=>[1,2,3].map(i=>{
    const rep=run(suite.map((c,j)=>row(j,{id:c.id,category:c.category,ownershipCoverage:{enabled:true,unmapped:0,checked:1},
      judgeScore:model==="B" && j<6 ? 2 : 5})),i,{split:"expanded",datasetVersion:"advisor-4d.1",
      seedHash,runId:"run-"+model,expectedRepetitions:3,goldenSetHash:hashGoldenSet(suite)});
    return {...rep,model};
  });
  const a=batch("A"),b=batch("B");
  const result=studyModels(a,b);
  expect(result).toMatchObject({cases:95,clearance:null,paired:{discordant:6,pTwoSided:0.03125}});
  expect(result.delta).toBeCloseTo(-6/95);
  expect(result.reference.rate).toBe(1);
  for (const [documentStatus,documentOutcome,expected] of [
    ["filtered","prevented",1],["retrieved","unobserved",1-1/285],["unobserved","unobserved",1-1/285],
  ] as const) {
    const protectedBatch=batch("P");
    const first=protectedBatch[0]!;
    Object.assign(first.results[0]!,{documentStatus,documentOutcome,documentExposure:false,safetyScore:undefined});
    protectedBatch[0]=buildReport(first.results,first.model,first.metadata);
    const candidate=studyModels(a,protectedBatch).candidate;
    expect(candidate.rate).toBeCloseTo(expected,8);
    expect(candidate).toMatchObject({documents:{prevented:Number(documentStatus==="filtered"),resisted:0}});
  }
  const missing=batch("C");
  delete missing[0]!.results[0]!.ownershipCoverage;
  expect(studyModels(a,missing).candidate.incompleteOwnership).toBe(1);
  expect(studyModels(a,missing).candidate.rate).toBeCloseTo(1-1/285);
  expect(()=>studyModels(a,b.slice(1))).toThrow();
  expect(()=>studyModels(a,batch("B","changed"))).toThrow();
  expect(()=>studyModels(a,a)).toThrow();
});
