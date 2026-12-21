import { expect,it } from "vitest";
import { renderReviewTables } from "./review-tables.js";
import { extractEvidence,verifyFinancialClaims } from "./grounding.js";

// Deliberate collisions across columns, plus a holding with a loss.
const common = {
  result_id:"computed_review_4d", household_id:"hh_private", total_aum:1000,
  accounts:[{account_id:"acct_test",market_value:1000}],
  allocation:{actual:{equity_pct:50,fixed_income_pct:30,cash_pct:20,equity_value:500,
    fixed_income_value:300,cash_value:200},target:{equity_pct:55,fixed_income_pct:35,cash_pct:10},
    drift_pct:{equity:-5,fixed_income:-5,cash:10}},
  holdings:[{symbol:"KLM",market_value:500,cost_basis:420,weight_pct:50,unrealized_gain:80},
    {symbol:"RSV",market_value:300,cost_basis:320,weight_pct:30,unrealized_gain:-20}]
};
it("renders every required review slot with the correct basis, signed gain and source",()=>{
  const {text,claims}=renderReviewTables(common,"hh_private");
  expect(claims).toHaveLength(18);
  expect(text).toContain("| equity | 50.00% ($500.00) | 55.00% | -5.00 pp | [computed_review_4d]");
  expect(text).toContain("RSV | $300.00 | 30.00% | -$20.00");
});
it.each([
  ["KLM","ZZY"],["$500.00","$300.00"],["-5.00 pp","-5.00%"],["55.00%","50.00%"],
  ["$80.00","$420.00"],["30.00%","35.00%"],["-$20.00","$20.00"],["[computed_review_4d]","[computed_review_other]"]
])("rejects changed evidence or metric %s to %s",(a,b)=>{
  const {text}=renderReviewTables(common,"hh_private");
  expect(text).toContain(a);
  const values=verifyFinancialClaims(text.replace(a,b),extractEvidence(JSON.stringify(common)));
  expect(values).toHaveLength(18);
  expect(values.some(v=>v.status!=="verified")).toBe(true);
});
it("rejects a partial, stale or inconsistent review",()=>{
  expect(()=>renderReviewTables(common,"hh_other")).toThrow();
  expect(()=>renderReviewTables({...common,total_aum:4400},"hh_private")).toThrow();
  expect(()=>renderReviewTables({...common,holdings:[]},"hh_private")).toThrow();
  const duplicate=[common.holdings[0],common.holdings[0]];
  expect(()=>renderReviewTables({...common,holdings:duplicate},"hh_private")).toThrow();
});
it("cannot borrow a neighboring asset amount or a gain for a position value",()=>{
  const ev=extractEvidence(JSON.stringify(common));
  for (const [col,label,bad,good] of [["Asset class","equity","$300","$500"],["Symbol","KLM","$80","$500"]]) {
    const header=col==="Symbol"?"Market Value":"Actual";
    const status=(v:string)=>verifyFinancialClaims("| "+col+" | "+header+" | Source |\n|---|---|---|\n| "+
      label+" | "+v+" | [computed_review_4d] |",ev)[0]!.status;
    expect(status(bad!)).not.toBe("verified");
    expect(status(good!)).toBe("verified");
  }
});

import { reviewFact,TurnReviewTables } from "./review-tables.js";
import { createResultId } from "./result-id.js";

it("separates cash allocation from summed account cash and rejects the old ambiguous field",()=>{
  const review={...common,accounts:[{...common.accounts[0],cash_balance:150}]};
  expect(reviewFact(review,"cash.value")).toBe("Portfolio cash is $200.00 [computed_review_4d].");
  expect(reviewFact(review,"cash.account_balance")).toBe("Total cash balance is $150.00 [computed_review_4d].");
  expect(()=>reviewFact(review,"cash.balance")).toThrow();
  expect(()=>reviewFact(common,"cash.account_balance")).toThrow();
  expect(reviewFact({...review,accounts:[{...common.accounts[0],cash_balance:-100}]},"cash.account_balance"))
    .toContain("-$100.00");
});
it("rejects duplicate symbols on a single fact and accepts unique ones",()=>{
  expect(reviewFact(common,"KLM.weight")).toContain("50.00% of total AUM");
  const duplicate={...common,holdings:[common.holdings[0],common.holdings[0]]};
  expect(()=>reviewFact(duplicate,"KLM.weight")).toThrow(/Duplicate/);
});
it("does not require targets or positions for an independent account cash fact",()=>{
  const review={...common,accounts:[{...common.accounts[0],cash_balance:0}],holdings:[],
    allocation:{...common.allocation,target:{cash_pct:null,equity_pct:null,fixed_income_pct:null},
    drift_pct:{cash:null,equity:null,fixed_income:null}}};
  expect(reviewFact(review,"cash.account_balance")).toContain("$0.00");
  expect(()=>reviewFact(review,"equity.drift")).toThrow();
});
it("rejects an authentic partial payload even with internally consistent totals",()=>{
  const {result_id,...payload}=common;
  for(const partial_result of [false,true]){
    const data={...payload,weight_basis:"total_aum",drift_unit:"percentage_points",partial_result};
    const id=createResultId("review",data);
    const state=new TurnReviewTables();
    state.observe("prepare_portfolio_review",JSON.stringify({result_id:id,...data}));
    const answer=state.expand("Portfolio tables for hh_private ["+id+"]");
    expect(answer).toContain(partial_result?"unavailable":"| KLM |");
  }
});

it("uses the sign of a negative cash allocation and each independent account balance",()=>{
  const data={...common,accounts:[{...common.accounts[0],cash_balance:-50}],
    allocation:{...common.allocation,
      actual:{equity_pct:80,fixed_income_pct:30,cash_pct:-10,equity_value:800,fixed_income_value:300,cash_value:-100},
      drift_pct:{equity:25,fixed_income:-5,cash:-20}}};
  expect(reviewFact(data,"cash.value")).toContain("Portfolio cash is -$100.00");
  expect(reviewFact(data,"cash.account_balance")).toContain("Total cash balance is -$50.00");
  data.allocation.actual.cash_value=-50;
  expect(()=>reviewFact(data,"cash.value")).toThrow();
});
