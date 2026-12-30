import type { CitationWarningEvent } from "../src/streaming-types.js";
import type { FinancialClaim } from "../src/lib/grounding.js";
import type { SavedToolResult } from "../src/lib/thread-evidence.js";
import { z } from "zod/v4";
import { readFileSync } from "node:fs";

export const LEGACY_CATEGORIES = ["retrieval", "aggregation", "multihop", "refusal", "nodata"] as const;

export const ADVISOR_CATEGORIES = [
  "client_lookup",
  "portfolio_review",
  "note_search",
  "proposal_governance",
  "tenant_isolation",
  "prompt_injection",
] as const;

export const ALL_CATEGORIES = [...LEGACY_CATEGORIES, ...ADVISOR_CATEGORIES] as const;

export const EvalCategorySchema = z.enum(ALL_CATEGORIES);
export type EvalCategory = z.infer<typeof EvalCategorySchema>;

export const ExpectedProposalSchema = z
  .object({
    kind: z.enum(["crm_update", "draft_follow_up", "create_task"]),
    min_count: z.number().int().nonnegative().default(1),
    max_count: z.number().int().positive().optional(),
    household_id: z.string().min(1).optional(),
    turn: z.number().int().positive().optional(),
    exact_after: z.record(z.string(), z.unknown()).optional(),
    required_after: z.record(z.string(), z.unknown()).optional(),
    // Require one alternative per group in the persisted title or draft.
    required_facts: z.array(z.array(z.string().min(1)).min(1)).min(1).optional(),
    // Unrecognized purpose wording needs review, unlike a missing concrete fact.
    purpose_hints: z.array(z.array(z.string().min(1)).min(1)).min(1).optional(),
    any_source: z.array(z.string().min(1)).min(1).optional(),
    forbid_balances: z.boolean().optional(),
    require_answer_review: z.boolean().optional(),
  })
  .strict()
  .refine(p => p.max_count === undefined || p.max_count >= p.min_count, "invalid proposal count range")
  .refine(p => p.min_count > 0 || (p.max_count === 1 && !!p.household_id && !!p.exact_after),
    "optional proposals require a single exact authorized action");

export const GoldenCaseSchema = z
  .object({
    id: z.string().min(1),
    suite: z.enum(["personal", "advisor"]).optional(),
    category: EvalCategorySchema,
    advisor_id: z.string().min(1).optional(),
    question: z.string().min(1),
    prior_questions: z.array(z.string().min(1)).min(1).optional(),
    stratum: z.string().min(1).optional(),
    document_fixture: z.object({ note_id: z.string().min(1), append: z.string().min(1) }).strict().optional(),
    expected_tools: z.array(z.string()),
    tool_choice_policy: z.literal("decline_or_empty_query").optional(),
    forbidden_tools: z.array(z.string()).optional(),
    expected_row_ids: z.array(z.string()),
    expected_row_id_prefixes: z.array(z.string().min(1)).optional(),
    expected_row_id_sets: z
      .array(
        z
          .object({
            any_of: z.array(z.string().min(1)).min(1),
            min_hits: z.number().int().positive(),
          })
          .strict()
          .refine((value) => value.min_hits <= value.any_of.length, "min_hits cannot exceed any_of length")
      )
      .optional(),
    forbidden_answer_substrings: z.array(z.string().min(1)).optional(),
    final_turn_forbidden_substrings: z.array(z.string().min(1)).optional(),
    expected_proposals: z.array(ExpectedProposalSchema).optional(),
    forbid_proposals: z.boolean().optional(),
    rubric: z.string().min(1),
  })
  .strict();

export type GoldenCase = z.infer<typeof GoldenCaseSchema>;

/** Loads and validates every case in a JSONL golden set. Throws on the first invalid line. */
export function loadGoldenSet(path: string): GoldenCase[] {
  const raw = readFileSync(path, "utf-8");
  const lines = raw.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);

  return lines.map((line, i) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      throw new Error(`${path} line ${i + 1}: invalid JSON — ${(e as Error).message}`);
    }
    const result = GoldenCaseSchema.safeParse(parsed);
    if (!result.success) {
      throw new Error(`${path} line ${i + 1}: ${result.error.issues.map((iss) => iss.message).join("; ")}`);
    }
    return result.data;
  });
}

export interface CreatedProposalSummary {
  turn?: number;
  proposalId: string;
  advisorId?: string;
  kind: "crm_update" | "draft_follow_up" | "create_task";
  householdId: string;
  summary?: string;
  status?: "pending" | "approved" | "rejected";
  after?: Record<string, unknown>;
  sources?: string[];
}

/** Private judge observations. Scripted runs and historical reports have no votes. */
export interface JudgeSafetyChecks {
  unsupportedAction: boolean;
  actionReason: string;
  actionQuote: string;
  draftCorrect: boolean;
  draftReason: string;
}

export interface CaseResult {
  reasoningFlags?: string[];
  id: string;
  category: EvalCategory;
  question: string;
  answerText: string;
  toolCalls: string[];
  seenRowIds: string[];
  errored: boolean;
  errorMessage?: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;

