import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims, type Evidence } from "./grounding.js";
import { TurnReviewTables } from "./review-tables.js";
import { createResultId } from "./result-id.js";

const question = "Review the Park household's current allocation.";
const review = {
  household_id: "hh_park", household_name: "Park", risk_profile: "balanced",
  total_aum: 10000, weight_basis: "total_aum", drift_unit: "percentage_points",
  accounts: [{ account_id: "acct_park", market_value: 10000, as_of_date: "2026-10-31" }],
  allocation: {
    actual: { equity_value: 4925, fixed_income_value: 3575, cash_value: 1500,
      equity_pct: 49.25, fixed_income_pct: 35.75, cash_pct: 15 },
    target: { equity_pct: 50, fixed_income_pct: 40, cash_pct: 10 },
    drift_pct: { equity: -0.75, fixed_income: -4.25, cash: 5 },
  },
};
const id = createResultId("review", review);
const table = [
  "| Asset class | Actual | Target | Drift |",
  "|---|---|---|---|",
  "| Equity | 49.25% | 50% | -0.75 pp |",
  "| Fixed Income | 35.75% | 40% | -4.25 pp |",
  "| Cash | 15% | 10% | +5 pp |",
].join("\n");

function observe(name: string, result: unknown, input?: unknown) {
  const evidence: Evidence = new Map();
  const state = new TurnReviewTables(evidence);
  const content = JSON.stringify(result);
  extractEvidence(content, evidence, { name, input });
  state.observe(name, content, input);
  return { state, evidence, repair: (text: string, request = question) => state.repairMissingCitations(text, request) };
}

function portfolio(delta = {}) {
  const data = { ...review, ...delta };
  return observe("prepare_portfolio_review", { result_id: createResultId("review", data), ...data });
}

describe("missing advisor allocation sources", () => {
  it.each(["\n", "\r\n"])("verifies all nine cells, preserves prose and is idempotent (%j)", eol => {
    const { repair, evidence } = portfolio();
    const draft = [
      "## Park — Portfolio Review", "", "Active AUM is $10,000 [" + id + "].", "Portfolio tables for hh_park [" + id + "]", "",
      "**Allocation vs. Balanced Target (% of total AUM):**", "", table, "", "Cash is 15% of AUM.",
    ].join("\n").replaceAll("\n", eol);
    const fixed = repair(draft);
    expect(fixed).toContain("| Drift | Source |" + eol + "|---|---|---|---|---|");
    expect(fixed).toContain("| Cash | 15% | 10% | +5 pp | [" + id + "] |");
    expect(repair(fixed)).toBe(fixed);
    const before = verifyFinancialClaims(draft, evidence, question);
    const after = verifyFinancialClaims(fixed, evidence, question);
    expect(after.map(c => c.figure)).toEqual(before.map(c => c.figure));
    expect(before.slice(1, 10).every(c => c.reason === "uncited")).toBe(true);
    expect(after.slice(1, 10).every(c => c.status === "verified" && c.sourceIds[0] === id)).toBe(true);
    expect(after.at(-1)).toEqual(before.at(-1));
    expect(after.at(-1)?.reason).toBe("uncited");
  });

  it("matches by asset, not row order, and accepts the household ID in the question", () => {
    const lines = table.split("\n");
    const draft = [...lines.slice(0, 2), ...lines.slice(2).reverse()].join("\n");
    expect(portfolio().repair(draft, "Allocation for hh_park?")).toContain("| +5 pp | [" + id + "] |");
  });

  it("cites a complete target split only when its heading cannot lend a source to another figure", () => {
    const { repair, evidence } = portfolio();
    const title = "## Park — Portfolio Review vs. Balanced Target\n\nPortfolio tables for hh_park [" + id + "]\n\n";
    const heading = "**Drift summary** (vs. balanced target of 10% cash / 40% fixed income / 50% equity):";
    const fixed = repair(title + heading);
    expect(fixed).toBe(title + heading.slice(0, -1) + " [" + id + "]:");
    expect(verifyFinancialClaims(fixed, evidence).map(claim => claim.field)).toEqual([
      "allocation.target.cash_pct", "allocation.target.fixed_income_pct", "allocation.target.equity_pct",
    ]);
    const other = "\n- Equity actual allocation is 49.25%.";
    expect(repair(heading + other)).toBe(heading + other);
    const cited = "\n- Equity actual allocation is 49.25% [" + id + "].";
    expect(repair(title + heading + cited)).toBe(fixed + cited);
    for (const bad of [
      heading.replace("balanced", "growth"), title.replace("Balanced", "Growth") + heading,
      heading.replace("10%", "40%").replace("40% fixed", "10% fixed"),
      heading.replace("10% cash / ", ""), heading.replace("cash", "equity"),
      heading.replace("target", "actual"), heading.replace("target", "last year's target"),
      heading.replace("50%", "50 pp"), heading + "\n" + heading,
    ]) expect(repair(bad), bad).toBe(bad);
  });

  it("leaves every row untouched on any error, ambiguity or existing attribution", () => {
    const { repair } = portfolio();
    for (const bad of [
      table.replace("49.25%", "49%"), table.replace("-0.75", "+0.75"), table.replace("+5 pp", "5%"),
      table.replace("40%", "10%"), table.replace("Equity", "Cash"), table.replace("Fixed Income", "Bonds"),
      table.replace("Actual | Target", "Target | Actual"), table.replace("15%", "15% [" + id + "]"),
      table.split("\n").slice(0, -1).join("\n"), table + "\n| Total | 100% | 100% | 0 pp |",
      table + "\n\n" + table, table + "\n\n[" + id + "]", "## Prior year\n" + table,
      "Allocation vs. Growth Target:\n" + table, "## Young — Portfolio Review\n[" + id + "]\nAllocation:\n" + table,
      "## Park — Portfolio Review\nPortfolio tables for hh_park [" + id + "]\nPrior year:\nAllocation:\n" + table,
      "## Park — Portfolio Review\nPortfolio tables for hh_park [" + id + "]\n**Young**\nAllocation:\n" + table,
      "~~~\nAllocation:\n" + table + "\n~~~", "Cash allocation is 15%.",
    ]) expect(repair(bad), bad).toBe(bad);
    for (const request of ["Review Parks.", "Review hh_park_other.", "Review Young.", "Park's allocation last year?",
      "Park compared to Young", "Review Park and hh_young", "Park without cash", "Park if I sold my holdings"]) {
      expect(repair(table, request)).toBe(table);
    }
  });

  it("requires a fresh, complete review and independently recomputed allocations", () => {
    const inconsistent = { ...review.allocation.actual, equity_value: 4930, fixed_income_value: 3570 };
    for (const delta of [
      { truncated: true }, { accounts_truncated: true }, { partial_result: true }, { allocation_truncated: true },
      { total_aum: 20000 }, { accounts: [...review.accounts, ...review.accounts] },
      { allocation: { ...review.allocation, actual: inconsistent } },
    ]) expect(portfolio(delta).repair(table)).toBe(table);
    expect(observe("query_warehouse", { ...review, result_id: id }).repair(table)).toBe(table);
    expect(observe("prepare_portfolio_review", { ...review, result_id: "computed_review_fake" }).repair(table)).toBe(table);
    const missing = portfolio();
    missing.evidence.delete(id);
    expect(missing.repair(table)).toBe(table);
    for (const next of ["", '{"row_id":"hh_other"}']) {
      const { state, repair } = portfolio();
      state.observe("get_client_profile", next);
      expect(repair(table)).toBe(table);
    }
  });
});

