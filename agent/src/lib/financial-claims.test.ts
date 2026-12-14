import { describe, expect, it } from "vitest";
import { checkNumericGrounding, claimWarnings, extractEvidence, verifyFinancialClaims } from "./grounding.js";

function evidence(result: unknown) {
  return extractEvidence(JSON.stringify(result));
}

const review = {
  result_id: "computed_review_demo",
  household_name: "Rivera household",
  currency: "CAD",
  accounts: [
    { row_id: "acct_1", custodian: "North", market_value: 750, cash_balance: 80, ytd_return_pct: 10 },
    { row_id: "acct_2", custodian: "South", market_value: 250, cash_balance: 20, ytd_return_pct: -2 },
  ],
  allocation: {
    actual: { equity_value: 600, fixed_income_value: 200, cash_value: 200 },
    target: { equity_pct: 70, fixed_income_pct: 20, cash_pct: 10 },
  },
  holdings: [{ symbol: "ABC", market_value: 200, weight_pct: 20 }],
  cash_flows_12m: { contributions: 500, withdrawals: -100 },
};
const data = evidence(review);
const cite = " [computed_review_demo]";
const check = (text: string) => verifyFinancialClaims(text + cite, data)[0]!;

describe("deterministic financial claims", () => {
  it("ignores echoed inputs, raw envelopes, proposed edits and incomplete list sizes", () => {
    const partial = evidence({ result_id: "computed_partial", query: "$20", sql: "SELECT '$21'",
      raw_payload: { amount: 22 }, after: { amount: 23 }, input: { filter: "$24" },
      has_more: true, accounts: [{ account_id: "acct_a", market_value: 25 }] });
    for (const text of ["$20", "$21", "$22", "$23", "$24", "1 account"]) {
      expect(verifyFinancialClaims(text + " [computed_partial].", partial)[0]?.status)
        .toBe(text === "1 account" ? "insufficient_evidence" : "unsupported");
    }
    expect(verifyFinancialClaims("$25 [acct_a].", partial)[0]?.status).toBe("verified");
  });
  it("retains provenance and projects just the warnings for streaming", () => {
    const answer = "Total AUM: CAD 1,000 [computed_review_demo]. Loss: $45. Return: 7% [acct_1].";
    const claims = verifyFinancialClaims(answer, data);
    expect(claims).toMatchObject([
      { figure: "CAD 1,000", value: 1000, unit: "CAD", kind: "amount", status: "verified",
        sourceIds: ["computed_review_demo"], field: "total_aum", method: "sum" },
      { figure: "$45", value: -45, status: "insufficient_evidence", reason: "uncited", sourceIds: [] },
      { figure: "7%", kind: "percentage", status: "unsupported", citedIds: ["acct_1"] },
    ]);
    expect(claimWarnings(claims)).toEqual(checkNumericGrounding(answer, data));
    expect(claimWarnings(claims).map(w => w.reason)).toEqual(["uncited", "not_in_source"]);
  });

  it("keeps advisor input distinct from evidence for record claims", () => {
    const question = "Search my notes for any mention of a Halifax commercial property sale or $420,000 proceeds.";
    const answer = "No mention of a Halifax commercial property sale or $420,000 proceeds anywhere in your notes.";
    expect(verifyFinancialClaims(answer, new Map(), question)).toMatchObject([
      { status: "user_input", method: "user_input", sourceIds: [] },
    ]);
    expect(verifyFinancialClaims("The proceeds were $420k.", new Map(), question)[0]?.status).toBe("insufficient_evidence");
  });

  it("does not change currency, infer the dollar country, or swap money and percentages", () => {
    expect(check("CAD 750").status).toBe("verified");
    expect(check("$750 CAD").status).toBe("verified");
    expect(check("USD 750").status).toBe("unsupported");
    expect(check("750%").status).not.toBe("verified");
    expect(check("$7").status).not.toBe("verified");
    const unknown = evidence({ row_id: "acct_1", market_value: 750 });
    expect(verifyFinancialClaims("750 CAD [acct_1]", unknown)[0]).toMatchObject({
      status: "insufficient_evidence", reason: "unknown_currency",
    });
    const mixed = evidence({ result_id: "computed_fx", rows: [
      { amount: 25, currency: "CAD" }, { amount: 25, currency: "USD" },
    ] });
    expect(verifyFinancialClaims("$25 [computed_fx]", mixed)[0]).toMatchObject({
      status: "insufficient_evidence", reason: "ambiguous_currency",
    });
  });

  it("never mistakes an empty set of matching records for a zero financial figure", () => {
    const zero = evidence({ row_id: "acct_zero", amount: 0, ytd_return_pct: 0 });
    for (const figure of ["$0", "0%", "0 pp"]) {
      expect(verifyFinancialClaims(figure + " [acct_1]", data)[0]?.status).not.toBe("verified");
    }
    expect(verifyFinancialClaims("$0 and 0% [acct_zero]", zero).map(c => c.status)).toEqual(["verified", "verified"]);
  });

  it("keeps multiple adjacent citations local to their own clauses", () => {
    expect(checkNumericGrounding("$250 [acct_1] and $750 [acct_2].", data)).toMatchObject([
      { figure: "$250", citedIds: ["acct_1"] }, { figure: "$750", citedIds: ["acct_2"] },
    ]);
    expect(checkNumericGrounding("$750 [acct_1] and $250 [acct_2].", data)).toEqual([]);
  });

  it.each(["Withdrawals were $100", "Withdrawals: -$100", "Outflows of $100"])(
    "preserves negative direction in %s", text => {
      expect(check(text)).toMatchObject({ status: "verified", value: -100 });
    },
  );

  it("rejects the opposite sign and conflicting direction even when magnitudes match", () => {
    for (const text of ["Withdrawals: +$100", "Loss: $500", "Contributions: -$500", "Equity overweight by 10 pp", "Equity overweight by -10 pp"]) {
      expect(check(text).status).not.toBe("verified");
    }
    expect(verifyFinancialClaims("Return: +2% [acct_2]", data)[0]?.status).toBe("unsupported");
    expect(verifyFinancialClaims("Return: −2% [acct_2]", data)[0]?.status).toBe("verified");
  });

  it("separates allocation, target and drift and checks the direction of a gap", () => {
    expect(check("Actual equity is 60%")).toMatchObject({ status: "verified", method: "allocation" });
    expect(check("Equity target: 70%").status).toBe("verified");
    expect(check("Equity target: 60%").status).toBe("unsupported");
    for (const text of ["Equity: -10 pp", "Equity: -10 pts", "Equity is 10 percentage points below target"]) {
      expect(check(text)).toMatchObject({ kind: "percentage_point", value: -10, status: "verified", method: "difference" });
    }
    expect(check("Equity drift: -10%").status).not.toBe("verified");
    expect(check("Cash underweight by 10 pp").status).not.toBe("verified");
  });

  it("uses a named denominator instead of the stored share of total assets", () => {
    expect(check("ABC is 20% of the portfolio").status).toBe("verified");
    expect(check("ABC is 20% of the household's equity+fixed holdings").status).toBe("unsupported");
    expect(check("ABC is 25% of the household's equity+fixed holdings")).toMatchObject({
      status: "verified", method: "allocation",
    });
    expect(check("ABC is 25% of AUM").status).toBe("unsupported");
    expect(check("ABC is 20% of equity").status).toBe("insufficient_evidence");
  });

  it("recomputes totals and weighted returns even if stale copies equal an individual account", () => {
    const stale = evidence({ ...review, total_aum: 750, weighted_ytd_return_pct: 10 });
    const result = (text: string) => verifyFinancialClaims(text + cite, stale)[0]!;
    expect(result("Total AUM: $750").status).toBe("unsupported");
    expect(result("Weighted YTD return: 10%").status).toBe("unsupported");
    expect(result("Weighted YTD return: 7%")).toMatchObject({ status: "verified", method: "weighted_return" });
    expect(result("Total cash balance: $100")).toMatchObject({ status: "verified", method: "sum" });
    expect(result("Net flows: $400")).toMatchObject({ status: "verified", method: "sum" });
    expect(result("North total AUM: $750").status).toBe("verified");
    expect(result("South total AUM: $750").status).toBe("unsupported");
  });

  it.each([
    { accounts: [{ market_value: 0, ytd_return_pct: 7 }] },
    { accounts: [{ market_value: 500, ytd_return_pct: 7 }, { market_value: 500 }] },
    { accounts: [{ market_value: 500, ytd_return_pct: 7, currency: "CAD" }, { market_value: 500, ytd_return_pct: 7, currency: "USD" }] },
    { accounts: [review.accounts[0], review.accounts[0]] },
    { accounts: [review.accounts[0], { market_value: 250, ytd_return_pct: -2 }] },
    { accounts: [{ ...review.accounts[0], household_id: "hh_a" }, { ...review.accounts[1], household_id: "hh_b" }] },
    { accounts: [{ ...review.accounts[0], currency: "USD" }, { ...review.accounts[1], currency: "USD" }] },
    { accounts: [{ ...review.accounts[0], as_of_date: "2026-01-01" }, { ...review.accounts[1], as_of_date: "2026-02-01" }] },
    { accounts: review.accounts, truncated: true },
    { accounts: review.accounts, account_count: 3 },
  ])("does not infer a weighted return from incomplete or incompatible inputs %#", override => {
    const incomplete = evidence({ ...review, ...override, weighted_ytd_return_pct: 7 });
    expect(verifyFinancialClaims("Weighted YTD return: 7%" + cite, incomplete)[0]?.status).toBe("insufficient_evidence");
  });

  it("keeps each household and cited source separate even for a single grouped result", () => {
    const clients = evidence({ result_id: "computed_clients", clients: [
      { row_id: "hh_a", name: "Rivera", total_aum: 1250, account_count: 2 },
      { row_id: "hh_b", name: "Singh", total_aum: 350, account_count: 4 },
    ] });
    const result = (sentence: string) => verifyFinancialClaims(sentence, clients)[0]!;
    expect(result("Rivera has $350 [computed_clients]").status).toBe("unsupported");
    expect(result("Rivera has $350 [hh_b]").status).not.toBe("verified");
    expect(result("Singh has 2 accounts [computed_clients]").status).toBe("unsupported");
    expect(result("Singh has 4 accounts [computed_clients]").status).toBe("verified");
    expect(result("1 Rivera household [hh_b]").status).not.toBe("verified");
    expect(result("1 Rivera household [hh_a]").status).toBe("verified");
    expect(result("2 households [hh_a] [hh_b]")).toMatchObject({
      status: "verified", method: "count_rows", sourceIds: ["hh_a", "hh_b"],
    });
  });

  it("compares named periods only for the same household, metric and currency", () => {
    const monthly = (month: number, amount: number, household = "hh_a") => ({
      result_id: "computed_activity_" + month, household_id: household,
      period: { start: "2026-" + month + "-01", end: "2026-" + (month + 1) + "-01" },
      totals: { contributions: amount, withdrawals: -1000 },
    });
    const compare = (direction: string, household?: string) => verifyFinancialClaims(
      "November's net investment was $4,500 " + direction + " than October's [computed_activity_10][computed_activity_11].",
      evidence([monthly(10, 4000), monthly(11, 8500, household)]),
    )[0]!;
    expect(compare("higher")).toMatchObject({ status: "verified", method: "difference", sourceIds: ["computed_activity_11", "computed_activity_10"] });
    expect(compare("lower").status).toBe("unsupported");
    expect(compare("higher", "hh_b").status).toBe("insufficient_evidence");
  });

  it("checks table and list citations while retaining explicit row overrides", () => {
    const table = "| North | $750 |\n| South | $250 [acct_1] |";
    for (const answer of [
      "**Accounts**" + cite + "\n\n" + table,
      "The accounts are listed here" + cite + ":\n\n" + table,
      table + "\n\nAll figures per" + cite + ".",
    ]) {
      expect(checkNumericGrounding(answer, data)).toMatchObject([{ figure: "$250", citedIds: ["acct_1"] }]);
    }
  });
});
