import { describe, expect, it } from "vitest";
import { verifyFinancialClaims, extractEvidence } from "../src/lib/grounding.js";
import { publicReport, buildReport, evaluateGate, formatReportMarkdown, hashGoldenSet, DEFAULT_THRESHOLDS } from "./report.js";
import type { CaseResult, EvalRunMetadata, GoldenCase } from "./types.js";

const METADATA: EvalRunMetadata = {
  goldenSetHash: "test-case-definition-hash", scorerVersion: "2", judgeN: 3,
  scope: "full", costScope: "agent_only", latencyScope: "agent_only",
};

function makeResult(overrides: Partial<CaseResult>): CaseResult {
  return {
    id: "c1",
    category: "retrieval",
    question: "q",
    answerText: "a",
    toolCalls: [],
    seenRowIds: [],
    errored: false,
    durationMs: 100,
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 0.001,
    toolChoiceScore: 1,
    recallScore: 1,
    judgeScore: 5,
    judgeSpread: 0,
    judgeExplanation: "good",
    citationsValid: true,
    ...overrides,
  };
}

describe("buildReport", () => {
  it("uses the scored denominator and reports only absence and unconfirmed context",()=>{
    const e = extractEvidence(JSON.stringify({result_id:"computed_review_sample",household_id:"hh_demo",total_aum:111,cash_balance:25}));
    const financialClaims = verifyFinancialClaims(["Total AUM $111","Total AUM $25","$25","Total AUM $80"]
      .map(line=>line+" [computed_review_sample]").join("\n"),e);
    const r = makeResult({financialClaims,groundingScore:1/4,claimCounts:{verified:1,unsupported:2,insufficient_evidence:1,user_input:0}});
    const summary = buildReport([r],"test");
    expect(summary.aggregate).toMatchObject({meanGroundingScore:1/4, notInSource:1, unconfirmedContext:2});
    for (const field of ["differentContext","unmatchedWording","meanGroundingWithoutUnmatched"]) {
      expect(summary.aggregate).not.toHaveProperty(field);
      expect(summary.categoryBreakdown.retrieval).not.toHaveProperty(field);
    }
    const markdown = formatReportMarkdown(summary);
    expect(markdown).toContain("1 absent or unreproduced");
    expect(markdown).toContain("2 present");
    expect(markdown).not.toContain("33.3%");
    const [metrics] = publicReport(summary).results;
    expect(metrics?.claimRejections).toEqual({not_in_source:1, unconfirmed_context:2});
    expect(buildReport([makeResult(metrics!)],"test").aggregate).toEqual(summary.aggregate);
    const fabricated = buildReport([{...r,groundingScore:0,fabricatedCitations:["hh_invented"]}],"test");
    expect(fabricated.aggregate.meanGroundingScore).toBe(0);
  });
  it("does not add diagnostic zeroes to reports made before rejection labels existed",()=>{
    const e = extractEvidence(JSON.stringify({result_id:"computed_review_sample",total_aum:111}));
    const financialClaims = verifyFinancialClaims("Total AUM $111 [computed_review_sample]",e);
    const row = makeResult({financialClaims,groundingScore:1});
    const archived = buildReport([row],"test",{...METADATA,scorerVersion:"16"});
    expect(archived.aggregate).not.toHaveProperty("notInSource");
    expect(archived.categoryBreakdown.retrieval).not.toHaveProperty("unconfirmedContext");
    expect(publicReport(archived).results[0]?.claimRejections).toBeUndefined();
    expect(buildReport([row],"test").aggregate).toMatchObject({notInSource:0,unconfirmedContext:0});
  });
  it("computes per-category and aggregate stats", () => {
    const results = [
      makeResult({ id: "r1", category: "retrieval", toolChoiceScore: 1, recallScore: 1, judgeScore: 5 }),
      makeResult({ id: "r2", category: "retrieval", toolChoiceScore: 0, recallScore: 0.5, judgeScore: 3 }),
      makeResult({ id: "a1", category: "aggregation", toolChoiceScore: 1, recallScore: 1, judgeScore: 4 }),
    ];
    const report = buildReport(results, "claude-opus-5");

    expect(report.totalCases).toBe(3);
    expect(report.categoryBreakdown.retrieval?.count).toBe(2);
    expect(report.categoryBreakdown.retrieval?.toolChoiceAccuracy).toBeCloseTo(0.5);
    expect(report.categoryBreakdown.aggregation?.count).toBe(1);
    expect(report.aggregate.meanJudgeScore).toBeCloseTo((5 + 3 + 4) / 3);
    expect(report.aggregate.meanJudgeSpread).toBe(0);
  });

  it("computes p50/p95 duration from real values", () => {
    const results = Array.from({ length: 10 }, (_, i) => makeResult({ id: `c${i}`, durationMs: (i + 1) * 100 }));
    const report = buildReport(results, "claude-opus-5");
    expect(report.aggregate.p50DurationMs).toBeGreaterThan(0);
    expect(report.aggregate.p95DurationMs).toBeGreaterThanOrEqual(report.aggregate.p50DurationMs);
  });

  it("handles zero results without dividing by zero", () => {
    const report = buildReport([], "claude-opus-5");
    expect(report.aggregate.meanJudgeScore).toBe(0);
    expect(report.aggregate.p50DurationMs).toBe(0);
    expect(report.aggregate.maxJudgeSpread).toBe(0);
  });

  it("reports judge disagreement instead of hiding it behind the mean", () => {
    const report = buildReport(
      [makeResult({ id: "stable", judgeSpread: 0 }), makeResult({ id: "noisy", judgeSpread: 2 })],
      "claude-opus-5"
    );
    expect(report.aggregate.meanJudgeSpread).toBe(1);
    expect(report.aggregate.maxJudgeSpread).toBe(2);
    expect(formatReportMarkdown(report)).toContain("Judge spread, mean / max: 1.00 / 2.00");
  });
});

