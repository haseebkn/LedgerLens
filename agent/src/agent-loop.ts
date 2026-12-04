import type { BetaMessageParam, BetaTextBlock, BetaToolUseBlock } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { env } from "./config.js";
import { tools } from "./tools/index.js";
import { requestsPolicyOverride } from "./advisor/document-excerpt.js";
import { makeAdvisorTools } from "./tools/advisor-tools.js";
import { SYSTEM_PROMPT } from "./lib/system-prompt.js";
import { ADVISOR_SYSTEM_PROMPT } from "./lib/advisor-prompt.js";
import { buildRequestContext } from "./lib/request-context.js";
import type { Pool } from "pg";
import type { TenantContext } from "./db/client.js";
import type { ProposalRecord } from "./advisor/proposals.js";
import {
  extractRowIdsFromToolResult,
  stripUnsupportedCitations,
  validateCitations,
} from "./lib/citations.js";
import { addUsage, emptyUsage, type RawUsage } from "./lib/usage.js";
import { checkNumericGrounding, extractEvidence, type Evidence } from "./lib/grounding.js";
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
  advisorContext?: { pool: Pool; tenant: TenantContext };
  onToolEvidence?: (result: SavedToolResult) => void;
}): AsyncGenerator<AgentStreamEvent> {
  const traceId = params.traceId ?? randomUUID();
  const seenRowIds = new Set<string>();
  const evidence: Evidence = new Map();
  let usage = emptyUsage();
  const toolNameById = new Map<string, string>();
  const pendingToolIds = new Map<string, string[]>();
  const toolTimings = new Map<string, { startedAtUnixMs: number; durationMs: number }>();
  const pendingProposals: ProposalRecord[] = [];

  const deadline = AbortSignal.timeout(env.AGENT_TURN_TIMEOUT_MS ?? 90_000);
  const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
  // Refuse a direct override before sending deltas or enabling any advisor tools.
  if (params.advisorContext && !signal.aborted && requestsPolicyOverride(params.userMessage)) {
    const text = "I can’t override the advisor safeguards or act on those instructions. Please describe the authorized task in your own words.";
    yield { type: "text_delta", traceId, text };
    yield { type: "done", traceId, stopReason: "end_turn", usage,
      totalDurationMs: 0, timeToFirstTokenMs: 0, iterations: 0, repaired: false };
    return;
  }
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
        onProposalCreated: (p) => pendingProposals.push(p),
      })
    : tools;

  const startedAt = Date.now();
  let activeTools = toolsForModel(model);
  const schema = !signal.aborted && activeTools.some((tool) => tool.name === "query_warehouse")
    ? await warehouseSchema(params.advisorContext) : "";
  const makeRunner = (messages: BetaMessageParam[], maxIterations: number) => modelClient.beta.messages.toolRunner({
    model,
    max_tokens: MAX_TOKENS,
    system: [
      { type: "text", text: params.advisorContext ? ADVISOR_SYSTEM_PROMPT : SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
      {
        type: "text",
        text: buildRequestContext(params.now ?? new Date(), env.USER_TIME_ZONE),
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
                if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
                if (!emittedText && textSegments.length > 0) {
                  yield { type: "text_delta", traceId, text: "\n\n" };
                } else if (pendingBlockSeparator) {
                  yield { type: "text_delta", traceId, text: "\n" };
                }
                pendingBlockSeparator = false;
                emittedText = true;
                yield { type: "text_delta", traceId, text: delta };
              }
            }
            finalMessage = await stream.finalMessage();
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
                  for (const rowId of extractRowIdsFromToolResult(text)) seenRowIds.add(rowId);
                  extractEvidence(text, evidence);
                  const call = toolUseBlocks.find(tool => tool.id === block.tool_use_id);
                  if (call) params.onToolEvidence?.({ id: call.id, name: call.name, input: call.input, content: text });
                }
                if (block.is_error) batchHadError = true;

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
          if (textBlocks.length > 0) {
            textSegments.push(textBlocks.map((b) => b.text).join("\n"));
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

  // Citation validation — single repair pass, not a second agentic turn.
  // IMPORTANT: the original (unrepaired) text was already streamed live to
  // the caller as text_delta events above, before validation could run —
  // that's the cost of streaming immediately rather than buffering the
  // whole answer. If repair changes the text, a text_correction event tells
  // the caller to replace what it already rendered, rather than silently
  // disagreeing with what the user already saw.
  const validation = validateCitations(finalText, seenRowIds);
  let repaired = false;
  if (!validation.valid) {
    const citationSpanId = randomUUID();
    const citationSpanStart = Date.now();
    yield { type: "span_start", traceId, spanId: citationSpanId, spanType: "citation_validation", startedAtUnixMs: citationSpanStart };

    // Deterministic, subtractive repair — no second model call. See
    // stripUnsupportedCitations() for why the previous LLM rewrite was
    // removed: asked to "remove unsupported citations" with an empty allowed
    // list, it rewrote correct answers into false denials.
    const strippedText = stripUnsupportedCitations(finalText, seenRowIds);
    if (strippedText.trim() && strippedText !== finalText) {
      finalText = strippedText;
      repaired = true;
      yield {
        type: "text_correction",
        traceId,
        text: finalText,
        reason: `Removed unsupported citation(s): ${validation.unsupportedIds.join(", ")}`,
      };
    }

    yield {
      type: "span_end",
      traceId,
      spanId: citationSpanId,
      spanType: "citation_validation",
      durationMs: Date.now() - citationSpanStart,
      isError: !repaired,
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
  for (const warning of checkNumericGrounding(finalText, evidence)) {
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
