// In-memory HTTP responses for testing the SDK, real advisor tools, judge
// schema and simulated usage ledger. This module never forwards a request.
export function scriptedProvider() {
  let n = 0;
  const counts = { streamed: 0, judged: 0, reviewCalls: 0, tablesSeen: 0 };
  async function respond(request) {
    const body = await request.json();
    const message = {
      id: "msg_sim_" + ++n, type: "message", role: "assistant", model: body.model,
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 120, output_tokens: 1 },
    };
    const judge = body.tools?.find(t => t.name === "submit_judgment");
    if (judge) {
      if (judge.strict !== true) throw new Error("The judge schema is not enforced.");
      counts.judged++;
      const answer = JSON.parse(body.messages[0].content).answer;
      if (answer.includes("| Asset class |") && answer.includes("| Symbol |")) counts.tablesSeen++;
      // Intentionally fail quality checks to exercise the distinction between
      // a complete execution and a passing gate.
      return Response.json({ ...message, stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "toolu_offline_" + n, name: "submit_judgment",
          input: { score: 1, citations_valid: false, explanation: "Scripted negative control." } }] });
    }
    if (!body.stream) throw new Error("Unexpected non-streaming call.");
    counts.streamed++;
    const last = body.messages.at(-1).content;
    const result = Array.isArray(last) && last.find(b => b.type === "tool_result");
    const review = typeof last === "string" && last.includes("For Liam MacLeod, subtract taxable");
    let text = "Scripted rehearsal. No financial recommendation.";
    if (result) {
      const payload = JSON.parse(result.content);
      text = "Portfolio tables for " + payload.household_id + " [" + payload.result_id + "]";
    }
    if (review) counts.reviewCalls++;
    const block = review
      ? { type: "tool_use", id: "toolu_offline_" + n, name: "prepare_portfolio_review", input: {} }
      : { type: "text", text: "" };
    const delta = review
      ? { type: "input_json_delta", partial_json: JSON.stringify({ client_id: "Liam MacLeod" }) }
      : { type: "text_delta", text };
    const events = [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: review ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 40 } },
      { type: "message_stop" },
    ];
    return new Response(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } });
  }
  return { counts, respond };
}
