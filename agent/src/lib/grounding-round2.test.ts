import {describe, expect, it} from "vitest";
import {claimWarnings, extractEvidence, verifyFinancialClaims} from "./grounding.js";
import {collectThreadEvidence} from "./thread-evidence.js";

const sample = {
  result_id:"computed_review_test", household_id:"hh_priya_nair", household_name:"Priya Nair", risk_profile:"conservative",
  custodians:["Northstar Custody","Harbour Clearing"],
  accounts:[
    {account_id:"acct_one", account_type:"RRSP", market_value:150453.75, custodian:"Northstar Custody", cash_balance:4000},
    {account_id:"acct_two", account_type:"Taxable", market_value:81273.96, custodian:"Harbour Clearing", cash_balance:23000},
  ].map(a=>({...a,status:"active",as_of_date:"2026-11-30"})),
  holdings:[{symbol:"VTI",market_value:121114,cost_basis:106580.32},{symbol:"MSFT",market_value:50000,cost_basis:42000}],
  allocation:{actual:{equity_value:64117.30,fixed_income_value:92663.20,cash_value:74947.21,equity_pct:27.67,fixed_income_pct:39.99,cash_pct:32.34},
    target:{equity_pct:30,fixed_income_pct:55,cash_pct:15}},
  cash_flows_12m:{dividends:1977.4,transaction_count:26,dividend_count:3},
};
const sql = {result_id:"computed_pgquery_all", rows:[{aum:13956140.29}], verified_columns:{total_aum:"aum"},
  account_scope:"active", truncated:false};
