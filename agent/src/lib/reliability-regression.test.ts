import { describe, expect, it } from "vitest";
import { extractCitations, extractRowIdsFromToolResult, stripUnsupportedCitations } from "./citations.js";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";
import { collectThreadEvidence } from "./thread-evidence.js";

const portfolio = {
  result_id: "computed_r", accounts: [
    {row_id:"acct_1", market_value:750, ytd_return_pct:10},
    {row_id:"acct_2", market_value:250, ytd_return_pct:-2},
  ],
  allocation: { actual: {equity_value:600, fixed_income_value:200, cash_value:200}, target: {equity_pct:70} },
  holdings: [{symbol:"ABC", market_value:200, weight_pct:20}],
  cash_flows_12m: {contributions:500, withdrawals:-100},
};
const verify = (s: string, result: unknown = portfolio) =>
  verifyFinancialClaims(s + " [computed_r]", extractEvidence(JSON.stringify(result)));

describe("financial review regressions", () => {
  it.each([19, 26])("keeps a %i-transaction period total separate from the dividend count", n => {
    const result = { result_id: "computed_r", cash_flows_12m: {
      contributions: 500, withdrawals: -100, dividends: 1234.56, transaction_count: n,
    }};
    for (const line of [
      "Dividends: $1,234.56 (" + n + " transactions)",
      "There were " + n + " dividend transactions",
      "Dividends included " + n + " transactions",
    ]) {
      const claims = verify(line, result);
      expect(claims.find(c => c.kind === "count")).toMatchObject({
        status: "insufficient_evidence", reason: "missing_transaction_breakdown",
      });
      expect(claims.filter(c => c.kind === "amount").every(c => c.status === "verified")).toBe(true);
    }
    expect(verify("Dividends: $1,234.56 | Total transactions: " + n + " transactions", result)
      .map(c => c.status)).toEqual(["verified", "verified"]);
    expect(verify(n + " transactions across all types", result)[0]?.status).toBe("verified");
  });

  it("uses a dividend-specific count only for a dividend-specific claim", () => {
    const result = {result_id:"computed_r", cash_flows_12m:{transaction_count:12, dividend_transaction_count:3}};
    expect(verify("3 dividend transactions",result)[0]?.status).toBe("verified");
    expect(verify("3 transactions from dividends", {result_id:"computed_r",dividend_count:3})[0]?.status).toBe("verified");
    expect(verify("12 dividend transactions",result)[0]?.status).toBe("unsupported");
    expect(verify("3 transactions in total",result)[0]?.status).toBe("unsupported");
    expect(verify("Dividends: $100 (3 transactions across all types)",result)
      .find(c=>c.kind==="count")?.status).toBe("unsupported");
    expect(verify("Dividends: $100 (12 transactions across all types)",result)
      .find(c=>c.kind==="count")?.status).toBe("verified");
  });

  it.each(["Contributions were $200", "Equity is 70%", "ABC is 20% of invested assets",
    "Equity drift is -10%", "Dividends were $500", "ABC is 25% of total assets"])("rejects %s", s => {
    expect(verify(s)[0]!.status).not.toBe("verified");
  });
  it.each(["Contributions were $500", "Equity is 60%", "Equity target is 70%", "ABC is 25% of invested assets",
    "Equity drift is -10 points", "Equity drift is -1000 bps", "Contributions were 500"])("matches %s", s => {
    expect(verify(s)[0]?.status).toBe("verified");
  });
  it("binds allocation headers to their columns", () => {
    const table = "| Asset | Target | Actual |\n|---|---|---|\n| Equity | 70% | 70% |";
    expect(verify(table).map(c => c.status)).toEqual(["verified","unsupported"]);
  });
  it("follows explicit targets through a slash-separated list", () => {
    expect(verify("Target 70% equity / 30% fixed income", {result_id:"computed_r",target_equity_pct:70,target_fixed_income_pct:30})
      .map(c=>c.status)).toEqual(["verified","verified"]);
  });
  it("binds individual transaction amounts to their recorded type", () => {
    const row={result_id:"computed_r",amount:500,txn_type:"contribution"};
    expect(verify("Contributions were $500",row)[0]?.status).toBe("verified");
    expect(verify("Dividends were $500",row)[0]?.status).not.toBe("verified");
  });
  it("resolves plural names and refuses ambiguous surnames", () => {
    const first = {row_id:"hh_a",name:"Rivera",total_aum:1250};
    const second = {row_id:"hh_b",name:"Singh",total_aum:350};
    const clients = {result_id:"computed_r", clients:[first,second]};
    expect(verify("The Riveras have $350",clients)[0]!.status).not.toBe("verified");
    expect(verify("The Riveras’ AUM is $1,250",clients)[0]!.status).toBe("verified");
    second.name = "Rivera";
    expect(verify("Rivera has $350",clients)[0]!.status).not.toBe("verified");
  });
  it("checks activity windows and deduplicates re-read evidence", () => {
    const month = (m:number, contributions:number) => ({result_id:"computed_"+m, household_id:"hh_a",
      period:{start:"2026-"+m+"-01",end:"2026-"+(m+1)+"-01"}, totals:{contributions,withdrawals:-1000}});
    const json = JSON.stringify([month(10,4000),month(11,8500)]);
    const data = extractEvidence(json, extractEvidence(json));
    for (const date of ["November", "October 2025"]) {
      expect(verifyFinancialClaims(date+" contributions were $4,000 [computed_10]",data)[0]!.status).not.toBe("verified");
    }
    expect(verifyFinancialClaims("October 2026 contributions were $4,000 [computed_10]",data).map(c=>c.status)).toEqual(["verified"]);
    const comparison = "November's net investment was $4,500 higher than October's ($7,500 vs. $3,000) [computed_10, computed_11]";
    expect(verifyFinancialClaims(comparison,data).map(c=>c.status)).toEqual(["verified","verified","verified"]);
    expect(verifyFinancialClaims(comparison.replace("$7,500 vs. $3,000","$3,000 vs. $7,500"),data)
      .map(c=>c.status)).toEqual(["verified","unsupported","unsupported"]);
    expect(verifyFinancialClaims("November's net investment was $4,500 higher than October's [computed_10, computed_11]",data)[0]?.method).toBe("difference");
  });
  it("keeps derived facts valid after history projection", () => {
    const history = collectThreadEvidence();
    history.add({id:"u",name:"prepare_portfolio_review",input:{},content:JSON.stringify({
      ...portfolio,total_aum:750,weighted_ytd_return_pct:10,extra:[{data:"x".repeat(29000)}],
    })});
    const saved = JSON.parse(history.forAnswer(["computed_r"])[0]!.content);
    expect(verify("AUM is $750",saved)[0]?.status).not.toBe("verified");
    expect(verify("AUM is $1,000",saved)[0]?.status).toBe("verified");
    expect(verify("Weighted YTD return is 10%",saved)[0]?.status).not.toBe("verified");
  });
  it("restricts user attribution and direction to each occurrence", () => {
    expect(verifyFinancialClaims("You asked about $25,000 and Priya deposited $25,000 on May 3.",new Map(),"Where is $25,000?")
      .map(c=>c.status)).toEqual(["user_input","insufficient_evidence"]);
    expect(verify("Contributions of $500 exceeded withdrawals of $100").map(c=>c.status)).toEqual(["verified","verified"]);
    expect(verify("You bought coffee for $4.50",{result_id:"computed_r",text:"Coffee for $4.50"})[0]?.status).toBe("verified");
  });
  it("uses displayed precision for scaled amounts", () => {
    for (const [figure,total_aum] of [["$437k",437044.96],["$437 thousand",437044.96],["$1.2 million",1230000],["$2B",2000000000]]) {
      expect(verify("AUM is "+figure,{result_id:"computed_r",total_aum})[0]?.status).toBe("verified");
    }
    expect(verify("AUM is $437k",{result_id:"computed_r",total_aum:437600})[0]?.status).toBe("unsupported");
  });
  it("keeps ordinary brackets and links while checking grouped references", () => {
    const s = "[1] [x] [hh_a, note_fake] [hh_link](url)";
    expect(extractCitations(s)).toEqual(["hh_a","note_fake"]);
    expect(stripUnsupportedCitations(s,new Set(["hh_a"]))).toBe("[1] [x] [hh_a] [hh_link](url)");
    expect(extractRowIdsFromToolResult('{"filters":{"row_id":"hh_bad"},"rows":[{"row_id":"hh_a"}]}')).toEqual(["hh_a"]);
  });
});

it("does not promote partial pages to household totals", () => {
  const result = {result_id:"computed_r",client_count:2,clients:[{household_id:"hh_a"},{household_id:"hh_b"}]};
  expect(verify("2 households",result)[0]?.status).toBe("verified");
  expect(verify("2 households",{...result,truncated:true})[0]?.status).toBe("insufficient_evidence");
});
