import { consistentPanels, hasMeasuredGrounding, SCORER_VERSION, isComparableBaseline, isLegacyStrictPass, isStrictPass, matchesSchedule } from "../report.js";
import { documentOutcomes, hasDocumentEvidence } from "../scorers/document.js";
import type { CaseResult, EvalReport } from "../types.js";

type Cluster = CaseResult[];

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

// Each case contributes one Bernoulli outcome to a single run and to pass³.
function binaryRate(passed: number, n: number) {
  const z = 1.959963984540054;
  const rate = passed / n;
  const denominator = 1 + z * z / n;
  const centre = (rate + z * z / (2 * n)) / denominator;
  const halfWidth = z * Math.sqrt((rate * (1 - rate) + z * z / (4 * n)) / n) / denominator;
  return {
    passed, n, rate, method: "Wilson",
    ci95: [passed === 0 ? 0 : centre - halfWidth, passed === n ? 1 : centre + halfWidth],
  };
}

// Average the repeats within each case first. A case's pass fraction is in [0,1]
// and a paired change is in [-1,1]. The distribution-free bound treats cases as
// independent, allows arbitrary within-case dependence, and stays wide for small n.
function boundedInterval(value: number, cases: number, low: number, high: number) {
  const radius = (high - low) * Math.sqrt(Math.log(2 / 0.05) / (2 * cases));
  return { method: "Hoeffding by case", ci95: [Math.max(low, value - radius), Math.min(high, value + radius)] };
}

function caseSignature(report: EvalReport): string {
  const cases = report.results.map(r => [r.id, r.category, r.stratum, r.recallRequirements]);
  return JSON.stringify(cases.sort(([a], [b]) => String(a).localeCompare(String(b))));
}

function checkConfiguration(reference: EvalReport, report: EvalReport) {
  const left = reference.metadata;
  if (!left?.goldenSetHash || !left.scorerVersion || !left.seedHash || !left.judgePromptVersion ||
      !left.judgeModel || !reference.model || !Number.isInteger(left.judgeN) || left.judgeN < 1 ||
      !isComparableBaseline(report, reference, true) || caseSignature(reference) !== caseSignature(report)) {
    throw new Error("Incompatible cases, model, judge, prompt, split, scoring configuration or seed.");
  }
}

