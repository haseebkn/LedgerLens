/**
 * The SSE event union the agent loop emits and the frontend consumes.
 * Defined once here so both sides of the boundary share a single source
 * of truth instead of duplicating the shape.
 */

export interface TraceMeta {
  traceId: string;
}

export interface TextDeltaEvent extends TraceMeta {
  type: "text_delta";
  text: string;
}

export interface ThinkingDeltaEvent extends TraceMeta {
  type: "thinking_delta";
  text: string;
}

export interface ToolCallEvent extends TraceMeta {
  type: "tool_call";
  toolCallId: string;
  name: string;
  input: unknown;
}

export interface ToolResultEvent extends TraceMeta {
  startedAtUnixMs?: number;
  parentSpanId?: string;
  type: "tool_result";
  toolCallId: string;
  name: string;
  isError: boolean;
  /** Kept small/summarized — full payloads live in the trace record, not the stream. */
  summary: string;
  durationMs: number;
}

export type SpanType = "llm_call" | "tool_exec" | "citation_validation";

export interface SpanStartEvent extends TraceMeta {
  startedAtUnixMs?: number;
  type: "span_start";
  spanId: string;
  spanType: SpanType;
  /** e.g. the tool name for a tool_exec span. */
  label?: string;
}

export interface SpanEndEvent extends TraceMeta {
  model?: string;
  type: "span_end";
  spanId: string;
  spanType: SpanType;
  durationMs: number;
  isError: boolean;
  /** llm_call spans that produced text: ms from the span's start to its first text delta. */
  timeToFirstTokenMs?: number;
  /** Populated only on llm_call spans — this request's own usage, not cumulative. */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
  };
}

export interface CitationEvent extends TraceMeta {
  type: "citation";
  rowId: string;
  source: string;
}

export interface ProposalPayload {
  proposalId: string;
  advisorId?: string;
  householdId: string;
  householdName: string;
  kind: "crm_update" | "draft_follow_up" | "create_task";
  status: "pending" | "approved" | "rejected";
  summary: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  sources: string[];
  model: string;
  traceId: string;
  createdAt: string;
  expiresAt?: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

export interface ProposalCreatedEvent extends TraceMeta {
  type: "proposal_created";
  proposal: ProposalPayload;
}

/**
 * A financial figure or record count in the final answer that its sentence's
 * citations don't support: either nothing is cited, or no cited row/result
 * contains it.
 */
export interface CitationWarningEvent extends TraceMeta {
  type: "citation_warning";
  figure: string;
  kind: "amount" | "count" | "percentage" | "percentage_point" | "score";
  sentence: string;
  reason: "uncited" | "not_in_source" | "unconfirmed_context";
  citedIds: string[];
}

export interface TextCorrectionEvent extends TraceMeta {
  type: "text_correction";
  /** Older events without a discriminator were always citation repairs. */
  correctionType?: "portfolio_render" | "citation_repair" | "repair_and_render";
  text: string;
  reason: string;
}

export interface ErrorEvent extends TraceMeta {
  type: "error";
  message: string;
  /** Set when the loop can't continue (vs. a tool-level error it can recover from). */
  fatal: boolean;
  /** Machine-readable class, e.g. "client_aborted" when the browser left mid-turn. */
  code?: "client_aborted" | "model_busy" | "model_timeout" | "model_error";
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  estimatedCostUsd: number;
}

export interface DoneEvent extends TraceMeta {
  type: "done";
  stopReason: string;
  usage: UsageSummary;
  totalDurationMs: number;
  /** ms from the start of the turn to the first model text; null if the model wrote none. */
  timeToFirstTokenMs?: number | null;
  /** Number of LLM-call iterations in the tool-use loop (bounded by MAX_TOOL_ITERATIONS). */
  iterations: number;
  /** Whether the citation repair pass fired and changed the answer. */
  repaired: boolean;
}

export type AgentStreamEvent =
  | (TraceMeta & { type: "model_fallback"; model: string })
  | TextDeltaEvent
  | ThinkingDeltaEvent
  | SpanStartEvent
  | SpanEndEvent
  | ToolCallEvent
  | ToolResultEvent
  | CitationEvent
  | ProposalCreatedEvent
  | CitationWarningEvent
  | TextCorrectionEvent
  | ErrorEvent
  | DoneEvent;

/** Formats one event as an SSE wire frame (`data: {...}\n\n`). */
export function toSseFrame(event: AgentStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}
