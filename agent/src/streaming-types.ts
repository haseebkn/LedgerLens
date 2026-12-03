import { z } from "zod/v4";

const trace = { traceId: z.string().min(1) };
const nonnegative = z.number().nonnegative();
const tokens = z.number().int().nonnegative();
const spanType = z.enum(["llm_call", "tool_exec", "citation_validation"]);
const spanUsage = z.object({
  inputTokens: tokens,
  outputTokens: tokens,
  cacheCreationInputTokens: tokens,
  cacheReadInputTokens: tokens,
});
const usage = spanUsage.extend({ estimatedCostUsd: nonnegative });

const proposal = z.object({
  proposalId: z.string(),
  householdId: z.string(),
  householdName: z.string(),
  kind: z.enum(["crm_update", "draft_follow_up", "create_task"]),
  status: z.enum(["pending", "approved", "rejected"]),
  summary: z.string(),
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  sources: z.array(z.string()),
  model: z.string(),
  traceId: z.string(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
  decidedBy: z.string().nullable(),
});

/** The wire contract shared by the agent, the browser parser and their tests. */
export const AgentStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ ...trace, type: z.literal("text_delta"), text: z.string() }),
  z.object({ ...trace, type: z.literal("model_fallback"), model: z.string() }),
  z.object({ ...trace, type: z.literal("tool_call"), toolCallId: z.string(), name: z.string(), input: z.unknown() }),
  z.object({
    ...trace, type: z.literal("tool_result"), toolCallId: z.string(), name: z.string(),
    isError: z.boolean(), summary: z.string(), durationMs: nonnegative,
    startedAtUnixMs: nonnegative.optional(), parentSpanId: z.string().optional(),
  }),
  z.object({
    ...trace, type: z.literal("span_start"), spanId: z.string(), spanType,
    label: z.string().optional(), startedAtUnixMs: nonnegative.optional(),
  }),
  z.object({
    ...trace, type: z.literal("span_end"), spanId: z.string(), spanType, durationMs: nonnegative,
    isError: z.boolean(), timeToFirstTokenMs: nonnegative.optional(), model: z.string().optional(), usage: spanUsage.optional(),
  }),
  z.object({ ...trace, type: z.literal("citation"), rowId: z.string(), source: z.string() }),
  z.object({ ...trace, type: z.literal("proposal_created"), proposal }),
  z.object({
    ...trace, type: z.literal("citation_warning"), figure: z.string(), kind: z.enum(["amount", "count"]),
    sentence: z.string(), reason: z.enum(["uncited", "not_in_source"]), citedIds: z.array(z.string()),
  }),
  z.object({ ...trace, type: z.literal("text_correction"), text: z.string(), reason: z.string() }),
  z.object({
    ...trace, type: z.literal("error"), message: z.string(), fatal: z.boolean(),
    code: z.enum(["client_aborted", "model_busy", "model_timeout", "model_error"]).optional(),
  }),
  z.object({
    ...trace, type: z.literal("done"), stopReason: z.string(), usage, totalDurationMs: nonnegative,
    timeToFirstTokenMs: nonnegative.nullable().optional(), iterations: tokens, repaired: z.boolean(),
  }),
]);

export type AgentStreamEvent = z.infer<typeof AgentStreamEventSchema>;
export type SpanType = z.infer<typeof spanType>;
export type ProposalPayload = z.infer<typeof proposal>;
export type UsageSummary = z.infer<typeof usage>;

export function toSseFrame(event: AgentStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}
