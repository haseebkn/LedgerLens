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
  it.each(["Portfolio market value is $750", "Portfolio value is $750", "Portfolio return is 10%",
    "Annual tuition is $200", "Cash balance is $200"])("rejects mismatched evidence for %s", line => {
    const result = { ...portfolio, cash_flows_12m: { cash_inflow: 200 }, cash_value: 99 };
    expect(verify(line, result).map(c => c.status)).toEqual([expect.stringMatching(/^(unsupported|insufficient_evidence)$/)]);
  });

  it("distinguishes cash balances from flows and accepts recomputed portfolio totals", () => {
    const result = { ...portfolio, cash_balance: 99, cash_flows_12m: { cash_inflow: 200 } };
    for (const line of ["Cash balance is $99", "Inflows were $200", "Portfolio value is $1,000", "Portfolio return is 7%"]) {
      expect(verify(line, result)[0]?.status, line).toBe("verified");
    }
  });

  it.each(["Annual tuition is $200", "Tuition: $200", "Insurance is $200"])("rejects an unrelated flat cash field for %s", line => {
    expect(verify(line, { result_id: "computed_r", cash_value: 200 })[0]?.status).toBe("insufficient_evidence");
  });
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
    expect(verifyFinancialClaims("nov net flows were $4,500 higher than oct [computed_10, computed_11]",data)[0]?.method)
      .toBe("difference");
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

describe("independent financial review",()=>{
  it.each(["Monthly spending is $200","Rent is $200","Cost basis is $200","Portfolio cash is $200"])(
    "does not borrow unrelated amounts for %s",text=>{
      const result={result_id:"computed_r",accounts:[{account_id:"acct_1",cash_balance:200,market_value:300},{account_id:"acct_2",cash_balance:100,market_value:300}]};
      expect(verify(text,result)[0]?.status).not.toBe("verified");
    });
  it.each(["summary", "body_text", "description", "meeting_summary"])("does not use computed %s as structured evidence", field => {
    const claims = verify("The amount is $200", { result_id: "computed_r", [field]: "Client discussed $200" });
    expect(claims).toHaveLength(1);
    expect(claims[0]?.status).not.toBe("verified");
  });
  it("excludes generated proposal text",()=>{
    const facts=extractEvidence(JSON.stringify({proposal_id:"prop_1",summary:"Estimated $200"}));
    expect(verifyFinancialClaims("Estimated $200 [prop_1].",facts)[0]?.status).not.toBe("verified");
  });
  it("rejects a dividend amount borrowed from unrelated meeting prose",()=>{
    expect(verify("Dividends were $200",{result_id:"computed_r",recent_meetings:[
      {row_id:"note_a",excerpt:"Annual tuition was $200"}]})[0]?.status).not.toBe("verified");
  });
  it("invalidates weights and drifts when account dates disagree",()=>{
    const result={...portfolio,accounts:portfolio.accounts.map((a,i)=>({...a,as_of_date:"2026-01-0"+(i+1)})),
      allocation:{...portfolio.allocation,actual:{equity_value:600,equity_pct:60},drift_pct:{equity:-10}}};
    for(const s of ["Equity is 60%","ABC weight is 20%","Equity drift -10 pp"])
      expect(verify(s,result)[0]?.status,s).not.toBe("verified");
  });
  it("rejects stale net flows when withdrawal sign is invalid",()=>{
    expect(verify("Net flows were $400",{result_id:"computed_r",totals:{
      contributions:500,withdrawals:100,net_flows:400}})[0]?.status).not.toBe("verified");
  });
});

it("checks the metric, snapshot date and scope even for matching values", () => {
  expect(verify("ABC market value is $200")[0]?.status).toBe("verified");
  expect(verify("Monthly childcare is $200")[0]?.status).not.toBe("verified");
  expect(verify("Attrition is 7%")[0]?.status).not.toBe("verified");
  expect(verify("AUM increased 7%")[0]?.status).not.toBe("verified");
  expect(verify("Weighted YTD return is 7%")[0]?.status).toBe("verified");
  const profile = {...portfolio, household:{total_aum:900}, as_of_date:"2026-12-04"};
  expect(verify("AUM was $900",profile)[0]?.status).not.toBe("verified");
  expect(verify("AUM as of 2026-12-04 was $1,000",profile)[0]?.status).toBe("verified");
  expect(verify("AUM as of 2026-11-04 was $1,000",profile)[0]?.status).not.toBe("verified");
  const flows = {result_id:"computed_r",cash_flows_12m:{period_end:"2026-12-04",contributions:500}};
  expect(verify("Contributions through 2026-12-04 were $500",flows)[0]?.status).toBe("verified");
  expect(verify("Contributions through 2026-12-05 were $500",flows)[0]?.status).not.toBe("verified");
});

it("keeps activity subtypes and computed citations separate", () => {
  const activity = {result_id:"computed_r",household_id:"hh_1",
    totals:{contribution_count:2,withdrawal_count:1,transaction_count:10,contributions:500}};
  expect(verify("2 contribution transactions",activity)[0]?.status).toBe("verified");
  expect(verify("10 contribution transactions",activity)[0]?.status).not.toBe("verified");
  expect(verify("Contributions: $500 (10 transactions)",activity)[1]?.status).not.toBe("verified");
  expect(verify("Contributions: $500",activity)[0]?.status).toBe("verified");
  expect(verifyFinancialClaims("Contributions: $500 [hh_1]",extractEvidence(JSON.stringify(activity)))[0]?.status)
    .not.toBe("verified");
});