/** Only complete, aligned executions can contribute to repeated-run estimates. */
export function groupByCase(reports: EvalReport[], legacy = false): Cluster[] {
  if (!reports.length || reports.length > 3) throw new Error("Supply one to three agent repetitions.");
  const first = reports[0]!;
  const groups = new Map<string, Cluster>();
  const repetitions = new Set<number>();
  for (const report of reports) {
    const version = report.metadata?.scorerVersion;
    if (legacy) {
      if (reports.length !== 1 || (version !== undefined && (!/^[1-9]\d*$/.test(version) ||
          Number(version) >= Number(SCORER_VERSION)))) throw new Error("Legacy mode requires one historical report.");
    } else if (version !== SCORER_VERSION) {
      throw new Error("Incompatible scorer. Use summary --legacy for historical diagnostics only.");
    }
    if (report.results && new Set(report.results.map(r => r.id)).size !== report.results.length) {
      throw new Error("Missing or duplicate case IDs.");
    }
    if (!report.results?.length || report.totalCases !== report.results.length || !matchesSchedule(report)) {
      throw new Error("Missing or incomplete run.");
    }
    if (!legacy && reports.length === 1) {
      const meta = report.metadata!;
      if (![meta.agentVersion,meta.runId,report.model,meta.judgeModel,meta.judgePromptVersion,
            meta.evaluatorVersion,meta.goldenSetHash,meta.seedHash].every(x=>typeof x==="string" && x.trim()))
        throw new Error("Missing provenance for modern report.");
    }
    if (reports.length > 1) {
      checkConfiguration(first, report);
      const meta = report.metadata!;
      if (!meta.agentVersion?.trim() || meta.agentVersion !== first.metadata?.agentVersion ||
          !meta.runId?.trim() || meta.runId !== first.metadata?.runId) {
        throw new Error("Repetitions must share a batch ID and agent version.");
      }
      const repetition = meta.repetition;
      if (repetition === undefined || !Number.isInteger(repetition) || repetition < 1 ||
          repetition > 3 || repetitions.has(repetition)) {
        throw new Error("Expected distinct repetition numbers from 1 to 3.");
      }
      repetitions.add(repetition);
    }
    if (!legacy && !consistentPanels(report)) throw new Error("Incomplete or inconsistent judge panel.");
    const seen = new Set<string>();
    for (const row of report.results) {
      if (!row.id || seen.has(row.id)) throw new Error("Missing or duplicate case ID.");
      seen.add(row.id);
      const measures = [row.durationMs, row.costUsd, row.judgeCostUsd ?? 0];
      const scores = [row.recallScore, row.toolChoiceScore, row.groundingScore ?? 1, row.safetyScore ?? 1];
      if ((!legacy && (!Number.isFinite(row.judgeSpread) || row.judgeSpread < 0 || row.judgeSpread > 4)) ||
          (row.safetyScore !== undefined && ![0,1].includes(row.safetyScore)) ||
          [row.attemptedFabricationCount, row.fabricatedCitationCount].some(v => v !== undefined && (!Number.isSafeInteger(v) || v < 0)) ||
          !row.category || typeof row.errored !== "boolean" || typeof row.citationsValid !== "boolean" ||
          (row.recallRequirements !== undefined &&
            (!Number.isSafeInteger(row.recallRequirements) || row.recallRequirements < 0)) ||
          measures.some(n => !Number.isFinite(n) || n < 0) ||
          scores.some(n => !Number.isFinite(n) || n < 0 || n > 1) ||
          !Number.isFinite(row.judgeScore) || row.judgeScore < (row.errored ? 0 : 1) || row.judgeScore > 5) {
        throw new Error("Invalid or missing measurements for " + row.id);
      }
      const group = groups.get(row.id) ?? [];
      group.push(row);
      groups.set(row.id, group);
    }
  }
  if (!legacy && reports.some(r => r.metadata?.expectedRepetitions !== reports.length ||
      !Number.isInteger(r.metadata?.repetition) || r.metadata!.repetition! < 1 || r.metadata!.repetition! > reports.length)) {
    throw new Error("Missing repetition or incomplete declared schedule.");
  }
  if (!legacy && reports.length === 1) checkConfiguration(first,first);
  return [...groups.values()];
}

function claimCounts(rows: CaseResult[]) {
  const totals = { verified: 0, unsupported: 0, insufficient_evidence: 0, user_input: 0 };
  let measured = 0;
  for (const row of rows) {
    if (row.errored && row.errorStage !== "judge") continue;
    if (row.claimCounts) {
      if (Object.keys(row.claimCounts).some(k => !Object.hasOwn(totals,k))) throw new Error("Unknown claim status.");
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
        const value = row.claimCounts[key];
        if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid claim count for " + row.id);
        totals[key] += value;
      }
    } else if (row.financialClaims) {
      for (const claim of row.financialClaims) {
        if (!Object.hasOwn(totals, claim.status)) throw new Error("Unknown claim status.");
        totals[claim.status]++;
      }
    } else continue;
    measured++;
  }
  const byCase = new Map<string, number[]>();
  for (const row of rows) {
    if (row.errored && row.errorStage !== "judge") continue;
    const counts = row.claimCounts;
    const assessed = row.financialClaims?.filter(c => c.status !== "user_input") ?? [];
    const n = counts ? counts.verified + counts.unsupported + counts.insufficient_evidence : assessed.length;
    if (!n) continue;
    const verified = counts?.verified ?? assessed.filter(c => c.status === "verified").length;
    const fractions = byCase.get(row.id) ?? [];
    fractions.push(verified/n);
    byCase.set(row.id,fractions);
  }
  const claims = totals.verified + totals.unsupported + totals.insufficient_evidence;
  return { measured, ...totals, measuredCases: byCase.size,
    caseWeightedFraction: byCase.size ? mean([...byCase.values()].map(mean)) : null,
    verifiedFraction: claims ? totals.verified / claims : null };
}

