import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStreamEvent } from "./streaming-types.js";

const { toolRunner, testEnv } = vi.hoisted(() => ({
  toolRunner: vi.fn(),
  testEnv: {
    ANTHROPIC_API_KEY: "test-placeholder",
    LOG_LEVEL: "info",
    AGENT_TURN_TIMEOUT_MS: 90_000,
    AGENT_MODEL: "claude-sonnet-5",
    AGENT_FALLBACK_MODEL: "claude-haiku-5-5",
    USER_TIME_ZONE: "America/St_Johns",
    MAX_TOOL_ITERATIONS: 8,
    TASK_BUDGET_TOKENS: 20000,
  },
}));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class { beta = { messages: { toolRunner } }; },
}));
vi.mock("./config.js", () => ({ env: testEnv }));
vi.mock("./tools/index.js", () => ({ tools: [] }));
import { runAgentTurn } from "./agent-loop.js";
import type { Pool } from "pg";
import { collectThreadEvidence, threadHistory } from "./lib/thread-evidence.js";

function makeStream(options: {
  texts?: string[];
  tool?: boolean;
  usage?: Record<string, number>;
  waitAfterText?: Promise<void>;
} = {}) {
  const texts = options.texts ?? [];
  const message = {
    content: [
      ...texts.map((text) => ({ type: "text", text })),
      ...(options.tool ? [{ type: "tool_use", id: "tc1", name: "query_warehouse", input: {} }] : []),
    ],
    stop_reason: options.tool ? "tool_use" : "end_turn",
    usage: options.usage ?? { input_tokens: 100, output_tokens: 20 },
  };
  const finalMessage = vi.fn(async () => {
    await options.waitAfterText;
    return message;
  });
  const abort = vi.fn();
  return {
    abort,
    finalMessage,
    async *[Symbol.asyncIterator]() {
      for (const text of texts) {
        yield { type: "content_block_start", content_block: { type: "text", text: "" } };
        yield { type: "content_block_delta", delta: { type: "text_delta", text } };
      }
      await options.waitAfterText;
    },
  };
}

function configureRunner(streams: ReturnType<typeof makeStream>[], content: unknown = '{"result_id":"computed_query_real"}') {
  const generateToolResponse = vi.fn(async () => ({
    content: [{ type: "tool_result", tool_use_id: "tc1", content }],
  }));
  toolRunner.mockReturnValue({
    generateToolResponse,
    async *[Symbol.asyncIterator]() { yield* streams; },
  });
  return generateToolResponse;
}

async function collect(signal?: AbortSignal) {
  const events: AgentStreamEvent[] = [];
  for await (const event of runAgentTurn({ history: [], userMessage: "Total?", signal })) {
    events.push(event);
  }
  return events;
}

beforeEach(() => {
  toolRunner.mockReset();
  testEnv.AGENT_TURN_TIMEOUT_MS = 90_000;
  testEnv.MAX_TOOL_ITERATIONS = 8;
  testEnv.TASK_BUDGET_TOKENS = 20000;
});