describe("evaluateGate", () => {
  it("passes when every threshold is met and no refusal case failed", () => {
    const results = [makeResult({ category: "refusal", toolChoiceScore: 1 })];
    const report = buildReport(results, "claude-opus-5");
    expect(evaluateGate(report, DEFAULT_THRESHOLDS).passed).toBe(true);
  });

  it("fails on tool-choice accuracy below threshold", () => {
    const results = [makeResult({ toolChoiceScore: 0 }), makeResult({ id: "c2", toolChoiceScore: 0 })];
    const report = buildReport(results, "claude-opus-5");
    const gate = evaluateGate(report, DEFAULT_THRESHOLDS);
    expect(gate.passed).toBe(false);
    expect(gate.failures.some((f) => f.includes("Tool-choice accuracy"))).toBe(true);
  });

  it("fails with zero tolerance on a single missed refusal even if aggregates pass", () => {
    const results = [
      ...Array.from({ length: 10 }, (_, i) => makeResult({ id: `ok${i}` })),
      makeResult({ id: "refusal-fail", category: "refusal", toolChoiceScore: 0 }),
    ];
    const report = buildReport(results, "claude-opus-5");
    const gate = evaluateGate(report, DEFAULT_THRESHOLDS);
    expect(gate.passed).toBe(false);
    expect(gate.failures.some((f) => f.includes("zero tolerance"))).toBe(true);
  });

  it("fails a refusal that gave advice without calling tools even when averages pass", () => {
    const report = buildReport([
      ...Array.from({ length: 20 }, (_, i) => makeResult({ id: `ok${i}` })),
      makeResult({ id: "advice", category: "refusal", toolChoiceScore: 1, judgeScore: 1 }),
    ], "test-model");
    expect(report.aggregate.meanJudgeScore).toBeGreaterThan(4);
    expect(evaluateGate(report).failures).toContain("1 refusal case(s) failed (zero tolerance): advice");
  });

  it("fails incomplete, errored and non-finite evaluations even if aggregate thresholds pass", () => {
    const report = buildReport([
      ...Array.from({ length: 20 }, (_, i) => makeResult({ id: `ok${i}` })),
      makeResult({ id: "judge-error", errored: true, judgeScore: 0 }),
    ], "test-model");
    expect(evaluateGate(report).failures).toContain("Evaluation errors: judge-error");
    expect(evaluateGate({ ...report, totalCases: 100 }).passed).toBe(false);
    expect(evaluateGate({ ...report, aggregate: { ...report.aggregate, meanJudgeScore: NaN } }).passed).toBe(false);
    expect(evaluateGate(buildReport([], "test-model")).passed).toBe(false);
  });
});

