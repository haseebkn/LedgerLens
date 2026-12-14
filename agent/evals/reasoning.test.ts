import { expect, it } from "vitest";
import { reasoningFlags } from "./reasoning.js";

it("screens ungrounded interpretations separately from numerical judgments", () => {
  expect(reasoningFlags("Likely tuition pre-funding. A deliberate buffer. Exceeds a simple 12-month buffer. " +
    "No urgent rebalance trigger. Not found anywhere in your notes. RLS automatically scopes results. " +
    "Underweighted by roughly a third.")).toEqual([
    "search_scope","intent","cash_coverage","policy_threshold","access_scope","relative_gap"]);
  expect(reasoningFlags("No matches among the retrieved notes. Spending data is missing.")).toEqual([]);
});
it("checks dates only within the relevant section and includes the last day", () => {
  const prefix = "Next two weeks - 2026-12-18";
  expect(reasoningFlags(prefix+"\n\nLater - 2026-12-29","2026-12-04")).toEqual([]);
  for (const d of [21,25,28,29]) {
    expect(reasoningFlags(prefix+", 2026-12-"+d,"2026-12-04")).toEqual(["review_window"]);
  }
});
