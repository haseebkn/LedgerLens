import { describe, expect, it } from "vitest";
import { buildReport, publicReport } from "../report.js";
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
    scorerVersion: "6", judgePromptVersion: "2", costScope: "agent_only", latencyScope: "agent_only",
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
    expect(summary.byCase[0]!.flips).toBeNull();
    expect(JSON.stringify(summary)).not.toContain("private evidence");
  });

  it("aligns shuffled runs by case, counts all-three-pass outcomes and tracks changes and paths", () => {
    const refusal = row(1, { category: "tenant_isolation", stratum: "tenant_isolation",
      recallRequirements: 0, isolationPath: "no_query" });
    const summary = summarizeRuns([
      run([refusal, row(2)], 3),
      run([refusal, row(2)], 1),
      run([row(2), { ...refusal, isolationPath: "empty_query", citationsValid: false }], 2),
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
    const twice = summarizeRuns([run(cases, 1), run(cases, 2)]).overall;
    const triple = summarizeRuns([run(cases, 1), run(cases, 2), run(cases, 3)]).overall;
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
    expect(compareRuns([run(good), run(good, 2)], [after])).toMatchObject({
      delta: -1, baselineRange: 0, regression: true,
    });
    expect(compareRuns([run(good), run(bad, 2)], [after]).regression).toBe(false);
    expect(() => compareRuns([run(good)], [run(bad, 1, { judgeModel: "other" })])).toThrow(/Incompatible/);
  });
});

describe("human calibration", () => {
  it("blinds and deduplicates the sample and refuses public reports", () => {
    const cases = Array.from({ length: 45 }, (_, i) => row(i));
    const reports = [run(cases), run(cases, 2)];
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
    const reports = [run([5, 4, 2, 1].map((judgeScore, i) => row(i, { judgeScore })))];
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
    const reports = [run([row(1), row(2), row(3), row(4)].map(r => ({ ...r, judgeScore: 4.5 })))];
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
    expect(compareRuns([run([row(1)])],[run([row(1)]),run([row(1)],2)])).toMatchObject({baselineRuns:1,candidateRuns:2});
  });
});
