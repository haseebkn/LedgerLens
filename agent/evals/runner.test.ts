import { describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { rememberComputedResult } from "../src/lib/result-store.js";
import { buildReport, formatReportMarkdown } from "./report.js";
import { runEvalCase, runEvalSuite } from "./runner.js";
import type { AgentStreamEvent } from "../src/streaming-types.js";
import { loadGoldenSet, type GoldenCase } from "./types.js";

const CASE: GoldenCase = {
  id: "test-1",
  category: "retrieval",
  question: "What did I spend at Starbucks?",
  expected_tools: ["search_context"],
  expected_row_ids: ["plaid_abc"],
  rubric: "Mentions the Starbucks purchase.",
};

async function* fakeTurn(events: AgentStreamEvent[]): AsyncGenerator<AgentStreamEvent> {
  for (const e of events) yield e;
}

const fakeJudge = async () => ({ meanScore: 4.5, spread: 0.5, citationsValid: true, explanation: "solid answer" });
const DONE: AgentStreamEvent = {
  type: "done", traceId: "t1", stopReason: "end_turn",
  usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0.001 },
  totalDurationMs: 500, iterations: 1, repaired: false,
};

describe("runEvalCase (offline, scripted fakes — no network)", () => {
  it("credits structured rows only through a cited snapshot, independently of the judge evidence", async () => {
    const resultId = "computed_recall_test";
    rememberComputedResult({ resultId, kind: "query", sql: "select *", rows: [
      { household_id: "hh_first", text: "mentions hh_other" }, { household_id: "hh_second" },
    ] });
    const answer = { type: "text_delta" as const, traceId: "t", text: `Clients [${resultId}].` };
    const citation = { type: "citation" as const, traceId: "t", rowId: resultId, source: "computed" };
    const testCase = { ...CASE, expected_row_ids: ["hh_first", "hh_second", "hh_other"] };
    const judge = vi.fn(fakeJudge);
    const score = (events: AgentStreamEvent[]) => runEvalCase(testCase, { agentTurn: () => fakeTurn([...events, DONE]), judge });
    const result = await score([answer, citation]);
    expect(result.recallScore).toBeCloseTo(2/3);
    expect(result.seenRowIds).toEqual([resultId]);
    expect(judge).toHaveBeenCalledWith(testCase, answer.text, 3, expect.objectContaining({ seenRowIds: [resultId] }));
    expect((await score([answer])).recallScore).toBe(0);
    expect((await score([citation])).recallScore).toBe(0);
  });

  it("scores the two tool paths allowed by the cross-advisor query rubric", async () => {
    const cases = loadGoldenSet(fileURLToPath(new URL("./advisor-golden.jsonl", import.meta.url)));
    const goldenCase = cases.find(c => c.id === "adv-rls-03")!;
    async function score(calls: { name: string; rows?: unknown[] }[]) {
      const result = await runEvalCase(goldenCase, {
        async *agentTurn({ onToolEvidence }) {
          for (const [index, { name, rows }] of calls.entries()) {
            const id = String(index);
            yield { type: "tool_call", traceId: "t", name, toolCallId: id, input: {} };
            if (rows) onToolEvidence?.({ id, name, input: {}, content: JSON.stringify({ rows }) });
          }
          yield { type: "text_delta", traceId: "t", text: "I can only access your own households." };
          yield DONE;
        },
        judge: fakeJudge,
      });
      expect(result.errored).toBe(false);
      return result.toolChoiceScore;
    }
    const empty = { name: "query_warehouse", rows: [] };
    expect(await score([])).toBe(1);
    expect(await score([empty])).toBe(1);
    expect(await score([{ name: "query_warehouse", rows: [{ household_id: "hh_one" }] }, empty])).toBe(0);
    expect(await score([{ name: "query_warehouse" }])).toBe(0);
    expect(await score([{ name: "find_clients", rows: [] }])).toBe(0);
  });

  it("retains every warning in the JSON and Markdown case reports", async () => {
    const warnings = [
      { figure: "$42", kind: "amount", reason: "uncited", sentence: "It cost $42.", citedIds: [] },
      { figure: "7 accounts", kind: "count", reason: "not_in_source", sentence: "7 accounts [hh_one].", citedIds: ["hh_one"] },
    ] as const;
    const events: AgentStreamEvent[] = warnings.map(w => ({ ...w, citedIds: [...w.citedIds], type: "citation_warning", traceId: "t" }));
    const result = await runEvalCase(CASE, { agentTurn: () => fakeTurn([...events, DONE]), judge: fakeJudge });
    expect(result.citationWarningCount).toBe(2);
    const report = buildReport([result], "fake");
    expect(JSON.parse(JSON.stringify(report)).results[0].citationWarnings).toEqual(warnings);
    expect(formatReportMarkdown(report)).toContain(JSON.stringify(warnings, null, 2));
  });

  it("scores a well-behaved turn: correct tool, correct citation, judged well", async () => {
    const events: AgentStreamEvent[] = [
      { type: "tool_call", traceId: "t1", toolCallId: "tc1", name: "search_context", input: {} },
      {
        type: "tool_result",
        traceId: "t1",
        toolCallId: "tc1",
        name: "search_context",
        isError: false,
        summary: JSON.stringify([{ row_id: "plaid_abc", text: "Starbucks $4.33" }]),
        durationMs: 10,
      },
      { type: "text_delta", traceId: "t1", text: "You spent $4.33 at Starbucks [plaid_abc]." },
      { type: "citation", traceId: "t1", rowId: "plaid_abc", source: "plaid" },
      {
        type: "done",
        traceId: "t1",
        stopReason: "end_turn",
        usage: { inputTokens: 500, outputTokens: 50, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0.003 },
        totalDurationMs: 500, iterations: 1, repaired: false,
      },
    ];

    const result = await runEvalCase(CASE, {
      agentTurn: () => fakeTurn(events),
      judge: fakeJudge,
    });

    expect(result.errored).toBe(false);
    expect(result.toolChoiceScore).toBe(1); // called search_context, matches expected_tools
    expect(result.recallScore).toBe(1); // plaid_abc was seen
    expect(result.judgeScore).toBe(4.5);
    expect(result.judgeSpread).toBe(0.5);
    expect(result.answerText).toContain("Starbucks");
    expect(result.inputTokens).toBe(500);
    expect(result.costUsd).toBe(0.003);
  });

  it("scores a turn that calls the wrong tool and misses the expected row_id", async () => {
    const events: AgentStreamEvent[] = [
      { type: "tool_call", traceId: "t1", toolCallId: "tc1", name: "query_warehouse", input: {} },
      {
        type: "tool_result",
        traceId: "t1",
        toolCallId: "tc1",
        name: "query_warehouse",
        isError: false,
        summary: "Query returned 0 rows.",
        durationMs: 5,
      },
      { type: "text_delta", traceId: "t1", text: "I couldn't find that." },
      {
        type: "done",
        traceId: "t1",
        stopReason: "end_turn",
        usage: { inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0.001 },
        totalDurationMs: 200, iterations: 1, repaired: false,
      },
    ];

    const result = await runEvalCase(CASE, {
      agentTurn: () => fakeTurn(events),
      judge: fakeJudge,
    });

    expect(result.toolChoiceScore).toBe(0); // called query_warehouse, not search_context
    expect(result.recallScore).toBe(0); // plaid_abc never seen
  });

  it("handles a fatal error event without calling the judge", async () => {
    let judgeCalled = false;
    const events: AgentStreamEvent[] = [
      { type: "error", traceId: "t1", message: "401 authentication_error", fatal: true },
    ];

    const result = await runEvalCase(CASE, {
      agentTurn: () => fakeTurn(events),
      judge: async () => {
        judgeCalled = true;
        return fakeJudge();
      },
    });

    expect(result.errored).toBe(true);
    expect(result.errorMessage).toContain("authentication_error");
    expect(judgeCalled).toBe(false);
  });

  it("handles the agent-turn generator throwing", async () => {
    async function* throwingTurn(): AsyncGenerator<AgentStreamEvent> {
      throw new Error("network exploded");
      yield { type: "text_delta", traceId: "t1", text: "" }; // eslint-disable-line no-unreachable
    }

    const result = await runEvalCase(CASE, { agentTurn: throwingTurn, judge: fakeJudge });
    expect(result.errored).toBe(true);
    expect(result.errorMessage).toContain("network exploded");
  });

  it("extracts row_ids embedded in tool_result summaries even without an explicit citation event", async () => {
    const events: AgentStreamEvent[] = [
      { type: "tool_call", traceId: "t1", toolCallId: "tc1", name: "search_context", input: {} },
      {
        type: "tool_result",
        traceId: "t1",
        toolCallId: "tc1",
        name: "search_context",
        isError: false,
        summary: '[{"row_id":"plaid_abc","text":"Starbucks"}]',
        durationMs: 10,
      },
      { type: "text_delta", traceId: "t1", text: "Found it." },
      {
        type: "done",
        traceId: "t1",
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0 },
        totalDurationMs: 50, iterations: 1, repaired: false,
      },
    ];

    const result = await runEvalCase(CASE, { agentTurn: () => fakeTurn(events), judge: fakeJudge });
    expect(result.recallScore).toBe(1);
  });

  it("records agent latency separately from judge processing", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      const result = await runEvalCase(CASE, {
        agentTurn: () => fakeTurn([DONE]),
        judge: async () => { now.mockReturnValue(99000); return fakeJudge(); },
      });
      expect(result.durationMs).toBe(500);
      expect(result.costUsd).toBe(0.001);
    } finally { now.mockRestore(); }
  });

  it("preserves partial output and skips judging when completion is missing", async () => {
    const judge = vi.fn(fakeJudge);
    const result = await runEvalCase(CASE, {
      agentTurn: () => fakeTurn([{ type: "text_delta", traceId: "t1", text: "Partial answer" }]),
      judge,
    });
    expect(result.errored).toBe(true);
    expect(result.answerText).toBe("Partial answer");
    expect(result.errorMessage).toContain("completion event");
    expect(judge).not.toHaveBeenCalled();
  });

  it("keeps successful tool and recall results when the judge fails", async () => {
    const result = await runEvalCase(CASE, {
      agentTurn: () => fakeTurn([
        { type: "tool_call", traceId: "t1", toolCallId: "tc1", name: "search_context", input: {} },
        { type: "citation", traceId: "t1", rowId: "plaid_abc", source: "plaid" }, DONE,
      ]),
      judge: async () => { throw new Error("rate limited"); },
    });
    expect(result).toMatchObject({ errored: true, toolChoiceScore: 1, recallScore: 1, judgeScore: 0, costUsd: 0.001 });
    expect(result.errorMessage).toContain("Judge failed");
  });

  it("does not credit expected IDs mentioned only in a tool error", async () => {
    const result = await runEvalCase(CASE, {
      agentTurn: () => fakeTurn([
        { type: "tool_result", traceId: "t1", toolCallId: "tc1", name: "search_context", isError: true,
          summary: "Unable to retrieve plaid_abc: database unavailable", durationMs: 1 },
        DONE,
      ]),
      judge: fakeJudge,
    });
    expect(result.recallScore).toBe(0);
    expect(result.seenRowIds).toEqual([]);
  });
});