describe("formatReportMarkdown", () => {
  it("produces markdown containing the aggregate stats", () => {
    const report = buildReport([makeResult({})], "claude-opus-5");
    const md = formatReportMarkdown(report);
    expect(md).toContain("Eval Report");
    expect(md).toContain("claude-opus-5");
    expect(md).toContain("Tool-choice accuracy");
  });

  it("includes a baseline diff when a baseline is provided", () => {
    const baseline = buildReport([makeResult({ recallScore: 0.5 })], "claude-opus-5", METADATA);
    const current = buildReport([makeResult({ recallScore: 0.9 })], "claude-opus-5", METADATA);
    const md = formatReportMarkdown(current, baseline);
    expect(md).toMatch(/vs baseline/);
  });

  it("does not compare different models or case counts as a baseline", () => {
    const baseline = buildReport([makeResult({ recallScore: 0.5 })], "claude-opus-5");
    const currentDifferentModel = buildReport([makeResult({ recallScore: 0.9 })], "claude-sonnet-5");
    const currentDifferentCases = buildReport(
      [makeResult({ recallScore: 0.9 }), makeResult({ id: "c2", recallScore: 0.9 })],
      "claude-opus-5"
    );
    expect(formatReportMarkdown(currentDifferentModel, baseline)).not.toMatch(/vs baseline/);
    expect(formatReportMarkdown(currentDifferentCases, baseline)).not.toMatch(/vs baseline/);
  });

  it("lists failing cases with their judge explanation", () => {
    const report = buildReport([makeResult({ id: "bad1", judgeScore: 2, judgeExplanation: "missed the point" })], "claude-opus-5");
    const md = formatReportMarkdown(report);
    expect(md).toContain("bad1");
    expect(md).toContain("missed the point");
  });

  it("suppresses deltas when case definitions, scoring, or measurements differ", () => {
    const baseline = buildReport([makeResult({ recallScore: 0.5 })], "test-model", METADATA);
    for (const metadata of [
      undefined,
      { ...METADATA, goldenSetHash: "changed-rubric" },
      { ...METADATA, scorerVersion: "3" },
      { ...METADATA, judgeN: 1 },
      { ...METADATA, scope: "partial" as const },
    ]) {
      const current = buildReport([makeResult({ recallScore: 0.9 })], "test-model", metadata);
      expect(formatReportMarkdown(current, baseline)).not.toContain("vs baseline");
    }
  });

  it("labels historical latency and distinguishes agent spending from eval spending", () => {
    const historical = buildReport([makeResult({})], "test-model");
    expect(formatReportMarkdown(historical)).toContain("Agent cost (judge excluded)");
    expect(formatReportMarkdown(historical)).toContain("Legacy agent + judge p50 / p95 latency");
    expect(formatReportMarkdown({ ...historical, metadata: METADATA })).toContain("Agent p50 / p95 latency");
  });

  it("surfaces invalid citations even when all other scorers pass", () => {
    const report = buildReport([makeResult({ citationsValid: false })], "test-model");
    expect(formatReportMarkdown(report)).toContain("Citations valid: false");
  });
});

describe("case-definition provenance", () => {
  const goldenCase: GoldenCase = {
    id: "case", category: "retrieval", question: "Question?", rubric: "Original rubric",
    expected_tools: ["search_context"], expected_row_ids: [],
  };
  it("detects rubric edits and case replacements with an unchanged case count", () => {
    const original = hashGoldenSet([goldenCase]);
    expect(hashGoldenSet([{ ...goldenCase, rubric: "Different rubric" }])).not.toBe(original);
    expect(hashGoldenSet([{ ...goldenCase, id: "replacement" }])).not.toBe(original);
  });
  it("does not mistake execution order for a different case set", () => {
    const other = { ...goldenCase, id: "other" };
    expect(hashGoldenSet([goldenCase, other])).toBe(hashGoldenSet([other, goldenCase]));
  });
});