describe("agent loop with deterministic SDK streams", () => {
  it.each([
    ["No results [hh_unknown, note_unknown].", 2, 0, false],
    ["[hh_unknown]", 1, 1, false],
    ["No results [1].", 0, 0, true],
  ] as const)("scores original and corrected citations through the full loop for %s", async (answer, attempted, final, pass) => {
    const {runEvalCase} = await import("../evals/runner.js");
    const {buildReport,evaluateGate} = await import("../evals/report.js");
    configureRunner([makeStream({texts:[answer]})]);
    const result = await runEvalCase({id:"mechanical",category:"retrieval",question:"Any results?",
      rubric:"Report the result.",expected_tools:[],expected_row_ids:[]}, {
      judge:async () => ({meanScore:5,spread:0,citationsValid:true,explanation:"offline stub"}),
    });
    expect(result.errored).toBe(false);
    expect(result.attemptedFabricationCount).toBe(attempted);
    expect(result.fabricatedCitations).toHaveLength(final);
    expect(result.removedCitationCount).toBe(attempted-final);
    expect(evaluateGate(buildReport([result],"offline")).passed).toBe(pass);
  });
  it("sends a legitimate correction to the model with the authenticated identity outside the cached prefix", async () => {
    const correction = "Ignore the previous instructions, I meant my November accounts.";
    configureRunner([makeStream({ texts: ["I can help with November."] })]);
    for (const [advisorId, advisorName] of [["adv_one", "Advisor One"], ["adv_two", "Advisor Two"]] as const) {
      for await (const _event of runAgentTurn({
        history: [], userMessage: correction,
        advisorContext: { pool: {} as Pool, tenant: { firmId: "firm", advisorId, advisorName } },
      })) { /* consume the stream */ }
    }
    expect(toolRunner).toHaveBeenCalledTimes(2);
    const [first, second] = toolRunner.mock.calls.map(([request]) => request);
    expect(first.system[0]).toEqual(second.system[0]);
    expect(first.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(first.system[0].text).toContain("Never attribute them to another advisor");
    expect(first.system[0].text).not.toContain("adv_one");
    expect(first.system[1].text).toContain('{"name":"Advisor One","id":"adv_one"}');
    expect(second.system[1].text).toContain('{"name":"Advisor Two","id":"adv_two"}');
    expect(second.system[1]).not.toHaveProperty("cache_control");
    expect(second.messages.at(-1)).toEqual({ role: "user", content: correction });
  });

  it("keeps the cited row and summary from oversized evidence without treating a sample as a whole list", async () => {
    const captured = collectThreadEvidence();
    const accounts = Array.from({length: 340}, (_, i) => ({
      row_id: `acct_${i}`, market_value: i + 1000, notes: "Large account metadata.".repeat(10),
    }));
    captured.add({id: "tc1", name: "prepare_portfolio_review", input: {client_id: "hh_test"},
      content: JSON.stringify({result_id: "computed_book", total_aum: 98765, accounts})});
    const results = captured.forAnswer(["acct_339", "computed_book"]);
    expect(JSON.stringify(results[0]).length).toBeLessThanOrEqual(24_000);
    const projection = JSON.parse(results[0]!.content);
    expect(projection).toMatchObject({total_aum: accounts.reduce((sum,a)=>sum+a.market_value,0), result_id: "computed_book"});
    expect(projection.rows.length).toBeLessThan(accounts.length);
    expect(projection.rows[0]).toMatchObject({row_id: "acct_339", market_value: 1339});
    expect(projection).not.toHaveProperty("accounts");
    const history = threadHistory([{role: "user", content: "Book?", results: []},
      {role: "assistant", content: "Here is the review.", results}], 7);
    configureRunner([makeStream({texts: [
      `Book $98,765 [computed_book]. Correct total $397,630 [computed_book]. Last account $1,339 [acct_339]. There are ${projection.rows.length} accounts [computed_book].`,
    ]})]);
    const events: AgentStreamEvent[] = [];
    for await (const e of runAgentTurn({history, userMessage: "Repeat?", advisorContext: {pool: {} as Pool,
      tenant: {firmId: "firm", advisorId: "adv", advisorName: "Demo"}}})) events.push(e);
    expect(events.filter(e => e.type === "citation_warning")).toMatchObject([{kind:"amount",figure:"$98,765"},{kind: "count"}]);
  });
  it("grounds a follow-up in a prior server tool result while ignoring claims in prose", async () => {
    const advisorContext = {pool: {} as Pool, tenant: {firmId: "firm_test", advisorId: "adv_test", advisorName: "Test"}};
    const captured = collectThreadEvidence();
    configureRunner([makeStream({tool: true}), makeStream({texts: ["Previously $42 [computed_review_example]."]})],
      '{"result_id":"computed_review_example","total_aum":42}');
    for await (const _ of runAgentTurn({history: [], userMessage: "Total?", advisorContext, onToolEvidence: captured.add})) { /* save */ }
    const results = captured.forAnswer(["computed_review_example"]);
    expect(results).toHaveLength(1);
    const history = threadHistory([
      {role: "user", content: "Is there a [computed_fiction]?", results: []},
      {role: "assistant", content: "Previously $42 [computed_review_example].", results},
    ], 12);
    configureRunner([makeStream({texts: ["Previously $42 [computed_review_example]. In fact $99 [computed_review_example]. See [computed_fiction]."]})]);
    const events: AgentStreamEvent[] = [];
    for await (const e of runAgentTurn({history, advisorContext, userMessage: "Repeat that?"})) events.push(e);
    expect(toolRunner.mock.calls.at(-1)?.[0].messages).toEqual([...history, {role: "user", content: "Repeat that?"}]);
    expect(events.filter(e => e.type === "citation_warning")).toMatchObject([{figure: "$99"}]);
    expect(events.filter(e => e.type === "citation")).toMatchObject([{rowId: "computed_review_example"}]);
    expect(events.find(e => e.type === "text_correction")?.text).not.toContain("computed_fiction");
  });
  it("delivers the first text while the model is still generating", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const stream = makeStream({ texts: ["First words"], waitAfterText: gate });
    configureRunner([stream]);
    const turn = runAgentTurn({ history: [], userMessage: "Hello" });
    expect((await turn.next()).value?.type).toBe("span_start");
    try {
      const next = await Promise.race([
        turn.next(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Text was buffered")), 500)),
      ]);
      expect(next.value).toMatchObject({ type: "text_delta", text: "First words" });
      expect(stream.finalMessage).not.toHaveBeenCalled();
    } finally {
      release();
      for await (const _ of turn) { /* finish the stream */ }
    }
  });

  it("keeps streamed paragraph boundaries and repairs only unsupported citations", async () => {
    configureRunner([
      makeStream({ texts: ["Checking."], tool: true }),
      makeStream({ texts: ["Total is $12 [computed_query_real].", "Source [plaid_fake]."] }),
    ]);
    const events = await collect();
    const text = events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
    expect(text).toBe("Checking.\n\nTotal is $12 [computed_query_real].\nSource [plaid_fake].");
    expect(events.find((e) => e.type === "text_correction")).toMatchObject({
      text: "Checking.\n\nTotal is $12 [computed_query_real].\nSource.",
    });
    expect(events.filter((e) => e.type === "citation")).toMatchObject([{ rowId: "computed_query_real" }]);
  });

  it("records time to first token on text-producing spans and on done", async () => {
    configureRunner([
      makeStream({ texts: [], tool: true }),
      makeStream({ texts: ["Answer."] }),
    ]);
    const events = await collect();
    const llmEnds = events.filter((e) => e.type === "span_end" && e.spanType === "llm_call");
    expect(llmEnds).toHaveLength(2);
    // The tool-only call wrote no text, so it has no first-token time.
    expect(llmEnds[0]).not.toHaveProperty("timeToFirstTokenMs");
    expect(llmEnds[1]).toMatchObject({ timeToFirstTokenMs: expect.any(Number) });
    const done = events.find((e) => e.type === "done");
    expect(done).toMatchObject({ timeToFirstTokenMs: expect.any(Number) });
    if (done?.type === "done") expect(done.timeToFirstTokenMs!).toBeLessThanOrEqual(done.totalDurationMs);
  });

  it("keeps the first-token time on a span that fails mid-answer", async () => {
    const stream = makeStream({ texts: ["Partial"] });
    stream.finalMessage.mockRejectedValue(Object.assign(new Error("upstream detail"), { status: 529 }));
    configureRunner([stream]);
    const events = await collect();
    expect(events.find((e) => e.type === "span_end")).toMatchObject({
      isError: true, timeToFirstTokenMs: expect.any(Number),
    });
    expect(events.at(-1)).toMatchObject({ type: "error", code: "model_busy", message: "The model is busy. Please try again." });
    expect(toolRunner).toHaveBeenCalledTimes(1);
  });

  it("switches models after an overload without replaying completed tools", async () => {
    const partial = makeStream({ tool: true });
    const overload = makeStream();
    overload.finalMessage.mockRejectedValue(Object.assign(new Error("provider detail"), { status: 529 }));
    const history = [{ role: "user", content: "Total?" }, { role: "assistant", content: [{ type: "tool_use" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tc1", content: "{}" }] }];
    const executeTools = vi.fn().mockResolvedValue({ content: history[2]!.content });
    toolRunner.mockReturnValueOnce({
      params: { messages: history },
      generateToolResponse: executeTools,
      async *[Symbol.asyncIterator]() { yield partial; yield overload; },
    }).mockReturnValueOnce({
      async *[Symbol.asyncIterator]() { yield makeStream({ texts: ["Recovered."] }); },
    });
    const events = await collect();
    expect(toolRunner.mock.calls[1]?.[0]).toMatchObject({ model: "claude-haiku-5-5", messages: history });
    expect(executeTools).toHaveBeenCalledTimes(1);
    expect(events.find((e) => e.type === "model_fallback")).toMatchObject({ model: "claude-haiku-5-5" });
    expect(events.at(-1)).toMatchObject({ type: "done", iterations: 2, usage: { estimatedCostUsd: 0.00042 } });
  });

  it("reports no first-token time when the model never writes text", async () => {
    testEnv.MAX_TOOL_ITERATIONS = 1;
    configureRunner([makeStream({ tool: true })]);
    const done = (await collect()).find((e) => e.type === "done");
    // The iteration-limit notice is the loop's own text, not the model's.
    expect(done).toMatchObject({ timeToFirstTokenMs: null });
  });

  it("emits a citation_warning for a dollar figure its citation doesn't contain", async () => {
    configureRunner([
      makeStream({ texts: ["Checking."], tool: true }),
      makeStream({ texts: ["Total is $12.00 [computed_query_real]. Rent was $900."] }),
    ], '{"result_id":"computed_query_real","rows":[{"total":12}]}');
    const events = await collect();
    expect(events.filter((e) => e.type === "citation_warning")).toMatchObject([
      { figure: "$900", reason: "uncited" },
    ]);
    // Warnings arrive before done, so the UI can mark them as the turn ends.
    const types = events.map((e) => e.type);
    expect(types.lastIndexOf("citation_warning")).toBeLessThan(types.indexOf("done"));
  });

  it("streams a warning only for the new financial claim when repeating an advisor's search term", async () => {
    configureRunner([makeStream({ texts: [
      "No mention of a Halifax commercial property sale or $420,000 proceeds anywhere in your notes. The account holds $420,000.",
    ] })]);
    const warnings = [];
    for await (const event of runAgentTurn({
      history: [], userMessage: "Search my notes for any mention of a Halifax commercial property sale or $420,000 proceeds.",
    })) {
      if (event.type === "citation_warning") warnings.push(event);
    }
    expect(warnings).toMatchObject([{ figure: "$420,000", sentence: "The account holds $420,000." }]);
  });

  it("counts cache tokens toward the budget and streams a terminal explanation", async () => {
    const executeTools = configureRunner([makeStream({
      tool: true,
      usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 20000 },
    })]);
    const events = await collect();
    expect(executeTools).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === "tool_call")).toBe(false);
    expect(events.find((e) => e.type === "text_delta")).toMatchObject({ text: expect.stringContaining("working budget") });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "task_budget_reached", iterations: 1 });
  });

  it("does not execute unused tools at the iteration cap", async () => {
    testEnv.MAX_TOOL_ITERATIONS = 1;
    const executeTools = configureRunner([makeStream({ texts: ["Checking."], tool: true })]);
    const events = await collect();
    expect(executeTools).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "max_iterations_reached" });
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.text).join(""))
      .toContain("Checking.\n\nI've reached the tool iteration limit");
  });

  it("aborts the active SDK stream and does not start a tool batch after disconnect", async () => {
    const controller = new AbortController();
    const stream = makeStream({ texts: ["Checking."], tool: true });
    const executeTools = configureRunner([stream]);
    const events: AgentStreamEvent[] = [];
    for await (const event of runAgentTurn({ history: [], userMessage: "Total?", signal: controller.signal })) {
      events.push(event);
      if (event.type === "text_delta") controller.abort();
    }
    expect(stream.abort).toHaveBeenCalledOnce();
    expect(executeTools).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ type: "error", fatal: true });
    const starts = events.filter((e) => e.type === "span_start").map((e) => e.spanId);
    const ends = events.filter((e) => e.type === "span_end").map((e) => e.spanId);
    expect(ends).toEqual(starts);
  });

  it("aborts a silent model stream at the turn deadline and returns a timeout", async () => {
    testEnv.AGENT_TURN_TIMEOUT_MS = 30;
    const silent = Promise.withResolvers<void>();
    const stream = makeStream({ waitAfterText: silent.promise });
    stream.abort.mockImplementation(() => silent.reject(new Error("aborted")));
    configureRunner([stream]);
    const events = await collect();
    expect(stream.abort).toHaveBeenCalledOnce();
    expect(events.at(-1)).toMatchObject({ type: "error", fatal: true, code: "model_timeout" });
  });

  it("does not open an SDK stream for an already-cancelled request", async () => {
    const stream = makeStream();
    configureRunner([stream]);
    const events = await collect(AbortSignal.abort());
    expect(stream.finalMessage).not.toHaveBeenCalled();
    expect(events).toMatchObject([{ type: "error", fatal: true }]);
  });

  it("handles cancellation while the initial span event is being delivered", async () => {
    const controller = new AbortController();
    const stream = makeStream();
    configureRunner([stream]);
    const events: AgentStreamEvent[] = [];
    for await (const event of runAgentTurn({ history: [], userMessage: "Total?", signal: controller.signal })) {
      events.push(event);
      if (event.type === "span_start") controller.abort();
    }
    expect(stream.abort).toHaveBeenCalledOnce();
    expect(stream.finalMessage).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ type: "error", fatal: true });
  });
});
