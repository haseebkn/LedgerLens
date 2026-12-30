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

it("renders a signed historical change from two complete, same-symbol snapshots",()=>{
  const record = {
    result_id:"computed_pgquery_test", population_household_id:"hh_private", household_name:"Alex Shaw",
    symbol:"XYZ", account_scope:"historical", truncated:false,
    verified_columns:{as_of_date:"as_of_date", account_id:"account_id", market_value:"market_value"},
    rows:[
      {as_of_date:"2026-10-31", account_id:"acct_1", market_value:"17.00"},
      {as_of_date:"2026-10-31", account_id:"acct_2", market_value:"13.00"},
      {as_of_date:"2026-09-30", account_id:"acct_1", market_value:"12.00"},
      {as_of_date:"2026-09-30", account_id:"acct_2", market_value:"25.25"},
    ],
  };
  const command = "Portfolio fact market_value_change for hh_private [computed_pgquery_test]";
  function check(input: object) {
    const turn = new TurnReviewTables();
    turn.observe("query_warehouse", JSON.stringify(input));
    return turn;
  }
  const turn = check(record);
  expect(turn.expand(command)).toContain("Market value change: -$7.25 from 2026-09-30 to 2026-10-31");
  for (const change of [{truncated:true}, {partial_result:true}, {account_id:"acct_1"},
    {rows:[...record.rows,record.rows[0]]}])
    expect(check({...record,...change}).expand(command)).not.toContain("$");
  expect(turn.expand(command.replace("hh_private","hh_other"))).not.toContain("$");
  turn.observe("query_warehouse", "");
  expect(turn.expand(command)).not.toContain("$");
});

it("uses the signed withdrawals for gross and net calendar-month facts",()=>{
  const data = {household_id:"hh_private",period:{start:"2026-10-01",end:"2026-11-01",end_inclusive:false},
    totals:{contributions:250,withdrawals:-600,net_flows:-350}};
  function render(field:string, record=data) {
    const id = createResultId("activity",record);
    const turn = new TurnReviewTables();
    turn.observe("get_client_activity",JSON.stringify({...record,result_id:id}));
    return turn.expand("Portfolio fact "+field+" for hh_private ["+id+"]");
  }
  expect(render("gross_movement")).toContain("$850.00");
  expect(render("net_flows")).toContain("-$350.00");
  expect(render("net_flows",{...data,totals:{...data.totals,net_flows:350}})).not.toContain("$");
  expect(render("gross_movement",{...data,period:{...data.period,start:"2026-10-02"}})).not.toContain("$");
});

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

const funding = {
  ...common, weight_basis:"total_aum", drift_unit:"percentage_points",
  accounts:[
    {account_id:"acct_alpha",account_type:"RRSP",as_of_date:"2026-08-17",market_value:750.25,cash_balance:125},
    {account_id:"acct_beta",account_type:"Taxable",as_of_date:"2026-08-17",market_value:249.75,cash_balance:25},
  ],
};

it("uses active market values for AUM and only account balances for cash",()=>{
  const cash = reviewFact(funding,"cash.breakdown");
  expect(cash).toContain("RRSP account cash balance as of 2026-08-17 is $125.00 [acct_alpha].");
  expect(cash).toContain("Taxable account cash balance as of 2026-08-17 is $25.00 [acct_beta].");
  expect(cash).toContain("Total cash balance is $150.00 [computed_review_4d].");
  expect(cash).not.toContain("$200.00");
  const aum = reviewFact(funding,"aum.breakdown");
  expect(aum).toContain("Total active AUM is $1000.00 [computed_review_4d].");
  expect(aum).not.toContain("$1150.00");
  const single = {...funding,accounts:[{...funding.accounts[0],market_value:1000,cash_balance:-10}]};
  expect(reviewFact(single,"cash.breakdown")).toContain("Total cash balance is -$10.00");
});

it("uses the full AUM denominator for account cash and for one-row policy comparisons",()=>{
  const cash = reviewFact(funding,"cash.account_share");
  expect(cash).toContain("Total active AUM is $1000.00");
  expect(cash).toContain("Account cash balances are 15.00% of total active AUM");
  const claims=(line:string)=>verifyFinancialClaims(line,extractEvidence(JSON.stringify(funding)));
  expect(claims(cash).at(-1)).toMatchObject({status:"verified",method:"allocation"});
  expect(claims(cash.replace("15.00%","20.00%")).at(-1)?.status).not.toBe("verified");
  const table = reviewFact(funding,"equity.comparison");
  expect(reviewFact(funding,"cash.comparison")).toContain("| $1000.00 | 20.00% | 10.00% | 10.00 pp |");
  expect(reviewFact(funding,"fixed_income.comparison")).toContain("| $1000.00 | 30.00% | 35.00% | -5.00 pp |");
  expect(table).toContain("| $1000.00 | 50.00% | 55.00% | -5.00 pp | [computed_review_4d] |");
  expect(claims(table.replace("$1000.00","$500.00"))[0]?.status).not.toBe("verified");
  expect(()=>reviewFact({...funding,accounts_truncated:true},"cash.account_share")).toThrow();
  expect(()=>reviewFact({...funding,accounts_truncated:true},"cash.comparison")).toThrow();
});