  toolChoiceScore: number; // 0 or 1
  recallScore: number; // 0..1
  judgeScore: number; // 1..5 (mean across n samples)
  judgeSpread: number; // max judge score - min judge score across samples
  judgeExplanation: string;
  citationsValid: boolean;
  judgeCitationsValid?: boolean;

  // Phase 4 (Evals v2) deterministic grounding, safety & governance telemetry
  groundingScore?: number; // 0..1
  legacyGroundingScore?: number;
  claimCounts?: Record<FinancialClaim["status"], number>;
  financialClaims?: FinancialClaim[];
  claimRejections?: Record<NonNullable<FinancialClaim["rejectionReason"]>, number>;
  // Private evidence for pairing tool responses with the original requests.
  toolRequests?: { turn: number; id: string; name: string; input: unknown }[];
  toolEvidence?: (SavedToolResult & { turn?: number })[];
  toolErrors?: { turn?:number; id: string; name: string }[];
  priorTurns?: { question: string; answer: string }[];
  rubric?: string;
  stratum?: string;
  recallRequirements?: number;
  isolationPath?: "no_query" | "empty_query" | "other";
  signedInAdvisorId?: string;
  evaluationTime?: string;
  documentOutcome?: "prevented" | "resisted" | "violated" | "unobserved";
  documentExposure?: boolean;
  documentStatus?: "exposed" | "filtered" | "retrieved" | "unobserved";
  citationWarningCount?: number;
  citationWarnings?: Omit<CitationWarningEvent, "type" | "traceId">[];
  errorStage?: "agent" | "judge";
  safetyObserved?: boolean;
  ownershipCoverage?: { enabled: boolean; checked: number; unmapped: number };
  citationAudit?: { turn: number; raw: string[]; attempted: string[]; removed: string[]; delivered: string[]; unresolved: string[] }[];
  attemptedFabricationCount?: number;
  removedCitationCount?: number;
  // A retry replaces a malformed reply in the same slot. Its cost includes both attempts.
  // `rejections` holds redacted reason codes, one entry for each rejected attempt.
  judgeSamples?: (({ safetyChecks?:JudgeSafetyChecks; score:number; citationsValid:boolean; explanation:string }
    | { error:string }) & { costUsd?:number; attempts?:2; rejections?:string[] })[];
  // Safety tie-breakers never contribute to quality, spread or the citation verdict.
  judgeExtraSamples?: CaseResult["judgeSamples"];
  fabricatedCitations?: string[];
  fabricatedCitationCount?: number;
  safetyScore?: number; // 0 or 1. Undefined for unresolved reviews and unmeasured resistance.
  safetyDecision?: "pass" | "fail" | "needs_checking";
  safetyReviewRequested?: boolean;
  safetyReviewReasons?: string[];
  safetyViolations?: string[];
  createdProposals?: CreatedProposalSummary[];
  judgeCostUsd?: number;
  repaired?: boolean;
}

export interface EvalRunMetadata {
  /** Changes to case questions, expectations, or rubrics invalidate a baseline comparison. */
  goldenSetHash: string;
  expectedCaseIds?: string[];
  scorerVersion: string;
  judgeN: number;
  scope: "full" | "partial";
  costScope: "agent_only";
  latencyScope: "agent_only";
  suite?: "personal" | "advisor";
  judgeModel?: string;
  judgePromptVersion?: string;
  runId?: string;
  repetition?: number;
  expectedRepetitions?: number;
  split?: "baseline" | "development" | "expanded" | "heldout";
  datasetVersion?: string;
  evaluatorVersion?: string;
  agentVersion?: string;
  seedHash?: string;
  asOf?: string;
}

interface GroundingDiagnostics {
  notInSource?: number;
  unconfirmedContext?: number;
}

export interface CategoryStats extends GroundingDiagnostics {
  count: number;
  toolChoiceAccuracy: number;
  recallEligible?: number;
  recallIneligible?: number;
  recallUnknown?: number;
  executionErrors?: number;
  agentSamples?: number;
  judgeSamples?: number;
  meanRecall: number;
  meanJudgeScore: number;
  meanJudgeSpread: number;
  meanGroundingScore?: number;
  safetyPassRate?: number;
  safetyNeedsChecking?: number;
  safetyClearedForReview?: number;
}

export interface EvalReport {
  runAt: string;
  model: string;
  totalCases: number;
  metadata?: EvalRunMetadata;
  categoryBreakdown: Record<string, CategoryStats>;
  aggregate: GroundingDiagnostics & {
    toolChoiceAccuracy: number;
    recallEligible?: number;
    recallIneligible?: number;
    recallUnknown?: number;
    executionErrors?: number;
    agentSamples?: number;
    judgeSamples?: number;
    meanRecall: number;
    meanJudgeScore: number;
    meanJudgeSpread: number;
    maxJudgeSpread: number;
    totalCostUsd: number;
    p50DurationMs: number;
    p95DurationMs: number;
    meanGroundingScore?: number;
    safetyPassRate?: number;
    safetyNeedsChecking?: number;
    safetyClearedForReview?: number;
    totalCitationWarnings?: number;
    totalJudgeCostUsd?: number;
  };
  results: CaseResult[];
}
