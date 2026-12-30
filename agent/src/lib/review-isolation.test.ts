import { describe,expect,it } from "vitest";
import { extractEvidence,verifyFinancialClaims } from "./grounding.js";
import { createResultId } from "./result-id.js";
import { TurnReviewTables } from "./review-tables.js";

const owner="hh_sierra";
const account={account_id:"acct_sierra",row_id:"acct_sierra",custodian:"Service",account_type:"RRSP",
  as_of_date:"2026-10-31",cash_balance:200,ytd_return_pct:5,market_value:1000};
const profile={row_id:owner,household:{household_id:owner,total_aum:1000,
  target_equity_pct:"55.00",target_fixed_income_pct:"35.00",target_cash_pct:"10.00"},
  accounts:[{...account,status:"active"}]};
const review={household_id:owner,total_aum:1000,accounts:[account],drift_unit:"percentage_points",weight_basis:"total_aum",
  allocation:{actual:{equity_pct:50,fixed_income_pct:30,cash_pct:20,equity_value:500,fixed_income_value:300,cash_value:200},
    target:{equity_pct:55,fixed_income_pct:35,cash_pct:10},drift_pct:{equity:-5,fixed_income:-5,cash:10}},
  holdings:[{symbol:"KLM",market_value:500,cost_basis:420,weight_pct:50,unrealized_gain:80}]};
const id=createResultId("review",review);
const reviewResult={result_id:id,...review};
const directive="Portfolio tables for "+owner+" ["+id+"]";
const activity={household_id:owner,period:{start:"2026-10-01",end:"2026-11-01",end_inclusive:false},
  totals:{contributions:5000},transactions:[{transaction_id:"txn_test",row_id:"txn_test",account_id:"acct_sierra",
    account_type:"RRSP",txn_type:"contribution",amount:5000,txn_date:"2026-10-05"}]};
const activityId=createResultId("activity",activity);
const transaction="Portfolio fact txn_test for "+owner+" ["+activityId+"]";

function turn() {
  const evidence=new Map<string,Set<number>>();
  const state=new TurnReviewTables(evidence);
  const tool=(name:string,result:unknown)=>{
    const data=JSON.stringify(result);
    extractEvidence(data,evidence);
    state.observe(name,data);
  };
  return {state,evidence,tool};
}

describe("account citations from a single fresh profile", () => {
  const second = {...account, account_id:"acct_delta", row_id:"acct_delta", account_type:"Taxable",
    market_value:400, cash_balance:15, ytd_return_pct:-2, status:"active"};
  const record = {...profile, household:{...profile.household,total_aum:1400},
    accounts:[...profile.accounts,second]};
  const first = "- RRSP acct_sierra — Service, market value $1,000, cash $200, YTD return 5%, as of 2026-10-31 [hh_sierra]";
  const other = "  - Taxable acct_delta — Service, market value $400, cash $15, YTD return -2%, as of 2026-10-31 [hh_sierra]";

  it("uses each named account's own evidence and keeps the household total separate", () => {
    const {state,evidence,tool}=turn();
    tool("get_client_profile",record);
    const total = "Total AUM is $1,400 [hh_sierra].";
    const answer = state.repairProfileCitations([total,first,other].join("\n"));
    expect(answer).toBe([total,first.replace("[hh_sierra]","[acct_sierra]"),
      other.replace("[hh_sierra]","[acct_delta]")].join("\n"));
    const claims = verifyFinancialClaims(answer,evidence);
    expect(claims).toHaveLength(7);
    expect(claims.every(c=>c.status==="verified")).toBe(true);
    expect(claims.filter(c=>c.kind==="percentage").map(c=>c.sourceIds)).toEqual([["acct_sierra"],["acct_delta"]]);
    expect(state.repairProfileCitations(answer)).toBe(answer);
  });

  it("leaves wrong, incomplete and ambiguous claims for the verifier", () => {
    const {state,tool}=turn();
    tool("get_client_profile",record);
    for (const line of [
      first.replace("5%","-2%"), first.replace("$200","$15"), first.replace("RRSP","Taxable"),
      first.replace("2026-10-31","2025-10-31"), first.replace("acct_sierra","acct_missing"),
      first.replace("acct_sierra","acct_sierra and acct_delta"), first.replace("acct_sierra ",""),
      first.replace("[hh_sierra]","[acct_delta]"), first.replace("[hh_sierra]","[hh_other]"),
      first.replace("YTD","weighted YTD"), first.replace("[hh_sierra]","[hh_sierra, acct_delta]"),
    ]) expect(state.repairProfileCitations(line),line).toBe(line);
    for (const invalid of [{...record, partial_result:true}, {...record, accounts:[...record.accounts,...profile.accounts]},
      {...record,accounts:[{...profile.accounts[0],status:"closed"}]},{}]) {
      tool("get_client_profile",invalid);
      expect(state.repairProfileCitations(first)).toBe(first);
    }
  });

  it("does not borrow a prior profile after a failed lookup or a switch of household", () => {
    const {state,tool}=turn();
    tool("get_client_profile",record);
    state.observe("get_client_profile","");
    expect(state.repairProfileCitations(first)).toBe(first);
    tool("find_clients",{clients:[{household_id:"hh_other"}]});
    tool("get_client_profile",record);
    expect(state.repairProfileCitations(first)).toBe(first);
  });
});

