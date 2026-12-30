import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";

function check(...records: unknown[]) {
  const evidence = new Map<string, Set<number>>();
  records.forEach(r => extractEvidence(JSON.stringify(r), evidence));
  return (sentence: string, count: number, ok = true) => {
    const claims = verifyFinancialClaims(sentence, evidence);
    expect(claims, sentence).toHaveLength(count);
    expect(claims.every(c => c.status === "verified"), JSON.stringify(claims)).toBe(ok);
  };
}

const mar = { result_id: "computed_activity_m", household_id: "hh_s", currency: "CAD",
  period: { start: "2026-03-01", end: "2026-04-01" }, totals: { contributions: 700, withdrawals: -150 } };
const apr = { ...mar, result_id: "computed_activity_a",
  period: { start: "2026-04-01", end: "2026-05-01" }, totals: { contributions: 900, withdrawals: -30 } };
const periods = " [computed_activity_m][computed_activity_a]";

const summary = { result_id: "computed_pgquery_pair", truncated: false, grouped_by: "custodian",
  account_scope: "active", contains_count: true, count_unit: "account", combined_aum: true,
  verified_columns: { total_aum: "assets", account_count: "n", custodian: "custodian" },
  rows: [{ custodian: "Pine Clearing", n: "8", assets: "1472.62" }, { custodian: "Fir Custody", n: "9", assets: "920.12" }] };
const query = " [computed_pgquery_pair]";

const review = { result_id: "computed_review_pair", household_name: "Drew Hill", household_id: "hh_d",
  currency: "CAD", total_aum: 2000,
  accounts: [
    { account_id: "acct_i", account_type: "RRSP", market_value: 1200, cash_balance: 160, as_of_date: "2026-10-31" },
    { account_id: "acct_t", account_type: "Taxable", market_value: 800, cash_balance: 90, as_of_date: "2026-10-31" },
  ],
  holdings: [
    { symbol: "AAA", market_value: 333.45 },
    { symbol: "BBB", market_value: 400 },
    { symbol: "CCC", market_value: 563.78 },
    { symbol: "DDD", market_value: 111.44 },
  ],
};
const ref = " [computed_review_pair]";

describe("ordered comparisons and combined weights", () => {
  it("binds net invested amounts in display order, independent of citation order", () => {
    const test = check(mar, apr);
    const phrase = "April net invested was $320 higher than March ($870 vs. $550)" + periods;
    test(phrase, 3);
    test("March net cash invested was $320 lower than April ($550 versus $870)" + periods, 3);
    test(phrase.replace("higher", "lower"), 3, false);
    test(phrase.replace("$870 vs. $550", "$550 vs. $870"), 3, false);
    test(phrase.replace("$870", "$900"), 3, false);
    test(phrase.replace("April", "May"), 3, false);
    test(phrase.replace("March", "March 2025"), 3, false);
    test(phrase.replace("invested", "invested returns"), 3, false);
    test(phrase.replace("$320", "USD $320"), 3, false);
    check(mar, { ...apr, household_id: "hh_z" })(phrase, 3, false);
    check(mar, { ...apr, truncated: true })(phrase, 3, false);
  });

  it("binds amount and count comparisons to the subjects of their own clauses", () => {
    const test = check(summary);
    const phrase = "Pine Clearing leads by roughly $553, despite having one fewer account than Fir Custody" + query;
    test(phrase, 2);
    test("Fir Custody trails Pine Clearing by $552.50, with one more account" + query, 2);
    test("The difference is $552.50 in Pine Clearing's favor, despite Fir having one more account" + query, 2);
    test(phrase.replace("fewer", "more"), 2, false);
    test(phrase.replace("one", "two"), 2, false);
    test(phrase.replace("leads", "trails"), 2, false);
    test(phrase.replace("Fir Custody", "Pine Clearing"), 2, false);
    test(phrase.replace("Fir Custody", "Elm Clearing"), 2, false);
    test(phrase.replace("$553", "$552"), 2, false);
    test("Fir Custody has one fewer account than Pine Clearing" + query, 1, false);
    test("Pine Clearing is ahead of Fir Custody by $552.50" + query, 1);
    test("Pine Custody leads by $552.50" + query, 1, false);
    test("Pine Clearing's RRSP AUM is ahead by $552.50" + query, 1, false);
    test("Pine Clearing has one fewer closed account than Fir Custody" + query, 1, false);
    test("Fir Custody has one more TFSA account than Pine Clearing" + query, 1, false);
    test("Pine Clearing and Fir Custody have one fewer account" + query, 1, false);
    check({ ...summary, truncated: true })(phrase, 2, false);
    check({ ...summary, rows: [...summary.rows, { custodian: "Third", n: "7", assets: "500" }] })(phrase, 2, false);
  });

  it("requires a specific ticker set and a total-portfolio denominator from one review", () => {
    const test = check(review);
    const phrase = "AAA and CCC together represent about 44.9% of the portfolio" + ref;
    test(phrase, 1);
    test("AAA + CCC account for 44.86% of total AUM" + ref, 1);
    test("- AAA and CCC constitute 44.86% of total AUM" + ref, 1);
    test("The combined weight of AAA and CCC is 44.86% of the portfolio" + ref, 1);
    test("AAA and CCC: a combined 44.86% of the portfolio" + ref, 1);
    test("AAA and CCC fees are 44.86% of the portfolio" + ref, 1, false);
    const separate = "- Holdings: AAA at 16.67% of total AUM" + ref + " and CCC at 28.19% of total AUM" + ref;
    test(separate, 2);
    test(separate.replace("28.19%", "44.86%"), 2, false);
    test(separate.replace("28.19%", "16.67%"), 2, false);
    test(phrase.replace("CCC", "BBB"), 1, false);
    test(phrase.replace("CCC", "XYZ"), 1, false);
    test(phrase.replace("CCC", "AAA"), 1, false);
    test(phrase.replace("portfolio", "book"), 1, false);
    test(phrase.replace("portfolio", "equity portfolio"), 1, false);
    test(phrase.replace("portfolio", "portfolio excluding cash"), 1, false);
    test(phrase.replace("44.9%", "44.9 points"), 1, false);
    test(phrase.replace("44.9%", "44.8%"), 1, false);
    test("Ari Willis's " + phrase, 1, false);
    check({ ...review, truncated: true })(phrase, 1, false);
    check({ ...review, holdings: [...review.holdings, review.holdings[0]] })(phrase, 1, false);
    check(review, { ...review, result_id: "computed_review_other", household_id: "hh_k", household_name: "Kay Young" })(
      phrase + "[computed_review_other]", 1, false);
  });

  it("uses both the balance and value of the named account for its cash percentage", () => {
    const test = check(review);
    const phrase = "The taxable account holds $90 in cash (11.25% of that account)" + ref;
    test(phrase, 2);
    test(phrase.replace("11.25%", "4.5%"), 2, false);
    test(phrase.replace("$90", "$160"), 2, false);
    test(phrase.replace("taxable", "RRSP"), 2, false);
    test(phrase.replace("cash", "dividends"), 2, false);
    test(phrase.replace("that account", "the portfolio"), 2, false);
  });
});