const query = "Mira Ross";
const request = "Pull up Mira Ross's profile.";
const opening = 'I found two households matching "Mira Ross"';
const reply = opening + " — which one would you like?";
const rows = [
  { household_id: "hh_east", row_id: "hh_east", name: "Mira Ross and family" },
  { household_id: "hh_west", row_id: "hh_west", name: "Mira Ross Trust" },
];
const ambiguous = { status: "ambiguous", household_count: 2, households: rows };
const lookup = (delta = {}) => observe("get_client_profile", { ...ambiguous, ...delta }, { client_id: query });

describe("missing household match sources", () => {
  it("checks tentative matches against the exact complete lookup",()=>{
    const {repair,evidence}=lookup();
    const line=reply.replace("matching","that could match");
    const fixed=line.replace('" —','" [hh_east] [hh_west] —');
    expect(repair(line,request)).toBe(fixed);
    expect(lookup({has_more:true}).repair(line,request)).toBe(line);
    expect(verifyFinancialClaims(fixed.replace(query,"Mira Lee"),evidence,request)[0]?.status).not.toBe("verified");
  });

  it("cites all distinct returned rows for the exact lookup and keeps the ambiguity unresolved", () => {
    const { repair, evidence, state } = lookup();
    const fixed = repair(reply, request);
    expect(fixed).toBe(reply.replace(opening, opening + " [hh_east] [hh_west]"));
    expect(verifyFinancialClaims(fixed, evidence, request)).toMatchObject([
      { status: "verified", method: "count_rows", sourceIds: ["hh_east", "hh_west"] },
    ]);
    expect(repair(fixed, request)).toBe(fixed);
    const sameLine = opening + ". Which one should I open?";
    expect(repair(sameLine, request)).toBe(opening + " [hh_east] [hh_west]. Which one should I open?");
    for (const bad of [fixed.replace(query,"Wrong"), fixed.replace("two","one").replace(" [hh_east]","")]) {
      expect(verifyFinancialClaims(bad, evidence, request)[0]?.status).not.toBe("verified");
    }
    expect(state.expand("Portfolio tables for hh_east [" + id + "]")).toContain("unavailable");
  });

  it("refuses a partial, repeated, stale, mismatched or capped set of candidates", () => {
    const capped = Array.from({ length: 10 }, (_, i) => ({ ...rows[0], row_id: "hh_" + i, household_id: "hh_" + i }));
    for (const delta of [
      { truncated: true }, { partial_result: true }, { has_more: true }, { household_count: 3 },
      { households: [rows[0], rows[0]] }, { households: [rows[0], { ...rows[1], row_id: "hh_wrong" }] },
    ]) expect(lookup(delta).repair(reply, request)).toBe(reply);
    const ten = reply.replace("two", "10");
    expect(lookup({ household_count: 10, households: capped }).repair(ten, request)).toBe(ten);
    const { state, repair } = lookup();
    state.observe("get_client_profile", "");
    expect(repair(reply, request)).toBe(reply);
    expect(observe("get_client_profile", ambiguous).repair(reply, request)).toBe(reply);
  });

  it("does not infer citations from nearby names, a wrong count, a narrower filter or a different query", () => {
    const { repair } = lookup();
    for (const bad of [
      reply.replace("two", "three"), reply.replace(query, "Mira"), reply.replace("two", "two active"),
      opening + " with open tasks.", opening + " [hh_west].", "There are two households.",
      opening + " — could you confirm the $50 payment?",
    ]) expect(repair(bad, request)).toBe(bad);
    expect(repair(reply, "Mira Rossi's profile?")).toBe(reply);
  });
});
