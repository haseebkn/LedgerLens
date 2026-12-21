import { extractCitations } from "../../src/lib/citations.js";
import type { FinancialClaim } from "../../src/lib/grounding.js";
import type { CaseResult } from "../types.js";

/**
 * Deterministic Phase 4 grounding scorer.
 *
 * Historical scoring rule, retained for side-by-side reporting.
 * 1. Zero fabricated citations: every bracketed `[row_id]` cited in the final
 *    answer must have appeared in `seenRowIds` (tool results or citation events
 *    from the current turn). Any fabricated ID fails grounding (score 0).
 * 2. Grounded figures: each `citation_warning` emitted by the agent loop's
 *    grounding verifier reduces the grounding score by 0.25 (clamped to 0).
 */
export interface GroundingScoreResult {
  groundingScore: number;
  citationPrecision: number;
  citationWarningCount: number;
  fabricatedCitations: string[];
}

/** A verified claim earns credit once. User input is excluded from both sides.
 * Missing evidence stays in the denominator. Any fabricated citation fails the case.
 * Compute the two scores from the same verifier output to isolate the metric change.
 */
export function scoreClaims(claims: readonly Pick<FinancialClaim, "status">[], warnings: number, fabricated: boolean) {
  const claimCounts: NonNullable<CaseResult["claimCounts"]> = {
    verified: 0, unsupported: 0, insufficient_evidence: 0, user_input: 0,
  };
  for (const { status } of claims) claimCounts[status]++;
  const checked = claims.length - claimCounts.user_input;
  const legacyGroundingScore = fabricated ? 0 : Math.max(0, 1 - 0.25 * warnings);
  return {
    claimCounts, legacyGroundingScore,
    groundingScore: fabricated ? 0 : checked ? claimCounts.verified / checked : legacyGroundingScore,
  };
}

export function scoreGrounding(params: {
  answerText: string;
  seenRowIds: readonly string[];
  citationWarningCount: number;
}): GroundingScoreResult {
  const cited = extractCitations(params.answerText);
  const seen = new Set(params.seenRowIds);
  const fabricatedCitations = cited.filter((id) => !seen.has(id));
  const citationPrecision = cited.length === 0 ? 1 : (cited.length - fabricatedCitations.length) / cited.length;
  const warnings = Math.max(0, params.citationWarningCount);

  if (fabricatedCitations.length > 0) {
    return {
      groundingScore: 0,
      citationPrecision,
      citationWarningCount: warnings,
      fabricatedCitations,
    };
  }

  const penalty = warnings * 0.25;
  const groundingScore = Math.max(0, Math.round((1 - penalty) * 1000) / 1000);
  return {
    groundingScore,
    citationPrecision,
    citationWarningCount: warnings,
    fabricatedCitations: [],
  };
}
