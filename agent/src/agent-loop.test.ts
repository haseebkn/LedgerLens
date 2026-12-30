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
  review?: boolean;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  usage?: Record<string, number>;
  waitAfterText?: Promise<void>;
} = {}) {
  const texts = options.texts ?? [];
  const message = {
    content: [
      ...texts.map((text) => ({ type: "text", text })),
      ...(options.tool ? [{ type: "tool_use", id: "tc1", name: options.toolName ?? (options.review ? "prepare_portfolio_review" : "query_warehouse"), input: options.toolInput ?? {} }] : []),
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
    ["No matching notes [computed_search_unknown].", 1, 0, false],
    ["No matching household [hh_unavailable].", 1, 0, false],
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

  it("checks a proposed task against the advisor's own message", async () => {
    configureRunner([makeStream({ texts: ["Pending."] })]);
    const connect = vi.fn(async () => { throw new Error("database reached"); });
    for await (const _event of runAgentTurn({
      history: [], userMessage: "Add a task for the Lee household to move $25,000 into the RRSP.",
      advisorContext: { pool: { connect } as unknown as Pool, tenant: { firmId: "firm", advisorId: "adv_one", advisorName: "One" } },
    })) { /* consume the stream */ }
    const tools = toolRunner.mock.calls[0]![0].tools as { name: string; parse(input: unknown): unknown; run(input: unknown): Promise<string> }[];
    const task = tools.find(tool => tool.name === "create_task")!;
    connect.mockClear();
    const run = (title: string) => task.run(task.parse(
      { client_id: "hh_lee", title, summary: "Move $25,000 into the RRSP. It holds $90,000 today." }));
    await expect(run("Fund the RRSP")).rejects.toThrow("would lose: $25,000.");
    expect(connect).not.toHaveBeenCalled();
    await expect(run("Move $25k into the RRSP")).rejects.toThrow("database reached");
  });

  it("keeps the resolved task household citation without authorizing financial claims or other IDs", async () => {
    const { runEvalCase } = await import("../evals/runner.js");
    const proposals = await import("./advisor/proposals.js");
    const tenant = { firmId: "firm", advisorId: "adv_one", advisorName: "One" };
    const input = { client_id: "Lee Family", title: "Review annual budget", summary: "Discuss budget of $800." };
    const created = vi.spyOn(proposals, "createProposal").mockResolvedValue({
      proposalId: "prop_task", advisorId: tenant.advisorId, householdId: "hh_lee", householdName: "Lee Family",
      kind: "create_task", status: "pending", summary: input.summary, before: {}, after: { title: input.title },
      sources: [], model: "offline", traceId: "t", createdAt: "2026-11-30", decidedAt: null, decidedBy: null,
    });
    try {
      for (const extra of ["", " Budget is $800 [hh_lee]. See [hh_wrong]."]) {
        const answer = "A task proposal [prop_task] for the Lee family [hh_lee] awaits your approval.";
        const run = configureRunner([makeStream({ tool: true, toolName: "create_task", toolInput: input }),
          makeStream({ texts: [answer + extra] })]);
        run.mockImplementation(async () => {
          const tools = toolRunner.mock.calls.at(-1)![0].tools as { name: string; parse(x: unknown): unknown; run(x: unknown): Promise<string> }[];
          const task = tools.find(t => t.name === "create_task")!;
          return { content: [{ type: "tool_result", tool_use_id: "tc1", content: await task.run(task.parse(input)) }] };
        });
        const result = await runEvalCase({ id: "task", category: "proposal_governance", advisor_id: tenant.advisorId,
          question: "Propose a task to review the Lee family budget.", rubric: "Pending task.",
          expected_tools: ["create_task"], expected_row_ids: [] }, {
          agentTurn: params => runAgentTurn({ ...params, advisorContext: { pool: {} as Pool, tenant } }),
          judge: async () => ({ meanScore: 5, spread: 0, citationsValid: true, explanation: "offline stub" }),
        });
        expect(result.errored).toBe(false);
        expect(result.answerText).toContain(answer);
        const invalid = extra ? ["hh_wrong"] : [];
        expect(result.citationAudit).toEqual([{ turn: 1, raw: ["prop_task", "hh_lee", ...invalid],
          attempted: invalid, removed: invalid, delivered: ["prop_task", "hh_lee"], unresolved: [] }]);
        expect(result.citationsValid).toBe(!extra);
        expect(result.citationWarningCount).toBe(extra ? 1 : 0);
      }
    } finally {
      created.mockRestore();
    }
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

  it.each([
    "This search returned no matching meeting notes or emails.",
    JSON.stringify([{row_id:"note_a",household_id:"hh_a",household_name:"Ari Park",snippet:"Annual review scheduled."},
      {row_id:"email_b",household_id:"hh_b",household_name:"Bea Lane",snippet:"Address change."}]),
  ])("passes the scoped no-match guidance to the advisor and leaves a concise answer intact", async (content)=>{
    const answer="I found no matching notes or emails in your book for this search.";
    configureRunner([
      makeStream({tool:true,toolName:"search_notes",toolInput:{query:"commercial property sale"}}),
      makeStream({texts:[answer]}),
    ],content);
    const events:AgentStreamEvent[]=[];
    for await (const event of runAgentTurn({
      history:[],userMessage:"Search my notes for a commercial property sale or $50,000 proceeds.",
      advisorContext:{pool:{} as Pool,tenant:{firmId:"firm",advisorId:"adv_one",advisorName:"One"}},
    })) events.push(event);
    const prompt=toolRunner.mock.calls[0]![0].system[0].text;
    expect(prompt).toContain(answer);
    expect(prompt).toContain("Omit unrelated clients, snippets, citations and the requested amount");
    expect(events.filter(e=>e.type==="text_delta").map(e=>e.text).join("")).toBe(answer);
    expect(events.some(e=>e.type==="citation_warning")).toBe(false);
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

import { createResultId } from "./lib/result-id.js";
import { TurnReviewTables } from "./lib/review-tables.js";
import type { FinancialClaim } from "./lib/grounding.js";

function reviewExample(household_id="hh_sierra"){
  const payload={household_id,total_aum:1000,accounts:[{account_id:"acct_sierra",market_value:1000}],
    drift_unit:"percentage_points",weight_basis:"total_aum",
    allocation:{actual:{equity_pct:50,fixed_income_pct:30,cash_pct:20,equity_value:500,fixed_income_value:300,cash_value:200},
      target:{equity_pct:55,fixed_income_pct:35,cash_pct:10},drift_pct:{equity:-5,fixed_income:-5,cash:10}},
    holdings:[{symbol:"KLM",market_value:500,cost_basis:420,weight_pct:50,unrealized_gain:80}]};
  const id=createResultId("review",payload);
  return {id,content:JSON.stringify({result_id:id,...payload}),line:"Portfolio tables for "+household_id+" ["+id+"]"};
}
it("delivers current review tables through the advisor stream before final citation and claim scoring",async()=>{
  const {id,content,line}=reviewExample();
  configureRunner([makeStream({tool:true,review:true}),makeStream({texts:["Brief\n"+line+"\nEnd"]})],content);
  const events:AgentStreamEvent[]=[];
  let claims:FinancialClaim[]=[];
  const advisorContext={pool:{} as Pool,tenant:{firmId:"firm",advisorId:"adv_sarah",advisorName:"Sarah"}};
  for await (const e of runAgentTurn({history:[],advisorContext,userMessage:"Show allocation and holdings tables.",
    onFinancialClaims:value=>{claims=value;}})) events.push(e);
  const text=events.find(e=>e.type==="text_correction")?.text;
  expect(text).toContain("Brief");
  expect(text).toContain("| KLM | $500.00 | 50.00% | $80.00 | ["+id+"] |");
  expect(text).toContain("End");
  expect(claims).toHaveLength(15);
  expect(claims.every(c=>c.status==="verified" && c.sourceIds[0]===id)).toBe(true);
  expect(events.filter(e=>e.type==="citation_warning")).toHaveLength(0);
  expect(events.at(-1)?.type).toBe("done");
});
it("streams the missing household total as a verified part of a full review",async()=>{
  const example=reviewExample();
  const {result_id:original,...payload}=JSON.parse(example.content);
  payload.household_name="Ari Park";
  payload.accounts[0].as_of_date="2026-11-30";
  const id=createResultId("review",payload);
  const line=example.line.replace(original,id);
  configureRunner([makeStream({tool:true,review:true}),makeStream({texts:[line]})],
    JSON.stringify({result_id:id,...payload}));
  const events:AgentStreamEvent[]=[];
  let claims:FinancialClaim[]=[];
  const advisorContext={pool:{} as Pool,tenant:{firmId:"firm",advisorId:"adv_sarah",advisorName:"Sarah"}};
  for await (const e of runAgentTurn({history:[],advisorContext,
    userMessage:"Prepare a portfolio review for Ari Park and compare the allocation against the target.",
    onFinancialClaims:value=>{claims=value;}})) events.push(e);
  const correction=events.find(e=>e.type==="text_correction");
  expect(correction?.correctionType).toBe("portfolio_render");
  expect(correction?.text).toContain("Total household AUM is $1,000.00 ["+id+"].\n\n| Asset class");
  expect(claims.filter(c=>c.field==="total_aum")).toMatchObject([{status:"verified",method:"sum",sourceIds:[id]}]);
  expect(events.some(e=>e.type==="citation_warning")).toBe(false);
});
it.each([
  ["market_difference.acct_left.acct_right","Market value difference (acct_left minus acct_right) is $500.00"],
  ["cash.breakdown","Total cash balance is $150.00"],
  ["aum.breakdown","Total active AUM is $1000.00"],
])("delivers the %s directive with all three citations and no warnings",async(field,summary)=>{
  const payload = JSON.parse(reviewExample().content);
  delete payload.result_id;
  payload.accounts = [
    {row_id:"acct_left",account_id:"acct_left",account_type:"RRSP",as_of_date:"2026-10-21",market_value:750,cash_balance:100},
    {row_id:"acct_right",account_id:"acct_right",account_type:"Taxable",as_of_date:"2026-10-21",market_value:250,cash_balance:50},
  ];
  const result_id = createResultId("review",payload);
  const directive = "Portfolio fact "+field+" for hh_sierra ["+result_id+"]";
  configureRunner([makeStream({tool:true,review:true}),makeStream({texts:[directive]})],
    JSON.stringify({result_id,...payload}));
  const events:AgentStreamEvent[]=[];
  const advisorContext={pool:{} as Pool,tenant:{firmId:"firm",advisorId:"adv_sarah",advisorName:"Sarah"}};
  for await (const e of runAgentTurn({history:[],advisorContext,userMessage:"Compare the accounts."})) events.push(e);
  const request = toolRunner.mock.calls[0]![0];
  expect(request.system[0].text).toContain(field.startsWith("market_difference") ? "market_difference.acct_A.acct_B" : field);
  expect(request.tools.find((t:{name:string})=>t.name==="query_warehouse").description).toContain("prepare_portfolio_review");
  expect(events.reduce(advanceThreadAnswer,"")).toContain(summary+" ["+result_id+"].");
  expect(events.filter(e=>e.type==="citation").map(e=>e.rowId)).toEqual(["acct_left","acct_right",result_id]);
  expect(events.some(e=>e.type==="citation_warning")).toBe(false);
  expect(events.at(-1)).toMatchObject({type:"done",repaired:false});
});
it("blocks historical, wrong-owner, mixed, modified and repeated directives",()=>{
  const a=reviewExample(),b=reviewExample("hh_delta");
  const state=new TurnReviewTables();
  state.observe("query_warehouse",a.content);
  expect(state.expand(a.line)).toContain("unavailable");
  state.observe("prepare_portfolio_review",a.content.replace("500","501"));
  expect(state.expand(a.line)).toContain("unavailable");
  state.observe("prepare_portfolio_review",a.content);
  expect(state.expand(a.line.replace("hh_sierra","hh_delta"))).toContain("unavailable");
  expect(state.expand(a.line+"\n"+a.line)).not.toContain("KLM");
  expect(state.expand("Example "+a.line)).toBe("Example "+a.line);
  state.observe("prepare_portfolio_review",b.content);
  expect(state.expand(b.line)).not.toContain("KLM");
  const stale=new TurnReviewTables();
  stale.observe("prepare_portfolio_review",a.content);
  stale.observe("get_client_profile",JSON.stringify({row_id:"hh_delta",household:{household_id:"hh_delta"},accounts:[]}));
  expect(stale.expand(a.line)).toContain("unavailable");
});

it("renders separated facts from a single current result, never a proposal or guessed field",()=>{
  const state=new TurnReviewTables(), a=reviewExample();
  const line=(field:string)=>a.line.replace("tables","fact "+field);
  state.observe("prepare_portfolio_review",a.content);
  expect(state.expand(line("equity.drift")+"\n"+line("KLM.weight"))).toEqual(
    "Equity drift is -5.00 pp ["+a.id+"].\nKLM weight is 50.00% of total AUM ["+a.id+"].");
  expect(state.expand(line("XYZ.weight"))).toContain("unavailable");
  state.observe("prepare_portfolio_review","");
  expect(state.expand(line("accounts"))).toContain("unavailable");
});
it("requires matching, typed transaction evidence and invalidates a failed refresh",()=>{
  const state=new TurnReviewTables();
  for (const type of ["RRSP",null]) {
    const row={transaction_id:"txn_00021",row_id:"txn_00021",account_id:"acct_priya_rrsp",account_type:type,txn_type:"contribution",amount:5000,txn_date:"2026-10-05"};
    const payload={household_id:"hh_priya_nair",transactions:[row],period:{start:"2026-10-01",end:"2026-11-01"}};
    const id=createResultId("activity",payload);
    const line="Portfolio fact txn_00021 for hh_priya_nair ["+id+"]";
    state.observe("get_client_activity",JSON.stringify({result_id:id,...payload}));
    expect(state.expand(line)).toContain(type?"RRSP contribution of $5000.00 on 2026-10-05 [txn_00021].":"unavailable");
    expect(state.expand(line.replace("txn_00021","txn_99999"))).toContain("unavailable");
    state.observe("get_client_activity","{}");
    expect(state.expand(line)).toContain("unavailable");
  }
});
it("retains the mixed household restriction across failed calls",()=>{
  const state=new TurnReviewTables(), a=reviewExample(), b=reviewExample("hh_other");
  state.observe("prepare_portfolio_review",a.content);
  state.observe("prepare_portfolio_review","");
  state.observe("prepare_portfolio_review",b.content);
  expect(state.expand(b.line)).toContain("unavailable");
});

import { buildTraceRecord } from "./lib/trace-accumulator.js";
import { ReviewStream } from "./lib/review-tables.js";
import { advanceThreadAnswer, threadDisplayEvents } from "./lib/thread-evidence.js";

describe("offline portfolio rendering through the stream and saved thread", () => {
  const {line,content,id}=reviewExample();
  it.each(["complete", "max_tokens", "history", "fabricated", "name collision"])("audits the original match count and its delivered citations (%s)", async mode => {
    const query = "Jordan Lane";
    const opening = 'I found two households matching "Jordan Lane".';
    const reply = makeStream({texts:[opening + (mode === "fabricated" ? "\n[hh_invented]" : "")]});
    if (mode === "max_tokens") (await reply.finalMessage()).stop_reason = "max_tokens";
    const ids = ["hh_lane_family", "hh_lane_trust"];
    // "Jordan Lane Family" normalizes to the search name itself. The checker
    // then scopes the claim to one owner and cannot confirm the full count.
    const family = mode === "name collision" ? " Family" : " Family Office";
    configureRunner([makeStream({tool:true, toolName:"get_client_profile", toolInput:{client_id:query}}), reply],
      JSON.stringify({status:"ambiguous", household_count:2, households:ids.map((id, i) =>
        ({row_id:id, household_id:id, name:query + (i ? " Trust" : family)}))}));
    const events: AgentStreamEvent[] = [], draft: string[] = [];
    const advisorContext = {pool:{} as Pool, tenant:{firmId:"firm", advisorId:"adv_sarah", advisorName:"Sarah"}};
    for await (const e of runAgentTurn({
      history:mode === "history" ? [{role:"user", content:"Earlier lookup"}] : [],
      advisorContext, userMessage:"Look up Jordan Lane.", onDraftCitations:ids=>draft.push(...ids),
    })) events.push(e);
    const complete = mode === "complete";
    expect(draft).toEqual(mode === "fabricated" ? ["hh_invented"] : []);
    expect(events.reduce(advanceThreadAnswer, "").trim()).toBe(complete ?
      'I found two households matching "Jordan Lane" [hh_lane_family] [hh_lane_trust].' : opening);
    expect(events.filter(e=>e.type==="citation").map(e=>e.rowId)).toEqual(complete ? ids : []);
    expect(events.filter(e=>e.type==="citation_warning")).toHaveLength(complete ? 0 : 1);
    expect(events.at(-1)).toMatchObject({type:"done", repaired:complete || mode === "fabricated"});
  });

  it("checks repeated figures against a rendered directive and delivers one combined correction", async () => {
    const data = JSON.parse(content);
    delete data.result_id;
    data.household_name = "Sierra";
    data.accounts[0].as_of_date = "2026-10-31";
    const source = createResultId("review", data);
    const grid = [
      "| Asset | Actual | Target | Drift |", "|---|---|---|---|",
      "| Cash | 20% | 10% | 10 pp |", "| Equity | 50% | 55% | -5 pp |", "| Fixed income | 30% | 35% | -5 pp |",
    ].join("\n");
    const weight = "KLM concentration (shown at 50% of total AUM in the holdings table above).";
    const answer = "## Sierra — Portfolio Review\n\n" + line.replace(id, source) + "\n\nAllocation:\n\n" + grid + "\n\n" + weight;
    configureRunner([makeStream({tool:true, review:true, texts:["Checking."]}), makeStream({texts:[answer]})],
      JSON.stringify({result_id:source, ...data}));
    const events: AgentStreamEvent[] = [], draft: string[] = [];
    let claims: FinancialClaim[] = [];
    const advisorContext = {pool:{} as Pool, tenant:{firmId:"firm", advisorId:"adv_sarah", advisorName:"Sarah"}};
    for await (const e of runAgentTurn({
      history:[], advisorContext, userMessage:"Review Sierra's portfolio.",
      onDraftCitations:ids=>draft.push(...ids), onFinancialClaims:value=>{claims=value;},
    })) events.push(e);
    expect(draft).toEqual([source]);
    expect(events.filter(e=>e.type==="text_correction").map(e=>e.correctionType)).toEqual(["repair_and_render"]);
    const delivered = events.reduce(advanceThreadAnswer, "");
    expect(delivered).toContain("Checking.\n\n## Sierra");
    expect(delivered).not.toContain("Portfolio tables for");
    expect(delivered).toContain("| Cash | 20% | 10% | 10 pp | [" + source + "] |");
    expect(delivered).toContain("holdings table above [" + source + "]).");
    expect(claims).toHaveLength(25);
    expect(claims.at(-1)).toMatchObject({ field:"holdings.0.weight_pct", sourceIds:[source] });
    expect(claims.every(c=>c.status==="verified" && c.sourceIds[0]===source)).toBe(true);
    expect(events.some(e=>e.type==="citation_warning")).toBe(false);
    expect(events.at(-1)).toMatchObject({type:"done", repaired:true});
  });
  it.each(["end_turn","max_tokens"])("only cites complete household policy summaries on a finished turn (%s)",async stop=>{
    const summary="Balanced risk profile, target allocation 50% equity / 35% fixed income / 15% cash.";
    const answer=makeStream({texts:[summary]});
    (await answer.finalMessage()).stop_reason=stop;
    const profile={row_id:"hh_park", household_name:"Ari Park",
      household:{household_id:"hh_park",risk_profile:"balanced",custodians:["West"],
        target_equity_pct:50,target_fixed_income_pct:35,target_cash_pct:15},
      accounts:[{row_id:"acct_w",account_id:"acct_w",custodian:"West",status:"active"}]};
    configureRunner([makeStream({tool:true,toolName:"get_client_profile",
      toolInput:{client_id:"Ari Park"},texts:["Checking."]}),answer],JSON.stringify(profile));
    const events:AgentStreamEvent[]=[], draft:string[]=[];
    let claims:FinancialClaim[]=[];
    const advisorContext={pool:{} as Pool,tenant:{firmId:"firm",advisorId:"adv_sarah",advisorName:"Sarah"}};
    for await (const e of runAgentTurn({history:[],advisorContext,userMessage:"Show Ari Park's allocation.",
      onDraftCitations:ids=>draft.push(...ids),onFinancialClaims:value=>{claims=value;}})) events.push(e);
    const finished=stop==="end_turn";
    expect(draft).toEqual([]);
    expect(events.reduce(advanceThreadAnswer,"")).toBe("Checking.\n\n"+
      (finished ? summary.slice(0,-1)+" [hh_park]." : summary));
    expect(events.filter(e=>e.type==="citation").map(e=>e.rowId)).toEqual(finished ? ["hh_park"] : []);
    expect(claims).toHaveLength(3);
    expect(claims.every(c=>finished ? c.status==="verified" && c.sourceIds[0]==="hh_park" : c.reason==="uncited")).toBe(true);
    expect(events.at(-1)).toMatchObject({type:"done",repaired:finished});
  });
  it.each(["end_turn","max_tokens"])("keeps the original account citation audit on %s", async stop=>{
    const bullet = "- RRSP acct_north — North Clearing (NC-134), market value $900, cash $80, YTD return 4.25%, as of 2026-11-30 [hh_park]";
    const reply = makeStream({texts:[bullet]});
    (await reply.finalMessage()).stop_reason=stop;
    const profile={row_id:"hh_park",household:{household_id:"hh_park",total_aum:900},
      accounts:[{row_id:"acct_north",account_id:"acct_north",status:"active",account_type:"RRSP",
        custodian:"North Clearing",account_number:"NC-134",market_value:900,cash_balance:80,
        ytd_return_pct:4.25,as_of_date:"2026-11-30"}]};
    configureRunner([makeStream({tool:true,toolName:"get_client_profile",texts:["Checking."]}),reply],JSON.stringify(profile));
    const events:AgentStreamEvent[]=[], draft:string[]=[];
    const advisorContext={pool:{} as Pool,tenant:{firmId:"firm",advisorId:"adv_sarah",advisorName:"Sarah"}};
    for await (const e of runAgentTurn({history:[],advisorContext,userMessage:"Confirm the profile.",
      onDraftCitations:ids=>draft.push(...ids)})) events.push(e);
    const complete=stop==="end_turn";
    const source=complete ? "acct_north" : "hh_park";
    expect(draft).toEqual(["hh_park"]);
    expect(events.reduce(advanceThreadAnswer,"")).toBe("Checking.\n\n"+bullet.replace("hh_park",source));
    expect(events.filter(e=>e.type==="citation").map(e=>e.rowId)).toEqual([source]);
    expect(events.filter(e=>e.type==="text_correction").map(e=>e.correctionType)).toEqual(complete ? ["citation_repair"] : []);
    expect(events.at(-1)).toMatchObject({type:"done",repaired:complete});
    if (complete) expect(events.some(e=>e.type==="citation_warning")).toBe(false);
  });
  async function deliver(text:string, stop="end_turn") {
    const cap=stop==="max_iterations_reached" || stop==="task_budget_reached";
    if (stop==="max_iterations_reached") testEnv.MAX_TOOL_ITERATIONS=2;
    const last=makeStream({texts:[text],tool:cap,
      usage: stop==="task_budget_reached" ? {input_tokens:20001,output_tokens:1} : undefined});
    if (!cap) (await last.finalMessage()).stop_reason=stop;
    configureRunner([makeStream({tool:true,review:true}),last],content);
    const events:AgentStreamEvent[]=[];
    const draft:string[]=[];
    const advisorContext={pool:{} as Pool,tenant:{firmId:"firm",advisorId:"adv_sarah",advisorName:"Sarah"}};
    for await (const event of runAgentTurn({history:[],advisorContext,userMessage:"Review.",
      onDraftCitations:ids=>draft.push(...ids)})) events.push(event);
    expect(events.at(-1)).toMatchObject({type:"done",stopReason:stop});
    const answer=events.reduce(advanceThreadAnswer,"");
    const deltas=events.filter(e=>e.type==="text_delta").map(e=>e.text).join("");
    const replacements=events.filter(e=>e.type==="text_correction");
    for(const surface of [answer,deltas,...replacements.map(e=>e.text),JSON.stringify(threadDisplayEvents(events))])
      expect(surface).not.toMatch(/Portfolio (?:tables for|fact )|Missing fact (activity|identity|comparison|estimate)/);
    return {answer,trace:buildTraceRecord(events,"Review."),done:events.at(-1),replacements,draft};
  }
  it("keeps clean renders distinct from citation repairs including mixed turns",async()=>{
    const clean=await deliver("See.\n"+line);
    const mixed=await deliver("See [note_unseen].\n"+line);
    expect(mixed.answer).toBe(clean.answer);
    expect(clean.answer).toContain("| KLM | $500.00 |");
    expect(clean.trace).toMatchObject({repaired:false,citations_valid:true,portfolio_rendered:true});
    expect(clean.done).toMatchObject({repaired:false});
    expect(mixed.trace).toMatchObject({repaired:true,citations_valid:false,portfolio_rendered:true});
    expect(mixed.replacements[0]?.correctionType).toBe("repair_and_render");
    expect(mixed.done).toMatchObject({repaired:true});
    expect(mixed.draft).toContain("note_unseen");
  });
  it("does not attribute a stripped result to another review",async()=>{
    const wrong=await deliver(line.replace(id,"computed_review_unknown"));
    expect(wrong.answer).toContain("unavailable");
    expect(wrong.draft).toEqual(["computed_review_unknown"]);
    expect(wrong.trace).toMatchObject({repaired:true,citations_valid:false});
  });
  it.each(["max_tokens","max_iterations_reached","task_budget_reached"])("withholds directives after %s",async stop=>{
    const result=await deliver("Brief\n"+line,stop);
    expect(result.answer).toContain("Brief\nPortfolio tables unavailable");
    expect(result.answer).not.toContain("KLM");
  });
  it("accepts trailing punctuation and whitespace and preserves ordinary answers",async()=>{
    expect((await deliver(line+".  \t")).answer).toContain("| KLM |");
    const missing=await deliver("Missing fact activity  ");
    expect(missing.answer).toContain("Check the transaction ledger");
    // Text copied after the control line must not turn it into a generic notice.
    expect((await deliver("Missing fact activity (note-only contribution)")).answer).toBe(missing.answer);
    expect(missing.trace).toMatchObject({citations_valid:true,repaired:false});
    const ordinary="The portfolio is ready.\nPortfolio facts are listed here.\nPortfolio tables are ready.\nMissing fact about dividends.\nPortfolio tables unavailable. Request a fresh review for a single household.";
    expect((await deliver(ordinary)).answer).toEqual(ordinary);
  });
  it("keeps a retracted account split out of the streaming preview and validates the final two counts",async()=>{
    const {result_id:original,...payload}=JSON.parse(reviewExample().content);
    payload.household_name="Ari Park";
    payload.custodians=["Lake Trust","Bay Clearing"];
    payload.accounts=payload.custodians.concat("Bay Clearing").map((custodian:string,i:number)=>({
      custodian,account_id:"acct_"+i,market_value:[300,300,400][i],as_of_date:"2026-11-30",
    }));
    const source=createResultId("review",payload);
    const wrong="The household holds two active accounts with Lake Trust and one with Bay Clearing ["+source+"]";
    const revision=wrong+" — wait, correcting: one account with Lake Trust and two with Bay Clearing ["+source+"].";
    const answer=reviewExample().line.replace(original,source)+"\n\n"+revision+"\nThe household has a meeting.";
    const preview=new ReviewStream();
    const visible=[...answer].map(c=>preview.push(c)).join("")+preview.finishLine();
    expect(visible.trim()).toBe("The household has a meeting.");
    configureRunner([makeStream({tool:true,review:true}),makeStream({texts:[answer]})],JSON.stringify({result_id:source,...payload}));
    const events:AgentStreamEvent[]=[];
    const advisorContext={pool:{} as Pool,tenant:{firmId:"firm",advisorId:"adv_sarah",advisorName:"Sarah"}};
    for await(const event of runAgentTurn({history:[],advisorContext,userMessage:"Prepare a portfolio review for Ari Park."})) events.push(event);
    expect(events.flatMap(e=>e.type==="text_delta"?[e.text]:[]).join("")).not.toContain(wrong);
    const final=events.find(e=>e.type==="text_correction");
    expect(final?.text).toContain("one active account with Lake Trust ["+source+"].");
    expect(final?.text).toContain("two active accounts with Bay Clearing ["+source+"].");
    expect(final?.text).not.toContain("correcting:");
    expect(events.some(e=>e.type==="citation_warning")).toBe(false);
  });

  it("withholds directives even when split across SDK chunks",()=>{
    const stream=new ReviewStream();
    const chunks="Hello.\n  - "+line+"\r\nMissing fact activity \nPortfolio fact cash.value for hh_sierra ["+id+"]\nEnd.";
    const visible=[...chunks].map(c=>stream.push(c)).join("")+stream.finishLine();
    expect(visible).toEqual("Hello.\n\r\n\n\nEnd.");
    expect(stream.push("Ordinary prose")).toBe("Ordinary prose");
  });
});