const book = "What is total AUM across my entire book?";
function check(text:string, data:object=sample, question="") {
  const claims = verifyFinancialClaims(text,extractEvidence(JSON.stringify(data)),question);
  expect(claims.length).toBeGreaterThan(0);
  return claims;
}
function paired(right:string, wrong:string, data:object=sample,id="computed_review_test", question="") {
  const verify=(s:string)=>claimWarnings(check(s+" ["+id+"]",data,question));
  expect.soft(verify(right),right).toEqual([]);
  expect(verify(wrong).length,wrong).toBeGreaterThan(0);
}
describe("5 rejection diagnostics",()=>{
  it("carries the comparison label into the rejection reason",()=>{
    const e = new Map<string,Set<number>>();
    for (const [id,net,contribution] of [["left",350,350],["right",200,220]] as const) {
      extractEvidence(JSON.stringify({result_id:"computed_"+id,totals:{net_flows:net, contributions:contribution,withdrawals:net-contribution}}),e);
    }
    const line = "Net flows were $350 [computed_left], compared with $220 [computed_right].";
    expect(claimWarnings(verifyFinancialClaims(line.replace("$220","$200"),e))).toHaveLength(0);
    expect(claimWarnings(verifyFinancialClaims(line,e))).toMatchObject([{reason:"unconfirmed_context"}]);
  });
  it("distinguishes present but unproven SQL cells from absent values",()=>{
    const unproven={...sql,verified_columns:undefined,account_scope:"unproven"};
    for(const [value,reason] of [["13,956,140.29","unconfirmed_context"],["10,000","not_in_source"]]){
      expect(claimWarnings(check("Total AUM $"+value+" [computed_pgquery_all]",unproven))).toMatchObject([{reason}]);
    }
  });
  it.each([
    ["Total AUM is $911","not_in_source"],
    ["Total AUM is $50,000","unconfirmed_context"],
    ["VTI — $106,580.32","unconfirmed_context"],
    ["Equity policy weight is 27.67%","unconfirmed_context"],
    ["Net worth adjustment is $231,727.71","unconfirmed_context"],
    ["$231,727.71","unconfirmed_context"],
  ])("%s",(s,reason)=>{
    const claims=check(s+" [computed_review_test]");
    expect(claimWarnings(claims)).toMatchObject([{reason}]);
    expect(claims).toMatchObject([{rejectionReason:reason}]);
  });
});
describe("6 structural context",()=>{
  it("a ticker supplies market value only for a bare holding",()=>{
    paired("- VTI — $121,114 (52.27% weight), unrealized gain $14,533.68","- VTI — $50,000");
    paired("MSFT alone makes up 21.58% of the portfolio ($50,000)","MSFT alone makes up 21.58% of the portfolio ($42,000)");
    paired("VTI — $121,114","VTI — $14,533.68");
  });
  it("a new measure or unknown ticker cannot supply a holding value",()=>{
    paired("VTI: $121,114", "Cost basis for VTI: $121,114");
    paired("Cost basis for VTI: $106,580.32", "XYZ: $121,114");
  });
  it("b breakdowns cannot qualify the preceding total or the other custodian",()=>{
    paired("Total AUM: $231,727.71 across two custodians — Northstar Custody (RRSP) and Harbour Clearing (Taxable)",
      "Total AUM: $150,453.75 across two custodians — Northstar Custody (RRSP) and Harbour Clearing (Taxable)");
    paired("$231,727.71 across 2 custodians — Northstar Custody (RRSP, $150,453.75) and Harbour Clearing (Taxable, $81,273.96)",
      "$231,727.71 across 2 custodians — Northstar Custody (RRSP, $81,273.96) and Harbour Clearing (Taxable, $150,453.75)");
    paired("Northstar Custody (RRSP, $150,453.75)", "Northstar Custody (Taxable, $81,273.96)");
  });
  it("c title case headings still bind owners",()=>{
    paired("### AUM Across Custodians — $231,728 total","### AUM Across Custodians for Ida Park — $231,728 total");
    paired("### Priya Nair — Total AUM $231,728","### Ruth Arnold — Total AUM $231,728");
  });
  it.each(["Target allocation is ","(Conservative: ","(target "])("d list-wide allocation role %s",prefix=>{
    for(const sep of ["/",","]) {
      const sentence=(values:number[])=>prefix+values.map((n,i)=>n+"% "+["equity","fixed income","cash"][i]).join(" "+sep+" ")+") [computed_review_test]";
      expect.soft(claimWarnings(check(sentence([30,55,15])))).toHaveLength(0);
      expect.soft(claimWarnings(check(sentence([27.67,39.99,32.34])))).toHaveLength(3);
    }
  });
  it("d an explicit change of measure terminates the list",()=>{
    paired("Target 30% equity, actual 39.99% fixed income and 32.34% cash","Target 30% equity, actual 55% fixed income and 15% cash");
  });
  it("e checks the cash share after earlier drift and balance figures in textual order",()=>{
    const line = "Cash drift is +17.34 points and the taxable account has $23,000 in cash (28.3% of that account)";
    paired(line, line.replace("28.3%", "27.3%"));
  });
  it("f rounds halves away from zero at the displayed precision",()=>{
    const r={...sample, accounts:undefined,allocation:{actual:{cash_pct:13.55,equity_pct:56.45},target:{cash_pct:10,equity_pct:60}}};
    paired("Cash is running ~3.6 pts over target","Cash is running ~3.5 pts over target",r);
    paired("Equity drift -3.6 points","Equity drift -3.5 points",r);
    paired("Equity underweight by ~3.6 points","Equity overweight by ~3.6 points",r);
  });
  it("g direct citations support financial statements in the corresponding text",()=>{
    for (const [id,key] of [["task_test","title"],["note_test","excerpt"],["email_test","body"]] as const) {
      const source={row_id:id,household_id:"hh_test",household_name:"Bob Jones",[key]:"Draft Maya's 2027 university tuition drawdown schedule ($28k/yr)"};
      paired("There's a task: Draft Maya's 2027 university tuition drawdown schedule ($28k/yr)", "There's a task: Draft Ann's 2027 university tuition drawdown schedule ($28k/yr)",source,id);
      paired("Draft Maya's 2027 university tuition drawdown schedule ($28k/yr)","Draft Maya's 2027 university tuition drawdown schedule ($29k/yr)",source,id);
      paired("Tuition + residence at $28,000/year for four years","Total AUM: $28,000",source,id);
      paired("Maya's tuition will cost $28k a year","Sally's tuition will cost $28k a year",source,id);
    }
  });
  it("h both filter terms, including the direction of the cutoff, matter",()=>{
    const r={result_id:"computed_clients_search",filters:{holding:"MSFT",last_review_before:"2026-06-04"},truncated:false,client_count:7};
    for(const wrong of ["7 clients hold MSFT","7 clients hold MSFT, last reviewed after 2026-06-04","7 clients hold IBM with no review since before 2026-06-04"])
      paired("7 clients hold MSFT with no review since before 2026-06-04",wrong,r,r.result_id);
  });
  it("h distinguish a filtered count from a count of the entire book",()=>{
    const r={result_id:"computed_clients_test",truncated:false,filters:{holding:"ABC",last_review_before:"2026-04-05"},client_count:4};
    paired("4 households in your book hold ABC and have no reviews since before 2026-04-05 (today is 2026-08-15)",
      "4 households in your book hold ABC",r,r.result_id,"Which households across my book match?");
    paired("4 households hold ABC, reviewed before 2026-04-05","My book has 4 households",r,r.result_id,book);
  });
  it("g prevents reassigning a quoted expense to a different purpose or instrument",()=>{
    const source = {row_id:"email_send",body:"Tuition will be $7,550 per academic year."};
    paired("Tuition of $7,550 a year", "Wedding expenses of $7,550 a year",source,source.row_id);
    paired("Tuition of $7,550 a year", "MSFT weight of 15%",source,source.row_id);
  });
  it("g links a beneficiary in an attributed estimate to the cited text",()=>{
    const source={row_id:"note_test",household_name:"Bob Jones",excerpt:"The cost of Mary's school has risen. Tuition is $26,000 per year."};
    paired("Mary's school starts soon, with tuition at $26,000/year","Alice's school starts soon, with tuition at $26,000/year",source,source.row_id);
  });
  it("h anchors an elapsed review window to the request date, including short months",()=>{
    const cited=" [computed_clients_window]";
    const answer="7 households in your book hold ABC and haven't had a portfolio review in the last 6 months"+cited;
    const checkWindow=(cutoff:string,text=answer)=>{
      const filters={holding:"ABC",last_review_before:cutoff};
      return claimWarnings(verifyFinancialClaims(text,extractEvidence(JSON.stringify({
        result_id:"computed_clients_window",filters,client_count:7,truncated:false
      })),"Review my book","2026-08-31"));
    };
    expect(checkWindow("2026-02-28")).toHaveLength(0);
    expect(checkWindow("2026-03-03")).toHaveLength(1);
    expect(checkWindow("2026-02-28",answer.replace("haven't had","have had"))).toHaveLength(1);
    expect(checkWindow("2026-02-28",answer.replace("6 months","4 months"))).toHaveLength(1);
  });
  it("i only a validated receipt identifies a proposed task, also across turns",()=>{
    const r={proposal_id:"prop_new",status:"pending",proposal:{status:"pending",proposalId:"prop_new",kind:"create_task",after:{title:"$400"}}};
    const buf=collectThreadEvidence();
    buf.add({id:"call_one",name:"create_task",content:JSON.stringify(r),input:{}});
    for(const receipt of [r,JSON.parse(buf.forAnswer(["prop_new"])[0]!.content)]) {
      paired("I've prepared 1 task for you to review","I've prepared 1 email for you to review",receipt,"prop_new");
      paired("1 task","2 tasks",receipt,"prop_new");
      expect(claimWarnings(check("$400 [prop_new]",receipt))).toHaveLength(1);
    }
  });
});
describe("7 unsupported financial statements",()=>{
  it("distinguishes drift units and transaction populations",()=>{
    paired("Cash drift +17.34 points","Cash drift +17.34%");
    paired("Dividends: $1,977.40 (3 transactions)","Dividends: $1,977.40 (26 transactions)");
    expect(claimWarnings(check("VTI — $121,114"))).toHaveLength(1);
    paired("MSFT is 21.58% of the portfolio","MSFT is 21.58% of the household's equity+fixed holdings");
  });
  it("does not use note text for a portfolio value",()=>{
    const note={row_id:"note_sample",body:"AUM was $28,000. Cash weight 15%."};
    for (const s of ["Portfolio AUM was $28,000", "Cash weight 15%"])
      expect(claimWarnings(check(s+" [note_sample]",note))).toHaveLength(1);
  });
});
describe("8 whole-book provenance",()=>{
  it.each([{population_household_id:"hh_priya_nair"},{custodian:"A Bank"},{account_type:"TFSA"},{symbol:"MSFT"},{risk_profile:"balanced"},
    {filters:{risk_profile:"balanced"}},{truncated:true},{restricted_population:true}])("guards explicit and implicit totals %j",filter=>{
    for(const s of ["Your total AUM is $13,956,140.29","Total AUM across your book is $13,956,140.29"]){
      const verify=(data:object)=>claimWarnings(check(s+" [computed_pgquery_all]",data,book));
      expect(verify(sql)).toEqual([]);
      expect(verify({...sql,...filter})).toHaveLength(1);
    }
  });
  it("an invitation to book a review is unrelated to AUM scope",()=>{
    paired("Total AUM is $231,727.71 if you book a review","Total AUM is $150,453.75 and you can book a review");
    paired("Total AUM is $231,727.71 and you can book a review","Total AUM for the book is $231,727.71");
  });
  it("book totals cannot use a grouped row or a named client's components",()=>{
    const query = "What is the combined AUM across all of my households?";
    paired("Priya Nair's total AUM is $231,727.71","Your AUM is $231,727.71",sample,sample.result_id,query);
    paired("Priya Nair's total AUM is $231,727.71","The advisor's book has total AUM of $231,727.71",sample,sample.result_id);
    paired("Priya Nair's total AUM is $231,727.71","The whole practice has total AUM of $231,727.71",sample,sample.result_id);
    paired("Priya Nair's total AUM is $231,727.71","Total AUM is $231,727.71",sample,sample.result_id,"How much AUM do I manage in total?");
  });
  it("requires broad coverage even for a custodian comparison",()=>{
    const question="How is AUM distributed by custodian across my book?";
    const source = {...sql,grouped_by:"custodian",verified_columns:{...sql.verified_columns,custodian:"custodian"},
      rows:[{custodian:"Northstar Custody",aum:555},{custodian:"Harbour Clearing",aum:333}]};
    paired("Northstar Custody holds $555","Northstar Custody holds $333",source,source.result_id,question);
    expect(claimWarnings(check("Northstar Custody holds $150,453.75 [computed_review_test]",sample,question))).toHaveLength(1);
    expect(claimWarnings(check("Total AUM: $555 [computed_pgquery_all]",source,book))).toHaveLength(1);
  });
  it("distinguishes named household facts and advisor totals across source types",()=>{
    paired("Priya Nair's total AUM is $231,727.71","Your total AUM is $231,727.71",sample,sample.result_id,book);
    paired("Total AUM: $231,727.71","Total AUM across your book is $231,727.71",sample,sample.result_id,"Review Priya Nair");
    paired("Priya Nair's total AUM is $231,727.71","Your total AUM is $231,727.71",{...sample,result_id:undefined,row_id:"hh_priya_nair"},"hh_priya_nair",book);
  });
});