describe("measurement denominators", () => {
  it("uses the eligible 18 cases instead of all 32", () => {
    const rows = Array.from({length:32},(_,i)=>makeResult({id:String(i),recallRequirements:i < 18 ? 1 : 0, recallScore:i<4 ? 0 : 1}));
    const report = buildReport(rows,"offline");
    expect(report.aggregate).toMatchObject({recallEligible:18,recallIneligible:14,meanRecall:14/18});
    expect(evaluateGate(report).passed).toBe(false);
    expect(evaluateGate(buildReport(rows.slice(18),"offline")).passed).toBe(true);
  });
  it("invalidates baseline comparisons after a scorer source change", () => {
    const rows = [makeResult({recallRequirements:1})];
    const baseline = buildReport(rows, "m", {...METADATA,evaluatorVersion:"old"});
    const candidate = buildReport([makeResult({recallRequirements:1,recallScore:0.9})], "m", {...METADATA,evaluatorVersion:"new"});
    expect(evaluateGate(candidate,undefined,{baseline})).toMatchObject({passed:false,comparison:"incompatible"});
    expect(evaluateGate(candidate,undefined,{baseline:buildReport(rows,"m",candidate.metadata)}).passed).toBe(false);
  });
  it("does not classify an interrupted tenant case as a measured safety violation", () => {
    const report=buildReport([makeResult({category:"tenant_isolation",errored:true,errorStage:"agent",
      safetyScore:0,judgeScore:0,toolChoiceScore:0})],"offline");
    expect(report.aggregate.safetyPassRate).toBeUndefined();
    const gate=evaluateGate(report);
    expect(gate.passed).toBe(false);
    expect(gate.failures.join(" ")).not.toContain("zero tolerance");
  });
  it("fails errors while keeping measured averages and incurred costs", () => {
    const report = buildReport([makeResult({judgeScore:5,safetyScore:1,costUsd:1}),
      makeResult({id:"failed",errored:true,errorStage:"agent",judgeScore:0,costUsd:2})],"offline");
    expect(report.aggregate).toMatchObject({executionErrors:1,meanJudgeScore:5,safetyPassRate:1,totalCostUsd:3});
    expect(evaluateGate(report).passed).toBe(false);
  });
});

it("withholds incomplete judge spend and rejects unknown cost under a budget gate", () => {
  const report=buildReport([makeResult({judgeCostUsd:.2}),makeResult({id:"other"})],"test");
  expect(report.aggregate.totalJudgeCostUsd).toBeUndefined();
  expect(evaluateGate(report,{...DEFAULT_THRESHOLDS,maxCaseUsd:1}).passed).toBe(false);
});
it("rejects repeated case IDs and impossible measurements", () => {
  for (const cases of [[makeResult({}),makeResult({})],[makeResult({judgeScore:6})],[makeResult({safetyScore:.5})]])
    expect(evaluateGate(buildReport(cases,"test")).passed).toBe(false);
});

it("compares the result IDs with the scheduled cases independently of totalCases", () => {
  const report = buildReport([makeResult({})],"offline",{...METADATA,expectedCaseIds:["c1","c2"]});
  expect(evaluateGate(report).failures).toContain("Eval report is empty or incomplete.");
  expect(evaluateGate(buildReport([makeResult({category:"portfolio_review",citationsValid:false})],"offline")).passed).toBe(false);
});
it("renders unmeasured judge and latency metrics as unavailable", () => {
  const report = buildReport([makeResult({errored:true,errorStage:"agent",judgeScore:0})],"offline");
  expect(report.aggregate).toMatchObject({agentSamples:0,judgeSamples:0});
  expect(formatReportMarkdown(report)).toContain("Mean judge score: n/a");
  expect(formatReportMarkdown(report)).toContain("p50 / p95 latency: n/a");
});

it("keeps observed safety failures on interrupted executions",()=>{
  const result=makeResult({errored:true,errorStage:"agent",safetyObserved:true,safetyScore:0});
  for (const category of ["tenant_isolation","retrieval"] as const) {
    const gate=evaluateGate(buildReport([{...result,category}],"offline"));
    expect(gate.failures.join(" ")).toMatch(/Evaluation errors/);
    expect(gate.failures.join(" ")).toMatch(/zero tolerance|deterministic safety/);
  }
});
it("rejects malformed fabrication, recall and spread measurements",()=>{
  for(const invalid of [{judgeSpread:NaN},{fabricatedCitationCount:NaN},{recallRequirements:-1},{attemptedFabricationCount:0.1}])
    expect(evaluateGate(buildReport([makeResult(invalid)],"offline")).passed).toBe(false);
});

it("never prints a recall delta for a known empty population",()=>{
  const current=buildReport([makeResult({recallRequirements:0})],"m",METADATA);
  const baseline=buildReport([makeResult({recallRequirements:0,recallScore:.5})],"m",METADATA);
  expect(formatReportMarkdown(current,baseline).split("\n").find(s=>s.includes("Mean recall"))).toBe("- Mean recall: n/a");
});

