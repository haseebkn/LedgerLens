import { randomBytes } from "node:crypto";
import { env } from "../config.js";
import type { AgentStreamEvent } from "../streaming-types.js";
import type { TraceRecord } from "./trace-writer.js";

const endpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  ?? (env.OTEL_EXPORTER_OTLP_ENDPOINT ? `${env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/$/, "")}/v1/traces` : undefined);
const toolNames = new Set([
  "query_warehouse", "search_context", "summarize_spend", "get_portfolio_snapshot",
  "find_clients", "get_client_profile", "get_client_activity", "search_notes",
  "prepare_portfolio_review", "propose_crm_update", "draft_follow_up", "create_task",
]);

type AttributeValue = string | number | boolean;
function attributes(values: Record<string, AttributeValue>) {
  return Object.entries(values).map(([key, value]) => ({
    key,
    value: typeof value === "number" ? { intValue: String(value) }
      : typeof value === "boolean" ? { boolValue: value }
      : { stringValue: value },
  }));
}

function nanos(ms: number): string {
  return String(BigInt(Math.round(ms * 1000)) * 1000n);
}

/** OTLP/HTTP JSON with allowlisted metadata only. Payloads never include conversation content. */
export async function exportTurnTrace(
  trace: TraceRecord,
  startedAt: number,
  events: AgentStreamEvent[],
): Promise<void> {
  if (!endpoint) return;
  const traceId = trace.trace_id.replace(/-/g, "");
  if (!/^[a-f0-9]{32}$/.test(traceId) || /^0+$/.test(traceId)) return;
  const rootId = randomBytes(8).toString("hex");
  const turnEnd = startedAt + trace.total_duration_ms;
  const open = new Map<string, number>();
  let cursor = startedAt;
  const root = {
    traceId, spanId: rootId, name: "ledgerlens.chat", kind: 2,
    startTimeUnixNano: nanos(startedAt), endTimeUnixNano: nanos(turnEnd),
    status: { code: trace.errored ? 2 : 0 },
    attributes: attributes({
      "http.route": "/api/chat",
      "ledgerlens.trace_id": trace.trace_id,
      "ledgerlens.stop_reason": trace.stop_reason,
      "ledgerlens.citation_warning_count": trace.citation_warnings,
    }),
  };
  const spans: (typeof root & { parentSpanId?: string })[] = [root];
  for (const event of events) {
    if (event.type === "span_start") open.set(event.spanId, event.startedAtUnixMs ?? cursor);
    if (event.type !== "span_end") continue;
    const from = open.get(event.spanId);
    if (from === undefined) continue;
    open.delete(event.spanId);
    cursor = from + event.durationMs;
    const name = event.spanType === "llm_call" ? "chat" : event.spanType;
    const metadata: Record<string, AttributeValue> = {};
    if (event.spanType === "llm_call") {
      metadata["gen_ai.operation.name"] = "chat";
      metadata["gen_ai.provider.name"] = "anthropic";
      metadata["gen_ai.request.model"] = event.model ?? env.AGENT_MODEL;
      if (event.usage) {
        metadata["gen_ai.usage.input_tokens"] = event.usage.inputTokens + event.usage.cacheReadInputTokens + event.usage.cacheCreationInputTokens;
        metadata["gen_ai.usage.output_tokens"] = event.usage.outputTokens;
        metadata["gen_ai.usage.cache_creation.input_tokens"] = event.usage.cacheCreationInputTokens;
        metadata["gen_ai.usage.cache_read.input_tokens"] = event.usage.cacheReadInputTokens;
      }
    }
    spans.push({
      traceId, spanId: event.spanId.replace(/-/g, "").slice(0, 16), parentSpanId: rootId, name,
      kind: event.spanType === "llm_call" ? 3 : 1,
      startTimeUnixNano: nanos(from), endTimeUnixNano: nanos(cursor),
      status: { code: event.isError ? 2 : 0 }, attributes: attributes(metadata),
    });
  }

  for (const event of events) {
    if (event.type !== "tool_result" || !event.parentSpanId || event.startedAtUnixMs === undefined) continue;
    const name = toolNames.has(event.name) ? event.name : "unknown";
    spans.push({
      traceId, spanId: randomBytes(8).toString("hex"), parentSpanId: event.parentSpanId.replace(/-/g, "").slice(0, 16),
      name: `execute_tool ${name}`, kind: 1,
      startTimeUnixNano: nanos(event.startedAtUnixMs), endTimeUnixNano: nanos(event.startedAtUnixMs + event.durationMs),
      status: { code: event.isError ? 2 : 0 },
      attributes: attributes({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name }),
    });
  }
  root.endTimeUnixNano = nanos(Math.max(turnEnd, cursor));

  const headers = new Headers({ "Content-Type": "application/json" });
  const authHeaders = process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS ?? process.env.OTEL_EXPORTER_OTLP_HEADERS ?? "";
  for (const part of authHeaders.split(",")) {
    const separator = part.indexOf("=");
    if (separator > 0) headers.set(part.slice(0, separator).trim(), decodeURIComponent(part.slice(separator + 1).trim()));
  }
  const response = await fetch(endpoint, {
    method: "POST", headers, signal: AbortSignal.timeout(1500),
    body: JSON.stringify({
      resourceSpans: [{
        resource: { attributes: attributes({ "service.name": process.env.OTEL_SERVICE_NAME || "ledgerlens-agent" }) },
        scopeSpans: [{ scope: { name: "ledgerlens" }, spans }],
      }],
    }),
  });
  if (!response.ok) throw new Error(`OTLP status ${response.status}`);
  await response.body?.cancel();
}
