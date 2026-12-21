// Script only the model response. Citation IDs, names, and amounts in answers
// come from the tool result returned by the running agent and its database.
export function advisorChatReply(messages, result, id) {
  const question = messages.findLast((m) => m.role === "user" && typeof m.content === "string")?.content ?? "";
  if (question === "Stream slowly so I can stop") {
    return { blocks: [{ type: "text", pieces: ["Starting the answer.", " Finished the answer."] }], stopReason: "end_turn", pauseMs: 1500 };
  }
  if (question === "Prepare a follow-up task for Priya Nair.") {
    if (result !== null) {
      const { status } = JSON.parse(result);
      if (status !== "pending") throw new Error("Expected a pending task");
      return { blocks: [{ type: "text", pieces: ["The task is ready for your review."] }], stopReason: "end_turn" };
    }
    return { blocks: [{ type: "tool_use", id, name: "create_task", input: {
      client_id: "Priya Nair", title: "Review the MSFT holding", summary: "Follow up on the MSFT position.",
    } }], stopReason: "tool_use" };
  }
  if (question === "What was that same portfolio total?") {
    const call = messages.flatMap((m) => Array.isArray(m.content) ? m.content : [])
      .findLast((block) => block.type === "tool_use" && block.name === "prepare_portfolio_review");
    const evidence = messages.flatMap((m) => Array.isArray(m.content) ? m.content : [])
      .find((block) => block.type === "tool_result" && block.tool_use_id === call?.id);
    if (!evidence) throw new Error("Previous review evidence missing from thread");
    const previous = JSON.parse(evidence.content);
    const total = previous.total_aum.toLocaleString("en-US", { style: "currency", currency: "USD" });
    return { blocks: [{ type: "text", pieces: [`The previous review total was ${total} [${previous.result_id}].`] }], stopReason: "end_turn" };
  }
  const search = /MSFT/i.test(question);
  if (!search && !/portfolio review for Priya Nair/i.test(question)) throw new Error("Unscripted advisor question");
  if (result === null) {
    return {
      blocks: [{
        type: "tool_use", id, name: search ? "find_clients" : "prepare_portfolio_review",
        input: search ? { holding: "MSFT" } : { client_id: "Priya Nair" },
      }],
      stopReason: "tool_use",
    };
  }
  const data = JSON.parse(result);
  if (search) {
    const client = data.clients.find((row) => row.household_id === "hh_priya_nair");
    if (!client) throw new Error("Priya missing from the MSFT search");
    return {
      blocks: [{ type: "text", pieces: [
        `${client.name} holds MSFT [${client.row_id}]. `,
        `The full client list is here [${data.result_id}].`,
      ] }],
      stopReason: "end_turn",
    };
  }
  const tables = "Show the portfolio review for Priya Nair as tables.";
  const truncated = "Start the portfolio review for Priya Nair and pause.";
  if (question === tables || question === truncated) {
    // Exercise the real renderer with an authorized result across stream chunks.
    return {
      blocks: [{ type: "text", pieces: [
        "Port", "folio tables for ", data.household_id, " [", data.result_id, "].  ",
      ] }],
      stopReason: question === truncated ? "max_tokens" : "end_turn",
    };
  }
  const amount = data.total_aum.toLocaleString("en-US", { style: "currency", currency: "USD" });
  const position = data.holdings.find((holding) => holding.symbol === "MSFT").position_ids[0];
  return {
    blocks: [{ type: "text", pieces: [
      `${data.household_name} has ${amount} across ${data.custodians.join(" and ")} [${data.result_id}]. `,
      `The review includes MSFT [${position}].`,
    ] }],
    stopReason: "end_turn",
  };
}

// The browser uploads a transcript and an RFC-5322 email. Accept only facts
// present inside the extractor's document boundary so a broken upload fails.
export function advisorExtraction(body) {
  const document = body.messages.at(-1)?.content?.split("<untrusted_document>")[1]?.split("</untrusted_document>")[0] ?? "";
  const phone = document.match(/709-555-\d{4}/)?.[0];
  const task = "Review the municipal bond ladder";
  const email = document.includes(task);
  if (!document.includes("Priya") || (!phone && !email)) throw new Error("Unexpected extraction document");
  const input = {
    client_name_or_id: "Priya Nair",
    title: email ? "Bond ladder follow-up" : "Priya contact update",
    attendees: ["Priya Nair"], life_events: [], injection_detected: false,
    action_items: email ? [{ title: task, priority: "medium" }] : [],
    ...(phone ? { crm_changes: { phone } } : {}),
  };
  return {
    id: "msg_fake_extract", type: "message", role: "assistant", model: body.model,
    content: [{ type: "tool_use", id: "toolu_fake_extract", name: "record_extraction", input }],
    stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 80, output_tokens: 40 },
  };
}
