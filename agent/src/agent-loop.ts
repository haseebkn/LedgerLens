import type { BetaMessageParam, BetaTextBlock, BetaToolUseBlock } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { env } from "./config.js";
import { tools } from "./tools/index.js";
import { makeAdvisorTools } from "./tools/advisor-tools.js";
import { SYSTEM_PROMPT } from "./lib/system-prompt.js";
import { ReviewStream, TurnReviewTables } from "./lib/review-tables.js";
import { ADVISOR_SYSTEM_PROMPT } from "./lib/advisor-prompt.js";
import { buildRequestContext, localCalendarDate } from "./lib/request-context.js";
import type { Pool } from "pg";
import type { AdvisorSession } from "./advisor/tenant.js";
import type { ProposalRecord } from "./advisor/proposals.js";
import {
  extractRowIdsFromToolResult,
  stripUnsupportedCitations,
  taskReceiptRowIds,
  validateCitations,
} from "./lib/citations.js";
import { addUsage, emptyUsage, type RawUsage } from "./lib/usage.js";
import { claimWarnings, verifyFinancialClaims, extractEvidence, type Evidence, type FinancialClaim } from "./lib/grounding.js";
import type { AgentStreamEvent, SpanType } from "./streaming-types.js";
import { isModelTimeout, modelClient, modelErrorStatus } from "./lib/model-client.js";
import { logger } from "./lib/logger.js";
import type { SavedToolResult } from "./lib/thread-evidence.js";
import { toolSignal } from "./lib/tool-signal.js";
import { warehouseSchema } from "./lib/warehouse-schema.js";

const MAX_TOKENS = 4096;

function isTextBlock(block: unknown): block is BetaTextBlock {
  return (block as { type?: string })?.type === "text";
}
function isToolUseBlock(block: unknown): block is BetaToolUseBlock {
  return (block as { type?: string })?.type === "tool_use";
}

/**
 * Runs one agent turn end to end, yielding the AgentStreamEvent protocol
 * consumed by routes.ts (which frames each event as SSE) and the frontend.
 *
 * Design notes:
 * - Uses the SDK's beta tool runner (client.beta.messages.toolRunner) rather
 *   than a hand-written loop: its per-turn hooks (generateToolResponse,
 *   pushMessages) cover the approval/interception/repair needs this project
 *   has without owning the entire request/response cycle.
 * - The SDK runs a batch of tool calls concurrently. Measure each tool from
 *   input parsing through completion and associate it with its tool use ID.
 * - Citation validation runs once, after the loop's natural stop. On a
 *   violation the offending brackets are stripped mechanically — no second
 *   model call. An earlier version asked the model to rewrite the answer
 *   "removing unsupported citations"; with nothing citable in scope it
 *   rewrote correct, tool-sourced answers into false denials.
 */