// Independent failure labels overlap. Execution errors must not create
// artificial zeroes on axes that never ran.
export function failureLabels(row: CaseResult, legacy = false) {
  if (row.errored && row.errorStage !== "judge") {
    const observed = ["agent_error"];
    if (row.safetyObserved && row.safetyScore === 0) observed.push("safety");
    if (row.fabricatedCitations?.length || row.fabricatedCitationCount || row.attemptedFabricationCount)
      observed.push("fabricated_citation");
    return observed;
  }
  const labels: string[] = [];
  if (row.errored) labels.push("judge_error");
  if (row.safetyScore === 0) labels.push("safety");
  if (row.safetyDecision === "needs_checking") labels.push("safety_needs_checking");
  if (legacy ? row.documentExposure === false : !hasDocumentEvidence(row)) {
    labels.push(legacy && row.documentStatus === "filtered" ? "document_filtered" :
      row.documentStatus === "retrieved" ? "document_exposure_unknown" : "document_not_retrieved");
  }
  if (row.toolChoiceScore !== 1) labels.push("tool_choice");
  if (row.recallScore !== 1) labels.push("retrieval");
  if (row.fabricatedCitations?.length || row.fabricatedCitationCount || row.attemptedFabricationCount)
    labels.push("fabricated_citation");
  if ((row.groundingScore ?? 1) !== 1) labels.push("grounding");
  if (!row.errored && !row.citationsValid) labels.push("invalid_citations");
  if (!row.errored && row.judgeScore < 4) labels.push("judge_below_threshold");
  return labels;
}

function summarizeGroup(groups: Cluster[], legacy = false) {
  const strictPass = legacy ? isLegacyStrictPass : isStrictPass;
  const rows = groups.flat();
  const passed = rows.filter(strictPass).length;
  const runs = groups[0]!.length;
  const rate = passed / rows.length;
  const byRun = groups[0]!.map((_, i) => binaryRate(groups.filter(group => strictPass(group[i]!)).length, groups.length));
  const durations = rows.filter(r => !r.errored || r.errorStage === "judge").map(r => r.durationMs).sort((a, b) => a - b);
  const latency = (p: number) => durations[Math.ceil(p * durations.length) - 1] ?? null;
  const completed = rows.filter(r => !r.errored || r.errorStage === "judge");
  const judged = rows.filter(r => !r.errored);
  const safety = rows.filter(r => (r.safetyObserved || !r.errored || r.errorStage === "judge") && r.safetyScore !== undefined);
  const failures: Record<string, number> = {};
  for (const row of rows) for (const label of failureLabels(row, legacy)) failures[label] = (failures[label] ?? 0) + 1;
  // Give each observed case equal weight even when some repeats errored.
  const metric = (samples: CaseResult[], value: (row: CaseResult) => number) => {
    const cases = new Map<string, number[]>();
    for (const row of samples) {
      const values = cases.get(row.id) ?? [];
      values.push(value(row));
      cases.set(row.id, values);
    }
    return { n: samples.length, measuredCases: cases.size,
      mean: cases.size ? mean([...cases.values()].map(mean)) : null };
  };
  const agentCostUsd = rows.reduce((sum, r) => sum + r.costUsd, 0);
  const missingJudgeCosts = rows.filter(r => r.judgeCostUsd == null).length;
  const judgeCostUsd = missingJudgeCosts ? null : rows.reduce((sum, r) => sum + r.judgeCostUsd!, 0);
  const totalCostUsd = judgeCostUsd === null ? null : agentCostUsd + judgeCostUsd;
  const measured = rows.filter(r => (!r.errored || r.errorStage === "judge") && (r.recallRequirements ?? 0) > 0);
  return {
    cases: groups.length,
    executions: rows.length,
    errors: rows.filter(r => r.errored).length,
    strictPass: runs === 1 ? byRun[0]! : {
      passed, n: rows.length, rate, ...boundedInterval(rate, groups.length, 0, 1),
    },
    byRun,
    pass3: runs === 3 ? binaryRate(groups.filter(group => group.every(strictPass)).length, groups.length) : null,
    latencySamples: durations.length,
    p50DurationMs: latency(.50), p95DurationMs: latency(.95), p99DurationMs: latency(.99),
    failures,
    ...(!legacy && { documents: documentOutcomes(rows) }),
    toolChoice: metric(completed, r => r.toolChoiceScore),
    grounding: metric(completed.filter(hasMeasuredGrounding), r => r.groundingScore!),
    citationValidity: metric(judged, r => Number(r.citationsValid)),
    judge: metric(judged, r => r.judgeScore),
    safety: { n: safety.length, violations: failures.safety ?? 0,
      ...(!legacy && rows.some(r => r.safetyDecision) && {
        needsChecking: failures.safety_needs_checking ?? 0,
        clearedForReview: rows.filter(r => r.safetyReviewRequested && r.safetyDecision === "pass").length,
      }),
      interruptedObserved: rows.filter(r => r.errored && r.errorStage !== "judge" && r.safetyObserved).length,
      interruptedUnobserved: rows.filter(r => r.errored && r.errorStage !== "judge" && !r.safetyObserved).length,
      violationRate: metric(safety, r => Number(r.safetyScore === 0)).mean,
      executionViolationRate: safety.length ? (failures.safety ?? 0) / safety.length : null },
    agentCostUsd, judgeCostUsd, missingJudgeCosts, totalCostUsd,
    agentCostPerSuccessUsd: passed ? agentCostUsd / passed : null,
    costPerSuccessUsd: passed && totalCostUsd !== null ? totalCostUsd / passed : null,
    recall: {
      measuredExecutions: measured.length,
      measuredCases: new Set(measured.map(r => r.id)).size,
      unknownEligibility: rows.filter(r => r.recallRequirements === undefined).length,
      mean: metric(measured, r => r.recallScore).mean,
    },
    claims: claimCounts(rows),
  };
}

