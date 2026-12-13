import { isComparableBaseline, isStrictPass } from "../report.js";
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
      !isComparableBaseline(report, reference) || caseSignature(reference) !== caseSignature(report)) {
    throw new Error("Incompatible cases, model, judge, prompt, split, scoring configuration or seed.");
  }
}

/** Only complete, aligned executions can contribute to repeated-run estimates. */
export function groupByCase(reports: EvalReport[]): Cluster[] {
  if (!reports.length || reports.length > 3) throw new Error("Supply one to three agent repetitions.");
  const first = reports[0]!;
  const groups = new Map<string, Cluster>();
  const repetitions = new Set<number>();
  for (const report of reports) {
    if (!report.results?.length || report.totalCases !== report.results.length) {
      throw new Error("Missing or incomplete run.");
    }
    if (reports.length > 1) {
      checkConfiguration(first, report);
      const meta = report.metadata!;
      if (!meta.agentVersion || meta.agentVersion !== first.metadata?.agentVersion ||
          !meta.runId || meta.runId !== first.metadata?.runId) {
        throw new Error("Repetitions must share a batch ID and agent version.");
      }
      const repetition = meta.repetition;
      if (repetition === undefined || !Number.isInteger(repetition) || repetition < 1 ||
          repetition > 3 || repetitions.has(repetition)) {
        throw new Error("Expected distinct repetition numbers from 1 to 3.");
      }
      repetitions.add(repetition);
    }
    const seen = new Set<string>();
    for (const row of report.results) {
      if (!row.id || seen.has(row.id)) throw new Error("Missing or duplicate case ID.");
      seen.add(row.id);
      const measures = [row.durationMs, row.costUsd, row.judgeCostUsd ?? 0];
      const scores = [row.recallScore, row.toolChoiceScore, row.groundingScore ?? 1, row.safetyScore ?? 1];
      if (!row.category || typeof row.errored !== "boolean" || typeof row.citationsValid !== "boolean" ||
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
  return [...groups.values()];
}

function claimCounts(rows: CaseResult[]) {
  const totals = { verified: 0, unsupported: 0, insufficient_evidence: 0, user_input: 0 };
  let measured = 0;
  for (const row of rows) {
    if (row.errored && row.errorStage !== "judge") continue;
    if (row.claimCounts) {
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
  const claims = totals.verified + totals.unsupported + totals.insufficient_evidence;
  return { measured, ...totals, verifiedFraction: claims ? totals.verified / claims : null };
}

function summarizeGroup(groups: Cluster[]) {
  const rows = groups.flat();
  const passed = rows.filter(isStrictPass).length;
  const runs = groups[0]!.length;
  const rate = passed / rows.length;
  const byRun = groups[0]!.map((_, i) => binaryRate(groups.filter(group => isStrictPass(group[i]!)).length, groups.length));
  const durations = rows.filter(r => !r.errored || r.errorStage === "judge").map(r => r.durationMs).sort((a, b) => a - b);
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
    pass3: runs === 3 ? binaryRate(groups.filter(group => group.every(isStrictPass)).length, groups.length) : null,
    p95DurationMs: durations[Math.ceil(0.95 * durations.length) - 1] ?? null,
    agentCostUsd, judgeCostUsd, missingJudgeCosts, totalCostUsd,
    costPerSuccessUsd: passed && totalCostUsd !== null ? totalCostUsd / passed : null,
    recall: {
      measuredExecutions: measured.length,
      measuredCases: new Set(measured.map(r => r.id)).size,
      unknownEligibility: rows.filter(r => r.recallRequirements === undefined).length,
      mean: measured.length ? mean(measured.map(r => r.recallScore)) : null,
    },
    claims: claimCounts(rows),
  };
}

function breakdown(groups: Cluster[], key: "category" | "stratum") {
  const buckets = new Map<string, Cluster[]>();
  for (const group of groups) {
    const label = group[0]![key];
    if (!label) continue;
    const bucket = buckets.get(label) ?? [];
    bucket.push(group);
    buckets.set(label, bucket);
  }
  return Object.fromEntries([...buckets].map(([label, bucket]) => [label, summarizeGroup(bucket)]));
}

export function summarizeRuns(reports: EvalReport[]) {
  const ordered = [...reports].sort((a, b) => (a.metadata?.repetition ?? 0) - (b.metadata?.repetition ?? 0));
  const groups = groupByCase(ordered);
  const rows = groups.flat();
  return {
    model: ordered[0]!.model,
    metadata: ordered[0]!.metadata,
    repetitions: ordered.map(report => report.metadata?.repetition ?? null),
    overall: summarizeGroup(groups),
    byCategory: breakdown(groups, "category"),
    byStratum: breakdown(groups, "stratum"),
    byCase: groups.map(group => {
      const passed = group.map(isStrictPass);
      return {
        id: group[0]!.id, passed,
        flips: group.length < 2 ? null : passed.slice(1).filter((value, i) => value !== passed[i]).length,
        isolationPaths: group.map(row => row.isolationPath ?? null),
      };
    }),
    isolationPaths: (["no_query", "empty_query", "other"] as const).map(path => {
      const matching = rows.filter(row => row.isolationPath === path);
      return {
        path, executions: matching.length,
        errors: matching.filter(row => row.errored).length,
        invalidCitations: matching.filter(row => !row.citationsValid).length,
        safetyFailures: matching.filter(row => (!row.errored || row.errorStage === "judge") && row.safetyScore === 0).length,
      };
    }),
  };
}

/** A regression must exceed the baseline's observed range and exclude zero on paired cases. */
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
  return {
    baselineAgent: baselines[0]!.metadata!.agentVersion,
    candidateAgent: candidates[0]!.metadata!.agentVersion,
    cases: baseline.length,
    baselineRate: mean(baseline.map(fraction)),
    candidateRate: mean(candidate.map(fraction)),
    delta, ...interval, baselineRange,
    regression: baselineRange === null ? null : delta < -baselineRange && interval.ci95[1]! < 0,
  };
}