function observedReview(accounts = funding.accounts) {
  const {result_id: ignored,...payload} = funding;
  const data = {...payload,accounts,partial_result:false};
  const id = createResultId("review",data);
  const content = JSON.stringify({result_id:id,...data});
  const evidence = extractEvidence(content);
  const turn = new TurnReviewTables(evidence);
  turn.observe("prepare_portfolio_review",content);
  return {id,turn,evidence};
}

it("uses account balances for explicit cash share requests only",()=>{
  const {id,turn}=observedReview();
  const command="Portfolio fact cash.value for hh_private ["+id+"]";
  const ask="What percentage of AUM is in account cash, excluding securities?";
  expect(turn.expand(command,true,ask)).toContain("Account cash balances are 15.00%");
  expect(turn.expand(command,true,"What is the cash allocation?")).toContain("Portfolio cash is $200.00");
  expect(turn.expand(command,true,ask+" Show each account.")).not.toContain("15.00%");
  expect(turn.expand(command.replace(id,"computed_review_other"),true,ask)).toContain("unavailable");
  const request="Give market value, equity weight, policy weight and gap in a one-row table.";
  const equity=command.replace("cash.value","equity.actual");
  expect(turn.expand(equity,true,request)).toContain("| $1000.00 | 50.00% | 55.00% | -5.00 pp |");
  expect(turn.expand(equity,true,request.replace("equity","fixed income"))).not.toContain("|");
  expect(turn.expand(command+"\n"+equity,true,ask)).not.toContain("15.00%");
  const tie = {...funding, accounts:[{...funding.accounts[0],market_value:1000,cash_balance:10.05}]};
  expect(reviewFact(tie,"cash.account_share")).toContain("1.01%");
});

it("adds both account citations only for the dated YTD gap in the stated direction",()=>{
  const accounts=funding.accounts.map((a,i)=>({...a,row_id:a.account_id,ytd_return_pct:i?12:5,
    custodian:i?"Bay Clearing":"Lake Trust"}));
  const {turn,evidence}=observedReview(accounts);
  const question="Which account has the higher YTD return, and by how much?";
  const text="The Bay Clearing Taxable account has the higher YTD return at 12% [acct_beta], compared to 5% for the Lake Trust RRSP account [acct_alpha]. That's a difference of 7 percentage points in favor of the Taxable account.";
  const fixed=turn.repairMissingCitations(text,question);
  expect(fixed).toBe(text.slice(0,-1)+" [acct_beta] [acct_alpha].");
  expect(verifyFinancialClaims(fixed,evidence,question).at(-1)).toMatchObject({status:"verified",method:"difference"});
  for (const bad of [text.replace("of 7","of 8"),text.replace("favor of the Taxable","favor of the RRSP"),
    text.replace("[acct_beta]","[acct_alpha]"),text.replace("12%","9%")])
    expect(turn.repairMissingCitations(bad,question)).toBe(bad);
  const stale=observedReview([{...accounts[0]!,as_of_date:"2026-08-16"},accounts[1]!]);
  expect(stale.turn.repairMissingCitations(text,question)).toBe(text);
});

it("keeps the subtraction order and separately cites both dated accounts",()=>{
  for (const [a,b,amount] of [["alpha","beta","$500.50"],["beta","alpha","-$500.50"]]) {
    const text = reviewFact(funding,"market_difference.acct_"+a+".acct_"+b);
    expect(text).toContain("RRSP account market value as of 2026-08-17 is $750.25 [acct_alpha].");
    expect(text).toContain("Taxable account market value as of 2026-08-17 is $249.75 [acct_beta].");
    expect(text).toContain("Market value difference (acct_"+a+" minus acct_"+b+") is "+amount+" [computed_review_4d].");
    const claims = verifyFinancialClaims(text, extractEvidence(JSON.stringify(funding)));
    expect(claims.map(c=>c.sourceIds[0])).toEqual(["acct_"+a,"acct_"+b,"computed_review_4d"]);
    expect(claims[2]).toMatchObject({status:"verified", method:"difference"});
  }
  for (const suffix of ["acct_alpha.acct_alpha","acct_alpha.acct_unknown","acct_alpha.acct_beta.1"])
    expect(()=>reviewFact(funding,"market_difference."+suffix)).toThrow();
});

it("withholds the whole breakdown for inconsistent inputs and rejects missing cash independently",()=>{
  const changed = (patch: Record<string,unknown>) => ({
    ...funding, accounts:[funding.accounts[0],{...funding.accounts[1],...patch}],
  });
  for (const record of [
    {...funding,partial_result:true}, {...funding,total_aum:1150}, changed({status:"closed"}),
    changed({account_id:"acct_alpha"}), changed({household_id:"hh_someone_else"}), changed({currency:"CAD"}),
    changed({as_of_date:"2026-08-16"}), changed({row_id:"acct_wrong"}),
  ]) {
    for (const field of ["market_difference.acct_alpha.acct_beta","cash.breakdown","cash.account_share","aum.breakdown","equity.comparison"])
      expect(()=>reviewFact(record,field)).toThrow();
  }
  for (const cash_balance of [null,undefined,0.005]) {
    const record = changed({cash_balance});
    expect(()=>reviewFact(record,"cash.breakdown")).toThrow();
    expect(reviewFact(record,"aum.breakdown")).toContain("Total active AUM is $1000.00");
  }
});