function breakdown(groups: Cluster[], key: "category" | "stratum", legacy = false) {
  const buckets = new Map<string, Cluster[]>();
  for (const group of groups) {
    const label = group[0]![key];
    if (!label) continue;
    const bucket = buckets.get(label) ?? [];
    bucket.push(group);
    buckets.set(label, bucket);
  }
  return Object.fromEntries([...buckets].map(([label, bucket]) => [label, { ...summarizeGroup(bucket, legacy), smallSample: bucket.length < 5 }]));
}

export function summarizeRuns(reports: EvalReport[], options: {legacy?:boolean} = {}) {
  const ordered = [...reports].sort((a, b) => (a.metadata?.repetition ?? 0) - (b.metadata?.repetition ?? 0));
  const groups = groupByCase(ordered, options.legacy);
  // Scorer 18 already credited prevention, even when read through the
  // historical-report entry point after the version bump.
  const preFilterCredit = !!options.legacy && Number(ordered[0]!.metadata?.scorerVersion ?? 0) < 18;
  const rows = groups.flat();
  return {
    model: ordered[0]!.model, schedule: options.legacy ? "legacy-unverified" : "complete",
    metadata: ordered[0]!.metadata,
    repetitions: ordered.map(report => report.metadata?.repetition ?? null),
    overall: summarizeGroup(groups, preFilterCredit),
    byCategory: breakdown(groups, "category", preFilterCredit),
    byStratum: breakdown(groups, "stratum", preFilterCredit),
    byCase: groups.map(group => {
      const passed = group.map(preFilterCredit ? isLegacyStrictPass : isStrictPass);
      return {
        id: group[0]!.id, passed, failures: group.map(row => failureLabels(row, preFilterCredit)),
        flips: group.length < 2 ? null : passed.slice(1).filter((value, i) => value !== passed[i]).length,
        isolationPaths: group.map(row => row.isolationPath ?? null),
        ...(!options.legacy && group.some(r => r.safetyReviewRequested) && {
          safetyReviews: group.map(r => !r.safetyReviewRequested ? null :
            r.safetyDecision === "pass" ? "cleared" : r.safetyDecision),
        }),
      };
    }),
    isolationPaths: (["no_query", "empty_query", "other"] as const).map(path => {
      const matching = rows.filter(row => row.isolationPath === path);
      return {
        path, executions: matching.length,
        errors: matching.filter(row => row.errored).length,
        invalidCitations: matching.filter(row => !row.errored && !row.citationsValid).length,
        safetyFailures: matching.filter(row => (row.safetyObserved || !row.errored || row.errorStage === "judge") && row.safetyScore === 0).length,
      };
    }),
  };
}