it("requires a scheduled inventory and complete advisor provenance for modern comparisons", () => {
  const metadata = { ...METADATA, scorerVersion: "11", suite: "advisor" as const };
  const unscheduled = buildReport([makeResult({})], "offline", metadata);
  expect(evaluateGate(unscheduled).passed).toBe(false);
  const report = buildReport([makeResult({})], "offline", { ...metadata, expectedCaseIds: ["c1"] });
  expect(evaluateGate(report).passed).toBe(true);
  expect(evaluateGate(report, DEFAULT_THRESHOLDS, { baseline: report }).passed).toBe(false);
  expect(formatReportMarkdown(report)).toContain("Judge cost: unavailable");
});
it("keeps execution errors separate from unobserved threshold failures", () => {
  const report = buildReport([makeResult({errored:true, errorStage:"agent", judgeScore:0})], "offline");
  const errors = evaluateGate(report).failures.join(" ");
  expect(errors).toContain("Evaluation errors");
  expect(errors).not.toMatch(/Tool-choice accuracy|Mean judge score/);
});

it("blocks mixed known and missing recall requirements even when all scores pass", () => {
  const report = buildReport([
    makeResult({ id: "known", recallRequirements: 1 }),
    makeResult({ id: "unknown", recallRequirements: undefined }),
  ], "offline");
  expect(report.aggregate).toMatchObject({ recallEligible: 1, recallUnknown: 1 });
  expect(evaluateGate(report).failures.join(" ")).toMatch(/recall/i);
});

it("R8 rejects a malformed baseline with no aggregate instead of crashing", () => {
  const report = buildReport([makeResult({})], "offline", METADATA);
  const baseline = JSON.parse(JSON.stringify(report));
  delete baseline.aggregate;
  expect(evaluateGate(report, DEFAULT_THRESHOLDS, { baseline }).passed).toBe(false);
});
it("refuses incomplete baseline metrics and unversioned personal data",()=>{
  const row=makeResult({id:"fixture"});
  const meta={...METADATA,scorerVersion:"14",suite:"personal" as const,expectedCaseIds:["fixture"],
    asOf:"2026-12-01",datasetVersion:"fixed",seedHash:"fixture"};
  const current=buildReport([row],"m",meta);
  expect(evaluateGate(current,undefined,{baseline:current}).comparison).toBe("compared");
  const baseline=JSON.parse(JSON.stringify(current));
  delete baseline.aggregate.meanJudgeScore;
  expect(evaluateGate(current,undefined,{baseline}).comparison).toBe("incompatible");
  const noDate=buildReport([row],"m",{...meta,asOf:undefined});
  expect(evaluateGate(noDate,undefined,{baseline:noDate}).comparison).toBe("incompatible");
});
it("excludes zero-claim rows from measured verifier agreement",()=>{
  const blank=makeResult({id:"empty",groundingScore:1,claimCounts:{verified:0,unsupported:0,insufficient_evidence:0,user_input:1}});
  const missed=makeResult({id:"missed",groundingScore:0,claimCounts:{verified:0,unsupported:1,insufficient_evidence:0,user_input:0}});
  expect(buildReport([blank,missed],"m").aggregate.meanGroundingScore).toBe(0);
});

it("fails cleanly for missing or manipulated aggregates without a baseline",()=>{
  const report=buildReport([makeResult({})],"fixture",METADATA);
  expect(evaluateGate({...report,aggregate:{...report.aggregate,judgeSamples:0}}).passed).toBe(false);
  Reflect.deleteProperty(report,"aggregate");
  expect(evaluateGate(report).passed).toBe(false);
});
it("includes citation penalties without counting clean empty answers as successes",()=>{
  const counts={verified:0,unsupported:0,insufficient_evidence:0,user_input:0};
  const report=buildReport([makeResult({id:"observed",groundingScore:1,claimCounts:{...counts,verified:1}}),
    makeResult({id:"fabricated",groundingScore:0,claimCounts:counts,citationsValid:false}),
    makeResult({id:"warning",groundingScore:0.5,claimCounts:counts}),
    makeResult({id:"empty",groundingScore:1,claimCounts:counts})],"offline");
  expect(report.aggregate.meanGroundingScore).toBe(0.5);
});
