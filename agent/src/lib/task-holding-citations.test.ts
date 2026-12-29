import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims, type Evidence } from "./grounding.js";
import { TurnReviewTables } from "./review-tables.js";
import { createResultId } from "./result-id.js";

const owner="Ari Park", client="hh_park", proposalId="prop_pending_01";
const request="Review Ari Park's portfolio and propose a task for the next meeting.";
const title="Discuss CPX concentration (24.5% of total AUM, $2,450 market value) with Ari Park at next review meeting";
const holding={symbol:"CPX",market_value:2450,cost_basis:2300,weight_pct:24.5,unrealized_gain:150};

function setup(opts:{
  review?:boolean; duplicate?:boolean; other?:boolean; extra?:boolean; draft?:string;
  id?:string; question?:string; pending?:boolean; retries?:boolean; inputTitle?:string;
  partial?:boolean; inconsistent?:boolean;
}={}) {
  const evidence:Evidence=new Map(), turn=new TurnReviewTables(evidence);
  function observe(name:string,record:unknown,input:Record<string,unknown>) {
    const content=JSON.stringify(record);
    extractEvidence(content,evidence,{name,input});
    turn.observe(name,content,input);
  }
  const portfolio={
    household_id:client, household_name:owner, total_aum:opts.inconsistent?5000:10000, holdings_truncated:!!opts.partial,
    weight_basis:"total_aum", drift_unit:"percentage_points",
    accounts:[{account_id:"acct_park",row_id:"acct_park",account_type:"RRSP",
      custodian:"West",as_of_date:"2026-10-01",market_value:10000,cash_balance:0}],
    holdings:opts.duplicate?[holding,holding]:[holding],
    allocation:{actual:{equity_pct:100,equity_value:10000,cash_pct:0,cash_value:0,fixed_income_pct:0,fixed_income_value:0}},
  };
  const reviewId=createResultId("review",portfolio);
  if (opts.review!==false) observe("prepare_portfolio_review",{result_id:reviewId,...portfolio},{client_id:owner});
  if (opts.retries) turn.observe("create_task","");
  if (opts.extra) observe("prepare_portfolio_review",{result_id:reviewId,...portfolio},{client_id:owner});
  const task=opts.draft??title, status=opts.pending===false?"approved":"pending";
  observe("create_task",{
    proposal_id:proposalId,status,
    proposal:{kind:"create_task",proposalId,status,householdId:opts.other?"hh_unrelated":client,
      householdName:owner,after:{title:task}},
  },{title:opts.inputTitle??task,client_id:owner});
  const answer='A pending task proposal has been created ['+(opts.id??proposalId)+']: "'+task+'," due tomorrow.';
  const question=opts.question??request;
  return {
    answer,reviewId,
    repair:(s=answer)=>turn.repairMissingCitations(s,question),
    claims:(s=answer)=>verifyFinancialClaims(s,evidence,question),
  };
}

describe("independent review evidence for a proposed task",()=>{
  it.each([false,true])("preserves the proposal citation and corroborates both figures (retry %s)",retries=>{
    const {answer,repair,reviewId,claims}=setup({retries});
    expect(claims().every(c=>c.status!=="verified")).toBe(true);
    const fixed=repair();
    expect(fixed).toBe(answer.replace(',"','," ['+reviewId+']'));
    expect(repair(fixed)).toBe(fixed);
    expect(claims(fixed).map(c=>[c.status,c.field,c.sourceIds])).toEqual([
      ["verified","holdings.0.weight_pct",[reviewId]],["verified","holdings.0.market_value",[reviewId]],
    ]);
  });
  it.each([
    {review:false},{other:true},{duplicate:true},{extra:true},{pending:false},{partial:true},{inconsistent:true},
    {id:"prop_another"},{inputTitle:"A different task"},{question:"Review another household."},
    {question:"Review Ari Park's historical holdings."},
    {draft:title.replace("CPX","XYZ")},{draft:title.replace("$2,450","$2,451")},
    {draft:title.replace("24.5%","24.6%")},{draft:title.replace("total AUM","portfolio gains")},
    {draft:title.replace("Ari Park","JJ Lake")},
  ])("declines missing, ambiguous or inconsistent evidence %o",options=>{
    const {answer,repair}=setup(options);
    expect(repair()).toBe(answer);
  });
  it("declines edited or repeated quotations and another client scope",()=>{
    const {answer,repair}=setup();
    for (const variant of [answer.replace("CPX","XYZ"),answer+"\n"+answer,answer+" For hh_unrelated."])
      expect(repair(variant)).toBe(variant);
  });
});