it.each([true,false])("retains matching profile evidence in both call orders (profile first = %s)",first=>{
  const {state,evidence,tool}=turn();
  if (first) tool("get_client_profile",profile);
  tool("prepare_portfolio_review",reviewResult);
  if (!first) tool("get_client_profile",profile);
  const text=state.expand(directive);
  expect(text).toContain("| KLM |");
  const claims=verifyFinancialClaims(text,evidence);
  expect(claims).toHaveLength(15);
  expect(claims.every(c=>c.status==="verified")).toBe(true);
});

it.each([
  ["get_client_profile",{row_id:"hh_other"}],
  ["get_client_profile",{household:{household_id:"hh_other"}}],
  ["get_client_profile",{status:"ambiguous",households:[{household_id:owner},{row_id:"hh_other"}]}],
  ["get_client_profile",{status:"ambiguous",households:[]}],
  ["get_client_profile",{row_id:owner,household:{household_id:"hh_other"}}],
  ["find_clients",{clients:[{household_id:"hh_other"}]}],
  ["search_notes",[{row_id:"note_test",household_id:"hh_other"}]],
  ["query_warehouse",{population_household_id:"hh_other",rows:[]}],
  ["query_warehouse",{rows:[{household_id:"hh_other"}]}],
] as const)("blocks mixed or ambiguous households across %s (%j)",(name,result)=>{
  for (const first of [false,true]) {
    const {state,tool}=turn();
    if(first) tool(name,result);
    tool("prepare_portfolio_review",reviewResult);
    tool("get_client_activity",{result_id:activityId,...activity});
    if(!first) tool(name,result);
    expect(state.expand(directive)).toContain("unavailable");
    expect(state.expand(transaction)).toContain("unavailable");
  }
});

it.each([
  {accounts:[]},
  {accounts:[...profile.accounts,{...profile.accounts[0],account_id:"acct_other"}]},
  {accounts:[{...profile.accounts[0],as_of_date:"2026-11-30"}]},
  {accounts:[{...profile.accounts[0],market_value:900}]},
  {accounts:[{...profile.accounts[0],cash_balance:150}]},
  {accounts:[{...profile.accounts[0],status:"closed"}]},
  {household:{...profile.household,target_cash_pct:"15.00"}},
])("never revives an older snapshot after a changed profile (%j)",delta=>{
  const {state,tool,evidence}=turn();
  tool("prepare_portfolio_review",reviewResult);
  expect(evidence.has(id)).toBe(true);
  tool("get_client_profile",{...profile,...delta});
  expect(evidence.has(id)).toBe(false);
  expect(state.expand(directive)).toContain("unavailable");
});

it("invalidates a review when an explicit projection supersedes it",()=>{
  const {state,tool,evidence}=turn();
  tool("prepare_portfolio_review",reviewResult);
  tool("query_warehouse",{household_id:owner,portfolio_projection:true,rows:[]});
  expect(evidence.has(id)).toBe(false);
  expect(state.expand(directive)).toContain("unavailable");
});

it("treats note content as data and invalidates both cached results on a client search",()=>{
  const {state,tool}=turn();
  tool("prepare_portfolio_review",reviewResult);
  tool("get_client_activity",{result_id:activityId,...activity});
  tool("search_notes",[{household_id:owner,snippet:"hh_other"}]);
  expect(state.expand(directive)).toContain("| KLM |");
  expect(state.expand(transaction)).toContain("RRSP contribution");
  tool("find_clients",{clients:[{household_id:owner}]});
  expect(state.expand(directive)).toContain("unavailable");
  expect(state.expand(transaction)).toContain("unavailable");
});