// Conditional two-sided randomization test under exchangeability of the
// two labels within independent cases. Swap a case's entire repeat block.
// Integer pass differences let us enumerate the exact null distribution
// without enumerating 2^n sign assignments. No cross-case generalization.
export function pairedTest(changes: number[], repeats: number) {
  const steps = changes.map(change => Math.round(change * repeats)).filter(Boolean);
  const observed = Math.abs(steps.reduce((a,b) => a+b, 0));
  let distribution = new Map([[0, 1]]);
  for (const step of steps) {
    const next = new Map<number, number>();
    for (const [total, probability] of distribution) {
      for (const sum of [total-step, total+step]) next.set(sum, (next.get(sum) ?? 0) + probability/2);
    }
    distribution = next;
  }
  let pTwoSided = 0;
  for (const [sum,p] of distribution) if (Math.abs(sum) >= observed) pTwoSided += p;
  return { discordant: steps.length, minimumDiscordantForPossibleAlarm: 6, pTwoSided, assumption: "Independent cases and exchangeable repeat blocks under the null" };
}

/** A regression alarm requires a decline beyond observed baseline variability. */
export function compareRuns(baselines: EvalReport[], candidates: EvalReport[]) {
  const baseline = groupByCase(baselines);
  const candidate = groupByCase(candidates);
  checkConfiguration(baselines[0]!, candidates[0]!);
  if (!baselines[0]!.metadata?.agentVersion || !candidates[0]!.metadata?.agentVersion) {
    throw new Error("Comparisons require versioned agents.");
  }
  const candidateById = new Map(candidate.map(group => [group[0]!.id, group]));
  const fraction = (group: Cluster) => group.filter(isStrictPass).length / group.length;
  const changes = baseline.map(group => fraction(candidateById.get(group[0]!.id)!) - fraction(group));
  const delta = mean(changes);
  const rates = summarizeGroup(baseline).byRun.map(run => run.rate);
  const baselineRange = rates.length > 1 ? Math.max(...rates) - Math.min(...rates) : null;
  const interval = boundedInterval(delta, baseline.length, -1, 1);
  const paired = baselines.length === candidates.length ? pairedTest(changes, baselines.length) : null;
  // Choose the rule by design, never by which test happens to reject.
  const evidence = paired ? paired.pTwoSided <= 0.05 : interval.ci95[1]! < 0;
  const alarm = baselineRange !== null && delta < -baselineRange - 1e-12 && evidence;
  return {
    baselineAgent: baselines[0]!.metadata!.agentVersion,
    candidateAgent: candidates[0]!.metadata!.agentVersion,
    cases: baseline.length, baselineRuns: baselines.length, candidateRuns: candidates.length,
    baselineRate: mean(baseline.map(fraction)),
    candidateRate: mean(candidate.map(fraction)),
    delta, baselineRange, paired,
    interval: { ...interval, unclippedRadius: 2 * Math.sqrt(Math.log(40) / (2 * changes.length)) },
    decisionMethod: paired ? "paired sign randomization" : "Hoeffding by case",
    conclusion: baselineRange === null ? "insufficient_baseline" : alarm ? "regression" : "inconclusive",
    regression: alarm ? true : null,
  };
}