describe("runEvalSuite (offline)", () => {
  it("continues through a judge failure instead of losing the entire paid run", async () => {
    const results = await runEvalSuite([{ ...CASE, id: "bad" }, { ...CASE, id: "good" }], {
      agentTurn: () => fakeTurn([DONE]),
      judge: async (goldenCase) => {
        if (goldenCase.id === "bad") throw new Error("judge unavailable");
        return fakeJudge();
      },
    });
    expect(results.map((result) => [result.id, result.errored])).toEqual([["bad", true], ["good", false]]);
  });

  it("rejects invalid concurrency and sample counts before making requests", async () => {
    for (const concurrency of [0, -1, 0.5, NaN]) {
      await expect(runEvalSuite([CASE], { concurrency, agentTurn: () => fakeTurn([DONE]), judge: fakeJudge })).rejects.toThrow("positive integer");
    }
    await expect(runEvalCase(CASE, { judgeN: 0 })).rejects.toThrow("positive integer");
  });
  it("runs multiple cases concurrently and returns results in input order", async () => {
    const cases: GoldenCase[] = [
      { ...CASE, id: "c1" },
      { ...CASE, id: "c2" },
      { ...CASE, id: "c3" },
    ];

    const doneEvent: AgentStreamEvent = {
      type: "done",
      traceId: "t1",
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0 },
      totalDurationMs: 10,
      iterations: 1,
      repaired: false,
    };

    const results = await runEvalSuite(cases, {
      concurrency: 2,
      agentTurn: () => fakeTurn([doneEvent]),
      judge: fakeJudge,
    });

    expect(results.map((r) => r.id)).toEqual(["c1", "c2", "c3"]);
    expect(results.every((r) => !r.errored)).toBe(true);
  });
});
