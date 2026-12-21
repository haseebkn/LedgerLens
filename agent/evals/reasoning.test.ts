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

it("includes a Markdown list separated from its review heading", () => {
  expect(reasoningFlags("## Next two weeks\n\n- 2026-12-29","2026-12-04")).toEqual(["review_window"]);
});

it("checks numbered and written dates while leaving labelled history outside the window", () => {
  const start = "2026-12-04";
  const heading = "## Next two weeks\n\n1. Last review: 2026-10-01\n\n2. ";
  expect(reasoningFlags(heading + "Dec 18, 2026", start)).toEqual([]);
  expect(reasoningFlags(heading + "December 19, 2026", start)).toEqual(["review_window"]);
  expect(reasoningFlags("Next 2 weeks\n\n+ 2026-12-29", start)).toEqual(["review_window"]);
  expect(reasoningFlags("Next 2 weeks", "2026-02-30")).toEqual(["invalid_local_date"]);
});