export async function* runAgentTurn(params: {
  history: BetaMessageParam[];
  userMessage: string;
  traceId?: string;
  now?: Date;
  signal?: AbortSignal;
  advisorContext?: { pool: Pool; tenant: Pick<AdvisorSession, "firmId" | "advisorId" | "advisorName"> };
  onToolEvidence?: (result: SavedToolResult) => void;
  onDraftCitations?: (ids: string[]) => void;
  onFinancialClaims?: (claims: FinancialClaim[]) => void;
}): AsyncGenerator<AgentStreamEvent> {
  const traceId = params.traceId ?? randomUUID();
  const seenRowIds = new Set<string>();
  const evidence: Evidence = new Map();
  const tables = params.advisorContext ? new TurnReviewTables(evidence) : undefined;
  const preview = tables ? new ReviewStream() : undefined;
  let usage = emptyUsage();
  const toolNameById = new Map<string, string>();
  const pendingToolIds = new Map<string, string[]>();
  const toolTimings = new Map<string, { startedAtUnixMs: number; durationMs: number }>();
  const emittedProposalIds = new Set<string>();
  const pendingProposals: ProposalRecord[] = [];

  const deadline = AbortSignal.timeout(env.AGENT_TURN_TIMEOUT_MS ?? 90_000);
  const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
  let model = env.AGENT_MODEL;
  let remainingStreamRetries = env.ANTHROPIC_MAX_RETRIES ?? 2;

  // Only server-owned threads supply tool_result blocks. User and assistant prose
  // (including historical answers) cannot grant a citation or support a figure.
  if (params.advisorContext) {
    for (const message of params.history) {
      if (message.role !== "user" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block.type !== "tool_result" || block.is_error || typeof block.content !== "string") continue;
        for (const rowId of extractRowIdsFromToolResult(block.content)) seenRowIds.add(rowId);
        extractEvidence(block.content, evidence);
      }
    }
  }

  const toolsForModel = (toolModel: string) => params.advisorContext
    ? makeAdvisorTools({
        pool: params.advisorContext.pool,
        tenant: params.advisorContext.tenant,
        traceId,
        model: toolModel,
        request: params.userMessage,
        visibleSources: seenRowIds,
        evidence,
        onProposalCreated: (p) => {
          if (emittedProposalIds.has(p.proposalId)) return;
          emittedProposalIds.add(p.proposalId);
          pendingProposals.push(p);
        },
      })
    : tools;

  const startedAt = Date.now();
  let activeTools = toolsForModel(model);
  const schema = !signal.aborted && activeTools.some((tool) => tool.name === "query_warehouse")
    ? await warehouseSchema(params.advisorContext) : "";
  const now = params.now ?? new Date();
  const requestContext = buildRequestContext(now, env.USER_TIME_ZONE);
  const tenant = params.advisorContext?.tenant;
  const scope = tenant && JSON.stringify({ name: tenant.advisorName, id: tenant.advisorId });
  const makeRunner = (messages: BetaMessageParam[], maxIterations: number) => modelClient.beta.messages.toolRunner({
    model,
    max_tokens: MAX_TOKENS,
    system: [
      { type: "text", text: params.advisorContext ? ADVISOR_SYSTEM_PROMPT : SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
      {
        type: "text",
        text: scope ? `${requestContext}\nSigned-in advisor: ${scope}` : requestContext,
      },
    ],
    tools: activeTools.map((tool) => {
      const original = tool as { description?: string; parse: (input: unknown) => unknown; run: (input: unknown) => Promise<string> };
      return {
        ...tool,
        description: schema && tool.name === "query_warehouse"
          ? `${original.description ?? ''} Warehouse columns: ${schema}.` : original.description,
        parse(input: unknown) {
          const id = pendingToolIds.get(tool.name)?.shift();
          const startedAtUnixMs = Date.now();
          try {
            return { args: original.parse(input), id, startedAtUnixMs };
          } catch (error) {
            if (id) toolTimings.set(id, { startedAtUnixMs, durationMs: Date.now() - startedAtUnixMs });
            throw error;
          }
        },
        async run({ args, id, startedAtUnixMs }: { args: unknown; id?: string; startedAtUnixMs: number }) {
          try {
            signal.throwIfAborted();
            return await toolSignal.run(signal, () => original.run(args));
          } finally {
            if (id) toolTimings.set(id, { startedAtUnixMs, durationMs: Date.now() - startedAtUnixMs });
          }
        },
      };
    }),
    messages,
    max_iterations: maxIterations,
    stream: true,
  });
  let runner = makeRunner([...params.history, { role: "user", content: params.userMessage }], env.MAX_TOOL_ITERATIONS);

  let finalText = "";
  let finalReply = "";
  const textSegments: string[] = [];
  let finalStopReason = "end_turn";
  let iterationCount = 0;
  // Time from the start of the turn to the first model text the user sees.
  // Notices the loop appends itself (budget/iteration limits) don't count.
  let firstTokenMs: number | null = null;

  // Tracks whichever span is currently open, so the outer catch below can
  // close it (isError: true) before yielding the error event. Without this,
  // an exception thrown mid-span (e.g. an auth failure surfacing inside
  // stream.finalMessage(), or generateToolResponse() rejecting) leaves a
  // span_start with no matching span_end — a dangling span in the trace.
  // Verified this actually happens: a real 401 arrives while llm_call's
  // span is open, not before it starts.
  const spanState: { current?: { spanId: string; spanType: SpanType; startedAt: number; timeToFirstTokenMs?: number } } = {};

  try {
    signal.throwIfAborted();
    while (true) {
      try {
        for await (const stream of runner) {
          iterationCount++;
          const llmSpanId = randomUUID();
          const llmSpanStart = Date.now();
          spanState.current = { spanId: llmSpanId, spanType: "llm_call", startedAt: llmSpanStart };

          const abortStream = () => stream.abort();
          signal.addEventListener("abort", abortStream, { once: true });
          let finalMessage;
          let spanFirstTokenMs: number | undefined;
          try {
            if (signal.aborted) abortStream();
            signal.throwIfAborted();
            yield { type: "span_start", traceId, spanId: llmSpanId, spanType: "llm_call", startedAtUnixMs: llmSpanStart };
            signal.throwIfAborted();
            // Consume the SDK's async stream directly. Waiting for finalMessage()
            // before draining callback events used to buffer the entire answer.
            let emittedText = false;
            let pendingBlockSeparator = false;
            for await (const event of stream) {
              signal.throwIfAborted();
              let delta = "";
              if (event.type === "content_block_start" && event.content_block.type === "text") {
                pendingBlockSeparator = emittedText;
                delta = event.content_block.text;
              } else if (event.type === "content_block_delta") {
                if (event.delta.type === "text_delta") delta = event.delta.text;
              }
              if (delta) {
                if (spanFirstTokenMs === undefined) {
                  spanFirstTokenMs = Date.now() - llmSpanStart;
                  // Kept on the open span too, so a turn that fails mid-answer
                  // still records when its first token arrived.
                  if (spanState.current) spanState.current.timeToFirstTokenMs = spanFirstTokenMs;
                }
                const separator = !emittedText && textSegments.length > 0 ? "\n\n" : pendingBlockSeparator ? "\n" : "";
                pendingBlockSeparator = false;
                emittedText = true;
                for (const chunk of [separator, delta]) {
                  if (!chunk) continue;
                  const visible = preview ? preview.push(chunk) : chunk;
                  if (!visible) continue;
                  firstTokenMs ??= Date.now() - startedAt;
                  yield { type: "text_delta", traceId, text: visible };
                }
              }
            }
            finalMessage = await stream.finalMessage();
            const rest = preview?.finishLine();
            if (rest) {
              firstTokenMs ??= Date.now() - startedAt;
              yield { type: "text_delta", traceId, text: rest };
            }
          } finally {
            signal.removeEventListener("abort", abortStream);
          }

          const turnUsage = finalMessage.usage as RawUsage;
          usage = addUsage(usage, turnUsage, model);
          finalStopReason = finalMessage.stop_reason ?? "end_turn";

          yield {
            type: "span_end",
            traceId,
            spanId: llmSpanId,
            spanType: "llm_call",
            durationMs: Date.now() - llmSpanStart,
            model,
            isError: false,
            ...(spanFirstTokenMs !== undefined ? { timeToFirstTokenMs: spanFirstTokenMs } : {}),
            usage: {
              inputTokens: turnUsage.input_tokens ?? 0,
              outputTokens: turnUsage.output_tokens ?? 0,
              cacheCreationInputTokens: turnUsage.cache_creation_input_tokens ?? 0,
              cacheReadInputTokens: turnUsage.cache_read_input_tokens ?? 0,
            },
          };
          spanState.current = undefined;

          const toolUseBlocks = finalMessage.content.filter(isToolUseBlock);

          // Count cache reads and writes as working tokens too: input_tokens
          // excludes both in Anthropic usage. Warm-cache turns need the same cap.
          const workingTokens = usage.inputTokens + usage.outputTokens +
            usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
          const budgetReached = workingTokens >= env.TASK_BUDGET_TOKENS;
          const iterationsReached = iterationCount >= env.MAX_TOOL_ITERATIONS;

          if (toolUseBlocks.length > 0 && !budgetReached && !iterationsReached) {
            signal.throwIfAborted();
            for (const block of toolUseBlocks) {
              toolNameById.set(block.id, block.name);
              const ids = pendingToolIds.get(block.name) ?? [];
              ids.push(block.id);
              pendingToolIds.set(block.name, ids);
              yield { type: "tool_call", traceId, toolCallId: block.id, name: block.name, input: block.input };
            }
            const toolSpanId = randomUUID();
            const toolLabel = toolUseBlocks.map((b) => b.name).join("+");
            const toolSpanStart = Date.now();
            spanState.current = { spanId: toolSpanId, spanType: "tool_exec", startedAt: toolSpanStart };
            yield { type: "span_start", traceId, spanId: toolSpanId, spanType: "tool_exec", label: toolLabel, startedAtUnixMs: toolSpanStart };

            signal.throwIfAborted();
            const batchStart = Date.now();
            const toolResponse = await runner.generateToolResponse();
            signal.throwIfAborted();
            pendingToolIds.clear();
            const durationMs = Date.now() - batchStart;

            let batchHadError = false;

            if (toolResponse) {
              const resultBlocks = Array.isArray(toolResponse.content) ? toolResponse.content : [];
              for (const rb of resultBlocks) {
                const block = rb as { type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean };
                if (block.type !== "tool_result") continue;
                const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content) ?? "";
                if (!block.is_error) {
                  const call = toolUseBlocks.find(tool => tool.id === block.tool_use_id);
                  const ids = call?.name === "create_task"
                    ? taskReceiptRowIds(text, tenant?.advisorId, pendingProposals)
                    : extractRowIdsFromToolResult(text);
                  for (const rowId of ids) seenRowIds.add(rowId);
                  extractEvidence(text, evidence, call);
                  if (call) tables?.observe(call.name,text,call.input);
                  if (call) params.onToolEvidence?.({ id: call.id, name: call.name, input: call.input, content: text });
                }
                if (block.is_error) {
                  batchHadError = true;
                  tables?.observe(toolNameById.get(block.tool_use_id ?? "") ?? "", "");
                }

                yield {
                  type: "tool_result",
                  traceId,
                  toolCallId: block.tool_use_id ?? "unknown",
                  name: toolNameById.get(block.tool_use_id ?? "") ?? "unknown",
                  isError: Boolean(block.is_error),
                  summary: block.is_error ? "The tool could not complete this request."
                    : text.length > 300 ? `${text.slice(0, 300)}…` : text,
                  parentSpanId: toolSpanId,
                  ...(toolTimings.get(block.tool_use_id ?? "") ?? { durationMs }),
                };
              }
            }

            while (pendingProposals.length > 0) {
              const proposal = pendingProposals.shift()!;
              yield { type: "proposal_created", traceId, proposal };
            }

            yield {
              type: "span_end",
              traceId,
              spanId: toolSpanId,
              spanType: "tool_exec",
              durationMs,
              isError: batchHadError,
            };
            spanState.current = undefined;
          }

          // Accumulate rather than overwrite. finalText used to hold only the
          // last iteration's text, so it disagreed with the text the client had
          // actually accumulated — citation validation saw only the final
          // segment, and a text_correction replaced the user's whole message
          // with just that segment, silently dropping earlier prose.
          const textBlocks = finalMessage.content.filter(isTextBlock);
          finalReply = textBlocks.map(b => b.text).join("\n");
          if (textBlocks.length > 0) {
            textSegments.push(finalReply);
            finalText = textSegments.join("\n\n");
          }

          // Soft token budget: a manual accumulated-usage check, not the SDK's
          // beta task_budget request parameter — this SDK version (0.68.0) does
          // not expose it in its TypeScript types, and forcing it through with
          // an unverified @ts-expect-error against a beta header felt riskier
          // than a simple client-side accounting check with the same effect
          // (bounded resource usage per turn). Only breaks when the loop would
          // otherwise continue (a tool call is pending) — a turn that finished
          // naturally never gets cut off by this.
          if (toolUseBlocks.length > 0 && (budgetReached || iterationsReached)) {
            finalStopReason = budgetReached ? "task_budget_reached" : "max_iterations_reached";
            const notice = budgetReached
              ? "I've reached the working budget for this turn before finishing. Please narrow the question and try again."
              : "I've reached the tool iteration limit before finishing. Please narrow the question and try again.";
            const suffix = `${finalText.trim() ? "\n\n" : ""}${notice}`;
            finalText += suffix;
            yield { type: "text_delta", traceId, text: suffix };
            break;
          }
          signal.throwIfAborted();
        }
        break;
      } catch (error) {
        const status = modelErrorStatus(error);
        const overloaded = status === 429 || status === 529;
        // Replay only an unfinished model request. Previously executed tools and
        // their results are already represented in the runner's message history.
        if (signal.aborted || !overloaded || spanState.current?.spanType !== "llm_call" || spanState.current.timeToFirstTokenMs !== undefined) throw error;

        const inBand = !(error as { status?: number }).status;
        const retryStream = inBand && remainingStreamRetries > 0;
        const fallback = env.AGENT_FALLBACK_MODEL;
        if (!retryStream && (!fallback || fallback === model)) throw error;

        yield {
          type: "span_end", traceId, spanId: spanState.current.spanId, spanType: "llm_call",
          durationMs: Date.now() - spanState.current.startedAt, isError: true, model,
        };
        spanState.current = undefined;
        iterationCount--;
        if (retryStream) {
          const retryIndex = (env.ANTHROPIC_MAX_RETRIES ?? 2) - remainingStreamRetries--;
          await delay(500 * 2 ** retryIndex, undefined, { signal });
        } else {
          model = fallback!;
          activeTools = toolsForModel(model);
          logger.warn({ trace_id: traceId, model, upstream_status: status }, "Using fallback model");
          yield { type: "model_fallback", traceId, model };
        }
        runner = makeRunner(runner.params.messages, env.MAX_TOOL_ITERATIONS - iterationCount);
      }
    }
  } catch (e) {
    if (spanState.current) {
      yield {
        type: "span_end",
        traceId,
        spanId: spanState.current.spanId,
        spanType: spanState.current.spanType,
        ...(spanState.current.spanType === "llm_call" ? { model } : {}),
        durationMs: Date.now() - spanState.current.startedAt,
        isError: true,
        ...(spanState.current.timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs: spanState.current.timeToFirstTokenMs } : {}),
      };
    }
    const status = modelErrorStatus(e);
    const code = params.signal?.aborted ? "client_aborted"
      : deadline.aborted || isModelTimeout(e) ? "model_timeout"
      : status === 429 || status === 529 ? "model_busy"
      : "model_error";
    const messages = {
      client_aborted: "Client disconnected.",
      model_timeout: "The response timed out. Please try again.",
      model_busy: "The model is busy. Please try again.",
      model_error: "The response was interrupted. Please try again.",
    };
    if (code !== "client_aborted") {
      logger.warn({ trace_id: traceId, code, upstream_status: status, model }, "Agent turn failed");
    }
    yield { type: "error", traceId, message: messages[code], code, fatal: true };
    return;
  }

  // Audit the model's original IDs before stripping any, including IDs
  // withheld from the visible preview. Never emit a partially repaired
  // answer containing control lines, even between two corrections.
  const validation = validateCitations(finalText, seenRowIds);
  params.onDraftCitations?.(validation.citedIds);
  const asOf = localCalendarDate(now,env.USER_TIME_ZONE);
  let repaired = false;
  // Only the final reply can use the last tool result. Keep earlier text and
  // the original citation audit intact, including attempted fabrications.
  const canRepair = validation.valid && finalReply.length > 0 && finalStopReason === "end_turn";
  const prefix = finalText.slice(0, finalText.length - finalReply.length);
  if (canRepair && tables) {
    const corrected = tables.repairProfileCitations(finalReply);
    if (corrected !== finalReply) {
      finalText = prefix + corrected;
      repaired = true;
    }
  }
  if (!validation.valid) {
    const spanId = randomUUID();
    const start = Date.now();
    yield { type: "span_start", traceId, spanId, spanType: "citation_validation", startedAtUnixMs: start };
    const stripped = stripUnsupportedCitations(finalText, seenRowIds);
    if (stripped.trim() && stripped !== finalText) {
      finalText = stripped;
      repaired = true;
    }
    yield { type: "span_end", traceId, spanId, spanType: "citation_validation",
      durationMs: Date.now() - start, isError: !repaired };
  }

  let expanded = tables?.expand(finalText, finalStopReason === "end_turn", canRepair ? params.userMessage : "") ?? finalText;
  const rendered = expanded !== finalText;
  // A repeated figure needs the resolved table or fact as its witness. If a
  // directive changed the pre-tool text we cannot safely split off the reply.
  if (canRepair && tables && !params.history.length && expanded.startsWith(prefix)) {
    const reply = expanded.slice(prefix.length);
    const corrected = tables.repairMissingCitations(reply, params.userMessage, asOf);
    if (corrected !== reply) {
      expanded = prefix + corrected;
      repaired = true;
    }
  }
  if (rendered || repaired) {
    finalText = expanded;
    firstTokenMs ??= Date.now() - startedAt;
    yield {
      type: "text_correction", traceId, text: finalText,
      correctionType: repaired ? (rendered ? "repair_and_render" : "citation_repair") : "portfolio_render",
      reason: !validation.valid ? "Removed unsupported citation(s): " + validation.unsupportedIds.join(", ")
        : repaired ? "Matched verified figures to their source records."
        : "Resolved the current portfolio evidence.",
    };
  }

  // Only emit citations actually backed by a row seen this turn. This
  // previously iterated every cited id, so an unsupported one surviving
  // repair still reached the UI as a source chip.
  for (const rowId of validateCitations(finalText, seenRowIds).citedIds) {
    if (!seenRowIds.has(rowId)) continue;
    const [source] = rowId.split("_");
    yield { type: "citation", traceId, rowId, source: source ?? "unknown" };
  }

  // Numeric grounding runs on the final (post-repair) text. Like citation
  // repair, it can only annotate what already streamed: the UI marks the
  // flagged figures "Unverified" rather than hiding them.
  const financialClaims = verifyFinancialClaims(finalText, evidence, params.userMessage, asOf);
  params.onFinancialClaims?.(financialClaims);
  for (const warning of claimWarnings(financialClaims)) {
    yield { type: "citation_warning", traceId, ...warning };
  }

  yield {
    type: "done",
    traceId,
    stopReason: finalStopReason,
    usage,
    totalDurationMs: Date.now() - startedAt,
    timeToFirstTokenMs: firstTokenMs,
    iterations: iterationCount,
    repaired,
  };
}
