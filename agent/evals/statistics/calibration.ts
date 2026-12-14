import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import type { CaseResult, EvalReport } from "../types.js";
import { groupByCase } from "./index.js";

const sampleSize = z.number().int().min(30).max(50);

const reviewSchema = z.strictObject({
  id: z.string(),
  evidence: z.record(z.string(), z.unknown()),
  score: z.number().int().min(1).max(5).nullable(),
  citationsValid: z.boolean().nullable(),
  abstain: z.boolean(),
  notes: z.string(),
});

const sheetSchema = z.strictObject({
  requested: sampleSize,
  reviews: z.array(reviewSchema).max(50),
});

function blindEvidence(row: CaseResult) {
  if (!row.answerText?.trim() || !row.question?.trim() || !row.rubric?.trim() ||
      typeof row.judgeCitationsValid !== "boolean" || !Array.isArray(row.toolEvidence)) {
    throw new Error("Calibration requires modern private reports with evidence, rubrics and raw judge decisions.");
  }
  // Explicit allowlist. Never copy a judge verdict, scorer flags or model metadata.
  return {
    question: row.question,
    rubric: row.rubric,
    priorTurns: row.priorTurns ?? [],
    answer: row.answerText,
    toolCalls: row.toolCalls,
    toolResults: row.toolEvidence,
    toolErrors: row.toolErrors ?? null,
    proposals: row.createdProposals ?? null,
  };
}

function selectAnswers(reports: EvalReport[], requested: number) {
  if (!sampleSize.safeParse(requested).success) throw new Error("Request 30 to 50 answers.");
  const pool = groupByCase(reports).flatMap(group => group.flatMap((row, i) => {
    if (row.errored) return [];
    const evidence = blindEvidence(row);
    const report = reports[i]!;
    const id = createHash("sha256")
      .update(JSON.stringify([report.runAt, report.metadata, row.id, evidence]))
      .digest("hex");
    return [{ id, row, evidence }];
  }));
  // Stable shuffle independent of grades. Prefer coverage of distinct cases, then
  // allow a different answer to an already sampled case from another repetition.
  pool.sort((a, b) => a.id.localeCompare(b.id));
  const usedAnswers = new Set<string>();
  const usedCases = new Set<string>();
  const primary: typeof pool = [], additional: typeof pool = [];
  for (const item of pool) {
    const answer = item.row.answerText.trim();
    if (usedAnswers.has(answer)) continue;
    usedAnswers.add(answer);
    (usedCases.has(item.row.id) ? additional : primary).push(item);
    usedCases.add(item.row.id);
  }
  return [...primary, ...additional].slice(0, requested);
}

/** Private only. A blank sheet is never counted as completed human grading. */
export function blindReviews(reports: EvalReport[], requested = 40): z.infer<typeof sheetSchema> {
  const sample = selectAnswers(reports, requested);
  return {
    requested,
    reviews: sample.map(({ id, evidence }) => ({
      id, evidence, score: null, citationsValid: null, abstain: false, notes: "",
    })),
  };
}

type Pair = [judge: number, human: number];

// Squared distance gives quadratic weights for ordinal scores. For a binary
// decision, the same calculation reduces to ordinary unweighted Cohen's kappa.
function agreement(pairs: Pair[]) {
  const n = pairs.length;
  const exact = pairs.filter(([judge, human]) => judge === human).length;
  const observed = pairs.reduce((sum, [judge, human]) => sum + (judge - human) ** 2, 0);
  let expected = 0;
  for (const [judge] of pairs) {
    for (const [, human] of pairs) expected += (judge - human) ** 2;
  }
  return {
    n, exact, agreement: n ? exact / n : null,
    kappa: expected ? 1 - n * observed / expected : null,
  };
}

/** Match labels to the exact blinded evidence and return only aggregate scores and opaque IDs. */
export function calibrate(reports: EvalReport[], labels: unknown) {
  const parsed = sheetSchema.safeParse(labels);
  if (!parsed.success) throw new Error("Invalid review sheet or labels.");
  const sample = selectAnswers(reports, parsed.data.requested);
  const remaining = new Map(sample.map(item => [item.id, item]));
  const decisions: Pair[] = [];
  const citations: Pair[] = [];
  const ordinal: Pair[] = [];
  const disagreements: { id: string; decision: boolean; citation: boolean; score: boolean }[] = [];
  let abstained = 0;
  for (const { id, evidence, score, citationsValid, abstain } of parsed.data.reviews) {
    const item = remaining.get(id);
    if (!item || !isDeepStrictEqual(item.evidence, evidence)) {
      throw new Error("Duplicate or unknown review ID, changed source or edited evidence.");
    }
    remaining.delete(id);
    if (abstain) {
      if (score !== null || citationsValid !== null) throw new Error("Abstentions must have empty grades.");
      abstained++;
      continue;
    }
    if (score === null || citationsValid === null) continue;
    const row = item.row;
    const judgePass = row.judgeScore >= 4 && row.judgeCitationsValid;
    const humanPass = score >= 4 && citationsValid;
    decisions.push([Number(judgePass), Number(humanPass)]);
    citations.push([Number(row.judgeCitationsValid), Number(citationsValid)]);
    // An averaged, non-integer judge score is not an observed 1–5 category.
    const integerScore = Number.isInteger(row.judgeScore);
    if (integerScore) ordinal.push([row.judgeScore, score]);
    const decision = judgePass !== humanPass;
    const citation = row.judgeCitationsValid !== citationsValid;
    const scoreDiffers = integerScore && row.judgeScore !== score;
    if (decision || citation || scoreDiffers) {
      disagreements.push({ id, decision, citation, score: scoreDiffers });
    }
  }
  return {
    requested: parsed.data.requested,
    sampled: sample.length,
    graded: decisions.length,
    abstained,
    missing: sample.length - decisions.length - abstained,
    minimumGraded: decisions.length >= 30,
    decision: agreement(decisions),
    citation: agreement(citations),
    ordinal: { ...agreement(ordinal), weighting: "quadratic", excludedFractional: decisions.length - ordinal.length },
    disagreements,
  };
}
