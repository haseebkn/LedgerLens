import type { Pool } from "pg";
import type { AdvisorSession } from "./tenant.js";
import { findClients, preparePortfolioReview } from "./queries.js";
import { renderReviewTables } from "../lib/review-tables.js";
import { emptyUsage } from "../lib/usage.js";
import type { AgentStreamEvent } from "../streaming-types.js";

export const portfolioQuestions = [
  "Which clients hold MSFT?",
  "Prepare a portfolio review for Priya Nair.",
] as const;

// Run the same tenant-scoped queries and source drawers as the advisor agent.
// There is no free-form input, saved conversation or provider fallback.
export async function* portfolioTurn(
  pool: Pool, session: AdvisorSession, question: string, traceId: string,
): AsyncGenerator<AgentStreamEvent> {
  if (!session.isSynthetic || !portfolioQuestions.some(q => q === question)) {
    throw new Error("Unsupported portfolio request");
  }
  const start = Date.now();
  const lookup = question === portfolioQuestions[0];
  const name = lookup ? "find_clients" : "prepare_portfolio_review";
  const input = lookup ? { holding: "MSFT" } : { client_id: "hh_priya_nair" };
  yield { type: "tool_call", traceId, toolCallId: traceId, name, input };
  let rowId: string;
  let answer: string;
  if (lookup) {
    const result = await findClients(pool, session, { holding: "MSFT", limit: 100 });
    rowId = result.result_id;
    const names = result.clients.map(client => client.name).join(", ");
    answer = names
      ? `The ${result.truncated ? "first " : ""}${result.client_count} matching households are ${names} [${rowId}].`
      : `No households in this book hold MSFT [${rowId}].`;
  } else {
    const review = await preparePortfolioReview(pool, session, "hh_priya_nair");
    if (!review) throw new Error("The synthetic household is missing");
    rowId = review.result_id;
    const assets = review.total_aum.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    answer = `**${review.household_name}** · Total assets of ${assets} across ${review.custodians.join(" and ")} [${rowId}].\n\n`
      + renderReviewTables(review, "hh_priya_nair").text;
  }
  yield { type: "tool_result", traceId, toolCallId: traceId, name, isError: false,
    summary: "Computed from synthetic advisor records", durationMs: Date.now() - start };
  yield { type: "text_delta", traceId, text: answer };
  yield { type: "citation", traceId, rowId, source: name };
  yield { type: "done", traceId, stopReason: "end_turn", iterations: 0, repaired: false,
    usage: emptyUsage(), totalDurationMs: Date.now() - start };
}
