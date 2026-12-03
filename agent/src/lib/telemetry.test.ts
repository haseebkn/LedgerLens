import { afterEach, expect, it, vi } from "vitest";
import type { AgentStreamEvent } from "../streaming-types.js";
import { buildTraceRecord } from "./trace-accumulator.js";
import { exportTurnTrace } from "./telemetry.js";

vi.mock("../config.js", () => ({
  env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/v1/traces", AGENT_MODEL: "claude-sonnet-5" },
}));

afterEach(() => vi.unstubAllGlobals());

it("exports tool timing and GenAI token counts without conversation payloads", async () => {
  const traceId = "cbf84ec7-4e49-4ec4-a906-22362c05bb41";
  const modelSpan = "e6726e08-bc77-4294-9b8c-7ab45b6d901a";
  const toolSpan = "2b7adb5f-600c-423f-8230-d9aa70357db2";
  const usage = { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 4, cacheReadInputTokens: 3 };
  const events: AgentStreamEvent[] = [
    { type: "span_start", traceId, spanType: "llm_call", spanId: modelSpan, startedAtUnixMs: 1_000 },
    { type: "span_end", traceId, spanType: "llm_call", spanId: modelSpan, durationMs: 50, isError: false, usage },
    { type: "span_start", traceId, spanType: "tool_exec", spanId: toolSpan, startedAtUnixMs: 1_050 },
    { type: "tool_result", traceId, toolCallId: "tc1", name: "find_clients", durationMs: 25, isError: false,
      parentSpanId: toolSpan, startedAtUnixMs: 1_053, summary: "Private client: $456." },
    { type: "span_end", traceId, spanType: "tool_exec", spanId: toolSpan, durationMs: 30, isError: false },
    { type: "text_delta", traceId, text: "Private answer." },
  ];
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
  vi.stubGlobal("fetch", fetchMock);

  await exportTurnTrace(buildTraceRecord(events, "Private question."), 1_000, events);

  const [url, request] = fetchMock.mock.calls[0]!;
  const body = String(request.body);
  expect(url).toBe("https://collector.example/v1/traces");
  expect(body).not.toMatch(/Private|\$456/);
  const spans = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
  expect(spans.find((span: { name: string }) => span.name === "chat").attributes).toContainEqual({
    key: "gen_ai.usage.input_tokens", value: { intValue: "17" },
  });
  expect(spans).toContainEqual(expect.objectContaining({
    name: "execute_tool find_clients", startTimeUnixNano: "1053000000", endTimeUnixNano: "1078000000",
  }));
});
