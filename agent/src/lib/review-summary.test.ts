import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";
import { createResultId } from "./result-id.js";
import { TurnReviewTables } from "./review-tables.js";

const asOf = "2026-11-30";
const account = (id:string, account_type:string, custodian:string, market_value:number) => ({
  row_id:id, account_id:id, account_type, custodian, market_value, as_of_date:asOf,
});
const flows = {
  contributions: 760.25, withdrawals: -820, net_flows: -59.75, dividends: 44.25, period_end: asOf,
  transaction_scope: "all transaction types", account_scope: "Historical household transactions include closed accounts.",
};
const portfolio = {
  household_id:"hh_park", household_name:"Ari Park", total_aum:1000, custodians:["Lake Trust","Bay Clearing"],
  accounts:[account("acct_a","RRSP","Lake Trust",600),account("acct_b","TFSA","Bay Clearing",150),
    account("acct_c","Taxable","Bay Clearing",250)],
  weight_basis:"total_aum", drift_unit:"percentage_points",
  allocation:{actual:{equity_pct:50,fixed_income_pct:30,cash_pct:20,equity_value:500,fixed_income_value:300,cash_value:200},
    target:{equity_pct:55,fixed_income_pct:35,cash_pct:10},drift_pct:{equity:-5,fixed_income:-5,cash:10}},
  holdings:[{symbol:"KLM",market_value:500,cost_basis:420,weight_pct:50,unrealized_gain:80}],
  open_tasks:["task_address","task_review"].map(row_id=>({row_id,task_id:row_id})),
  cash_flows_12m:flows,
};
const question = "Prepare a Q4 portfolio review for Ari Park including allocation drift vs target.";
const profile = "Portfolio profile for hh_park [hh_park]";
function turn(overrides:object={}) {
  const payload = {...portfolio,...overrides};
  const id = createResultId("review",payload);
  const data = JSON.stringify({result_id:id,...payload});
  const evidence = extractEvidence(data);
  const state = new TurnReviewTables(evidence);
  state.observe("prepare_portfolio_review",data);
  const directive = "Portfolio tables for hh_park ["+id+"]";
  const expand = (text=directive, request=question) => state.expand(text,true,request);
  const claims = (text:string) => verifyFinancialClaims(text,evidence,question);
  return {id,directive,state,expand,claims};
}

describe("a full portfolio review", () => {
  it("counts one other task only when both cited open tasks complete the household's list",()=>{
    const open_tasks=portfolio.open_tasks.map((task,i)=>({...task,title:i?"Check KLM at review":"Update address"}));
    const {claims}=turn({open_tasks});
    const line='Ari has one other open task, "Check KLM at review" [task_review], which already flags the KLM review, alongside an address-update task [task_address].';
    expect(claims(line)).toMatchObject([{status:"verified",sourceIds:["task_review"],value:1}]);
    for(const bad of [line.replace("one","two"),line.replace("Ari","Lee"),line.replace("Check","Discuss"),
      line.replace("task_review","task_address"),line.replace("KLM review","ABC review"),line.replace("address-update","phone-update")])
      expect(claims(bad)[0]?.status,bad).not.toBe("verified");
    for(const change of [{open_tasks_truncated:true},{open_tasks:[...open_tasks,{row_id:"task_c",task_id:"task_c"}]},
      {open_tasks:[open_tasks[0],{...open_tasks[1],status:"closed"}]}])
      expect(turn(change).claims(line)[0]?.status).not.toBe("verified");
  });
  it("checks a singular open task and its cited due date against the complete list",()=>{
    const tasks=[{row_id:"task_a",task_id:"task_a",status:"open",due_date:"2026-12-07"}];
    const {claims}=turn({open_tasks:tasks});
    const text="One task is currently open for this household: update the address, due 2026-12-07 [task_a].";
    expect(claims(text)[0]?.status).toBe("verified");
    expect(claims(text.replace("12-07","12-08"))[0]?.status).not.toBe("verified");
    expect(turn().claims(text)[0]?.status).not.toBe("verified");
  });
  it("checks both counts when a list of custodians follows the account count",()=>{
    const {id,claims}=turn();
    const text="Ari Park's household holds a total AUM of $1,000 ["+id+"] across three active accounts with two custodians, Lake Trust and Bay Clearing ["+id+"].";
    expect(claims(text).map(c=>[c.status,c.value])).toEqual([["verified",1000],["verified",3],["verified",2]]);
    for (const bad of [text.replace("two custodians","three custodians"),text.replace("three active","two active"),
      text.replace("Lake Trust","Bay Clearing"),text.replace("Lake Trust","Other Bank"),text.replace(" and Bay Clearing",""),
      text.replace("Ari Park","Bea Lane"),text.replace(id,"computed_review_other"),text.replace("$1,000","$1,001")])
      expect(claims(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("matches a review-cited open task count to the complete dated task list",()=>{
    const task={row_id:"task_address",task_id:"task_address",due_date:"2026-12-07"};
    const {id,claims}=turn({open_tasks:[task]});
    const text="There is 1 open task on this household ["+id+"]: updating the address, due 2026-12-07 [task_address].";
    expect(claims(text)).toMatchObject([{status:"verified",sourceIds:["task_address"],method:"count_rows"}]);
    for(const bad of [text.replace("1 open","2 open"),text.replace("task_address","task_other"),text.replace("12-07","12-09"),
      text.replace(id,"computed_review_other"),text.replace(" [task_address]"," [task_address] [task_address]")])
      expect(claims(bad)[0]?.status,bad).not.toBe("verified");
    for(const open_tasks of [[{...task,status:"closed"}],[task,{row_id:"task_other",task_id:"task_other"}]]) {
      const other=turn({open_tasks});
      expect(other.claims(text.replace(id,other.id))[0]?.status).not.toBe("verified");
    }
    const all=turn();
    expect(all.claims("There are two open tasks on this household ["+all.id+"]: address and review."))
      .toMatchObject([{status:"verified",field:"open_tasks"}]);
  });

  it("retains only an explicit, independently verified correction of a reversed split",()=>{
    const {state,id,claims}=turn();
    const wrong="The household holds two active accounts with Lake Trust and one with Bay Clearing ["+id+"]";
    const line=wrong+" — wait, correcting: one account with Lake Trust and two with Bay Clearing ["+id+"].";
    const fix=(s:string,q=question)=>state.repairMissingCitations(s,q);
    expect(claims(line).some(c=>c.status==="unsupported")).toBe(true);
    const corrected=fix(line);
    expect(corrected).toBe("The household holds one active account with Lake Trust ["+id+"]. "+
      "The household holds two active accounts with Bay Clearing ["+id+"].");
    expect(claims(corrected).map(c=>[c.status,c.value,c.field])).toEqual([
      ["verified",1,"custodians.0.account_count"],["verified",2,"custodians.1.account_count"]]);
    expect(fix(corrected)).toBe(corrected);
    for (const bad of [wrong+".",line.replace("correcting:","maybe:"),line.replace("one account","two accounts"),
      line.replace("and two with","and three with"),line.replaceAll("Bay Clearing","Lake Trust"),
      line.replaceAll("Lake Trust","Other Trust"),line.replace("["+id+"]","[computed_review_other]"),
      line.replace("The household","Another household"),line+"\n"+line,"~~~\n"+line+"\n~~~"]) expect(fix(bad)).toBe(bad);
    expect(fix(line,"Prepare a portfolio review for Jo Lane.")).toBe(line);
    expect(fix(line,"Prepare the prior portfolio review for Ari Park.")).toBe(line);
    for(const change of [{accounts_truncated:true},{has_more:true},{total_aum:1010},
      {accounts:portfolio.accounts.map((a,i)=>i===1 ? {...a,custodian:"Lake Trust"} : a)}]){
      const alternate=turn(change),s=line.replaceAll(id,alternate.id);
      expect(alternate.state.repairMissingCitations(s,question)).toBe(s);
    }
    state.observe("prepare_portfolio_review","");
    expect(fix(line)).toBe(line);
  });

  it("binds a profile task count to its complete current list, including both cited due dates",()=>{
    const tasks=portfolio.open_tasks.map((t,i)=>({...t,status:"open",due_date:i?"2026-12-12":"2026-12-07"}));
    const record={row_id:"hh_park",household:{household_id:"hh_park"},accounts:[],open_tasks:tasks};
    const line="Open tasks: there are two open tasks — update the address, due 2026-12-07 [task_address], "+
      "and prepare the review, due 2026-12-12 [task_review].";
    const evidence=extractEvidence(JSON.stringify(record));
    const status=(s=line,e=evidence)=>verifyFinancialClaims(s,e)[0]?.status;
    expect(verifyFinancialClaims(line,evidence)[0]).toMatchObject({status:"verified",method:"count_rows",sourceIds:["task_address","task_review"]});
    for(const bad of [line.replace("two","three"),line.replace("task_address","task_review"),line.replace("12-07","12-12"),
      line.replace("task_review","prop_review"),line.replace("task_review","task_else")]) expect(status(bad),bad).not.toBe("verified");
    for(const change of [{open_tasks_truncated:true},{has_more:true},{error:true},{open_task_count:3},
      {open_tasks:[...tasks,{row_id:"task_third",task_id:"task_third",status:"open"}]},
      ...[{status:"closed"},{household_id:"hh_other"},{row_id:"task_else"}].map(a=>({open_tasks:[{...tasks[0],...a},tasks[1]]}))])
      expect(status(line,extractEvidence(JSON.stringify({...record,...change})))).not.toBe("verified");
    extractEvidence(JSON.stringify({...tasks[0],household_id:"hh_park"}),evidence);
    expect(status()).not.toBe("verified");
  });

  it("checks a separate next-review citation and the deadline of every open task",()=>{
    const open_tasks=portfolio.open_tasks.map((t,i)=>({...t,due_date:i?"2026-12-12":"2026-12-07"}));
    const date="2026-12-14";
    const {id,claims}=turn({open_tasks,next_review_date:date});
    const line="Two open tasks already exist on this household: update the address [task_address] and prepare the "+
      "review [task_review], both due before the "+date+" next review date ["+id+"].";
    expect(claims(line)[0]).toMatchObject({status:"verified",sourceIds:["task_address","task_review"]});
    for (const bad of [line.replace(date,"2026-12-15"),line.replace(id,"computed_review_other"),line.replace("task_review","prop_new"),
      line.replace("task_address","task_review"),line.replace("Two","Three")]) expect(claims(bad)[0]?.status,bad).not.toBe("verified");
    expect(claims(line.replace(" ["+id+"]",""))[0]?.status).not.toBe("verified");
    const invalid=turn({open_tasks,next_review_date:"2026-12-32"});
    expect(invalid.claims(line.replace(date,"2026-12-32").replace(id,invalid.id))[0]?.status).not.toBe("verified");
    for (const due_date of [date,"2026-12-15","2026-02-30",undefined]){
      const changed=turn({open_tasks:[{...open_tasks[0],due_date},open_tasks[1]],next_review_date:date});
      expect(changed.claims(line.replace(id,changed.id))[0]?.status).not.toBe("verified");
    }
  });

  it("adds a single verified account sum even without cash flows, only in a complete current review",()=>{
    const {id,state,directive,expand,claims}=turn({cash_flows_12m:null});
    const line="Total household AUM is $1,000.00 ["+id+"].";
    expect(expand()).toContain(line);
    expect(claims(expand())[0]).toMatchObject({status:"verified",method:"sum",field:"total_aum",sourceIds:[id]});
    const prior="Ari Park holds $1,000 total AUM ["+id+"].";
    expect(expand(prior+"\n\n"+directive)).not.toContain(line);
    const breakdown=directive.replace("tables","fact aum.breakdown");
    expect(claims(expand(directive+"\n\n"+breakdown)).filter(c=>c.field==="total_aum")).toHaveLength(1);
    const detailed=turn({accounts:portfolio.accounts.map(a=>({...a,cash_balance:10}))});
    const both=detailed.expand(detailed.directive+"\n\n"+detailed.directive.replace("tables","fact aum.breakdown"));
    expect(both).toContain("Total active AUM is $1000.00");
    expect(detailed.claims(both).filter(c=>c.field==="total_aum")).toHaveLength(1);
    expect(expand(prior.replace("1,000","1,001")+"\n\n"+directive)).toContain(line);
    expect(expand(directive,"Show the holdings and allocation.")).not.toContain(line);
    expect(expand(directive,"Prepare a portfolio review for Ari Park as of 2025.")).not.toContain(line);
    expect(state.expand(directive,false,question)).not.toContain(line);
    expect(expand(directive+"\n"+directive)).not.toContain(line);
    for (const change of [{partial_result:true},{accounts_truncated:true},{has_more:true},{error:true},
      ...[{market_value:601},{as_of_date:"2026-11-29"},{household_id:"hh_other"},{status:"closed"}].map(a=>({
        accounts:[{...portfolio.accounts[0],...a},...portfolio.accounts.slice(1)],
      }))]) expect(turn(change).expand()).not.toContain("Total household AUM");
    state.observe("prepare_portfolio_review","");
    expect(expand()).not.toContain(line);
  });

  it("recognizes an already verified AUM from a matching profile in the same turn",()=>{
    const evidence=new Map(),state=new TurnReviewTables(evidence);
    const id=createResultId("review",portfolio);
    const observe=(name:string,record:object)=>{
      const data=JSON.stringify(record);
      extractEvidence(data,evidence);
      state.observe(name,data);
    };
    observe("get_client_profile",{row_id:"hh_park",household_name:"Ari Park",household:{household_id:"hh_park",
      total_aum:portfolio.total_aum},accounts:portfolio.accounts.map(a=>({...a,status:"active"}))});
    observe("prepare_portfolio_review",{...portfolio,result_id:id});
    const directive="Portfolio tables for hh_park ["+id+"]";
    const output=state.expand("Total AUM is $1,000 [hh_park].\n\n"+directive,true,question);
    expect(output).toContain("| Asset class");
    expect(verifyFinancialClaims(output,evidence).filter(c=>c.field==="total_aum")).toMatchObject([
      {status:"verified",sourceIds:["hh_park"]},
    ]);
  });

  it("checks each typed account, custodian and common date before binding a count to the review",()=>{
    const {id,claims}=turn();
    const line="**AUM & custodians:** Ari Park's household holds $1,000 total AUM ["+id+"] across two custodians, "+
      "Lake Trust and Bay Clearing ["+id+"], spanning three active accounts — RRSP [acct_a], TFSA [acct_b], "+
      "and Taxable [acct_c] — all valued as of "+asOf+" ["+id+"].";
    expect(claims(line).map(c=>[c.field,c.sourceIds])).toEqual([["total_aum",[id]],["custodians",[id]],["accounts",[id]]]);
    for (const bad of [line.replace("Lake Trust","Bay Clearing"),line.replace("Lake Trust","Other Trust"),
      line.replace("two custodians","three custodians"),line.replace("three active","two active"),line.replace("acct_a","acct_b"),
      line.replace("RRSP","TFSA"),line.replace("TFSA [acct_b], ",""),line.replace("acct_c","acct_else"),
      line.replace(asOf,"2026-10-31"),line.replace(id,"computed_review_else"),line.replace("Ari Park","Bea Lane")])
      expect(claims(bad).at(-1)?.status,bad).not.toBe("verified");
  });

  it("matches open tasks on file against the complete set and the due dates attached to each ID",()=>{
    const open_tasks=portfolio.open_tasks.map((row,i)=>({...row,due_date:i ? "2026-12-15":"2026-12-07"}));
    const {claims}=turn({open_tasks});
    const list="update the address, due 2026-12-07 [task_address], and prepare a review, due 2026-12-15 [task_review].";
    for (const intro of ["**Open tasks:** Two open tasks are on file — ","She has two open tasks already on file: "]) {
      const line=intro+list;
      expect(claims(line)[0]).toMatchObject({status:"verified",sourceIds:["task_address","task_review"]});
      for (const bad of [line.replace("12-07","12-15"),line.replace("task_address","task_review"),line.replace("task_review","prop_review"),
        line.replace("task_review","task_other"),line.replace(/two/i,"three"),line.replace("open","closed")])
        expect(claims(bad)[0]?.status,bad).not.toBe("verified");
      expect(turn({open_tasks,open_tasks_truncated:true}).claims(line)[0]?.status).not.toBe("verified");
    }
  });

  it("includes signed cash flows separately from dividends and from the monthly activity", () => {
    const {id,directive,state,expand,claims} = turn();
    const activity = {household_id:"hh_park", totals:{contributions:800}};
    state.observe("get_client_activity",JSON.stringify({result_id:createResultId("activity",activity),...activity}));
    const text = expand(profile+"\n\n"+directive);
    expect(text).not.toMatch(/unavailable|Portfolio profile/);
    expect(text).toContain("12 months ending "+asOf);
    expect(text).toContain("include closed accounts");
    const verified=claims(text);
    expect(verified.every(c=>c.status==="verified" && c.sourceIds[0]===id)).toBe(true);
    expect(verified.slice(-4).map(c=>[c.field,c.value])).toEqual([
      ["cash_flows_12m.contributions",760.25],["cash_flows_12m.withdrawals",-820],
      ["cash_flows_12m.net_flows",-59.75],["cash_flows_12m.dividends",44.25],
    ]);
    expect(verified.at(-2)?.method).toBe("sum");
  });

  it("withholds cash flows when a complete matching window cannot be proved", () => {
    for (const change of [{withdrawals:820}, {net_flows:-15.50}, {contributions:-760.25}, {dividends:null},
      {period_end:"2026-10-31"}, {period_end:"2026-11-31"}, {account_scope:"Active accounts"},
      {transaction_scope:"Only deposits"}, {net_flows:-59.751}, {truncated:true}, {partial_result:true}, {error:"failed"}]) {
      const {expand}=turn({cash_flows_12m:{...flows,...change}});
      expect(expand()).not.toContain("12 months");
    }
    for (const change of [{partial_result:true},{accounts_truncated:true},{error:true},{has_more:true},
      {cash_flows_12m_truncated:true},{transactions_truncated:true},{cash_flows_12m:null}]) {
      expect(turn(change).expand()).not.toContain("12 months");
    }
  });

  it("keeps narrow requests narrow and withholds stale, incomplete and cross-household results", () => {
    const {state,directive,expand}=turn();
    for (const request of ["Show Ari Park's allocation and holdings.", "Prepare a portfolio review for Alex Sky.",
      "Prepare Ari Park's prior portfolio review.", "Prepare a portfolio review for Ari Park without flows.",
      "Prepare a portfolio review for Ari Park. Focus on equity.", "Prepare a portfolio review for Ari Park as of 2025."])
      expect(expand(directive,request),request).not.toContain("12 months");
    expect(expand(directive+"\n\n12-month cash flows already supplied.")).not.toContain("12 months ending");
    expect(expand(directive+"\n\nThe next meeting is in 12 months.")).toContain("12 months ending");
    expect(expand(directive, "Prepare Ari Park's portfolio review with cash flows for the last 12 months.")).toContain("12 months ending");
    expect(expand(directive, "For Ari Park's portfolio review, what was the equity allocation?")).not.toContain("12 months ending");
    expect(expand(profile)).toContain("unavailable");
    expect(expand(profile.replaceAll("hh_park","hh_other")+"\n"+directive)).toContain("Household facts unavailable");
    expect(expand(directive+"\n"+directive)).not.toContain("12 months");
    expect(state.expand(profile+"\n"+directive,false,question)).not.toContain("12 months");
    state.observe("prepare_portfolio_review","");
    expect(expand(profile+"\n"+directive)).toContain("Household facts unavailable");
    expect(expand()).not.toContain("12 months");
  });
});

describe("complete portfolio lists", () => {
  it("ties account and custodian counts to every distinct account named after the review citation", () => {
    const {id,claims}=turn();
    const line="Ari Park holds total AUM of $1,000 ["+id+"] across three active accounts spanning two custodians: "+
      "an RRSP at Lake Trust [acct_a], a TFSA at Bay Clearing [acct_b] and a Taxable account at Bay Clearing [acct_c].";
    expect(claims(line).map(c=>[c.field,c.sourceIds])).toEqual([
      ["total_aum",[id]],["accounts",[id]],["custodians",[id]],
    ]);
    for (const bad of [line.replace("three active","two active"),line.replace("two custodians","three custodians"),
      line.replace("TFSA at Bay Clearing","TFSA at Lake Trust"),line.replace("acct_a","acct_b"),
      line.replace(" and a Taxable",", a TFSA at Bay Clearing [acct_b] and a Taxable")])
      expect(claims(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("keeps each account with its custodian, even when several account amounts use a plus sign", () => {
    const {id,claims}=turn();
    const line="**AUM across custodians:** Total household AUM is $1,000 ["+id+"], spanning two custodians — "+
      "Lake Trust (RRSP, $600 [acct_a]) and Bay Clearing (TFSA $150 [acct_b] + Taxable $250 [acct_c]).";
    expect(claims(line).map(c=>[c.status,c.field,c.sourceIds[0]])).toEqual([
      ["verified","total_aum",id],["verified","custodians",id],["verified","accounts.0.market_value","acct_a"],
      ["verified","accounts.1.market_value","acct_b"],["verified","accounts.2.market_value","acct_c"],
    ]);
    for (const bad of [line.replace("$150","$250"),line.replace("$1,000","$900"),line.replace("two","three"),
      line.replace("Bay Clearing","Lake Trust"),line.replace("RRSP","RESP"),line.replace("TFSA","Taxable"),
      line.replace("acct_b","acct_c"),line.replace(id,"computed_review_other"),line.replace(" + Taxable $250 [acct_c]",""),
      line.replace(" + "," - "),line.replace("$250","$250.01")]) {
      expect(claims(bad).some(c=>c.status!=="verified"),bad).toBe(true);
    }
  });

  it("counts all open task IDs and uses the earlier table to cite only the same holding and denominator", () => {
    const {id,state,expand,claims}=turn();
    const line="There are two open tasks for this household: update the address [task_address], and "+
      "check concentration [task_review] — KLM currently represents 50% of total AUM per the holdings table above.";
    const text=expand()+"\n\n"+line;
    const fix=(s:string)=>state.repairMissingCitations(s,question);
    expect(claims(line).map(c=>c.reason)).toEqual(["distinct_records","uncited"]);
    expect(fix(line)).toBe(line);
    const fixed=fix(text);
    expect(fixed).toBe(text.slice(0,-1)+" ["+id+"].");
    expect(claims(fixed).slice(-2).map(c=>c.sourceIds)).toEqual([["task_address","task_review"],[id]]);
    expect(fix(fixed)).toBe(fixed);
    for (const bad of [line.replace("two","three"),line.replace("task_address","task_review"),
      line.replace("task_review","prop_review"),line.replace("task_address","task_other")])
      expect(claims(bad)[0]?.status,bad).not.toBe("verified");
    for (const change of [{open_tasks_truncated:true},{open_tasks:[...portfolio.open_tasks,{task_id:"task_more",row_id:"task_more"}]},
      ...[{status:"closed"},{household_id:"hh_other"},{row_id:"task_other"}].map(update=>({
        open_tasks:[{...portfolio.open_tasks[0],...update},portfolio.open_tasks[1]],
      }))]) expect(turn(change).claims(line)[0]?.status).not.toBe("verified");
    for (const bad of [text.replace("represents 50%","represents 51%"), text.replace("KLM currently","ABC currently"),
      text.replace("of total AUM per","of invested assets per"),text.replace("two open","three open")])
      expect(fix(bad)).toBe(bad);
  });
});

describe("scorer 40: correct review statements in other wordings", () => {
  const tasks=[
    {row_id:"task_address",task_id:"task_address",title:"Update the address on file",due_date:"2026-12-07",priority:"medium"},
    {row_id:"task_tuition",task_id:"task_tuition",title:"Draft Kim's 2027 tuition schedule ($28k/yr)",due_date:"2026-12-14",priority:"high"},
  ];
  const a="[task_address]", t="[task_tuition]";
  const {id,claims,state}=turn({open_tasks:tasks,next_review_date:"2026-12-20"});
  const review="["+id+"]";
  const status=(text:string)=>claims(text).map(c=>c.status);
  const allVerified=(text:string)=>{ expect(claims(text).length,text).toBeGreaterThan(0); expect(status(text).every(s=>s==="verified"),text).toBe(true); };
  const flagged=(text:string)=>expect(status(text).some(s=>s!=="verified"),text).toBe(true);

  it("does not read an opening adjective as the name of another client",()=>{
    for (const word of ["Verified","Confirmed","Reported","Calculated"])
      allVerified(word+" household AUM across custodians Lake Trust and Bay Clearing totals $1,000 "+review+".");
    flagged("Verified household AUM across custodians Lake Trust and Bay Clearing totals $1,001 "+review+".");
    flagged("Verified household AUM across custodians Lake Trust and Other Bank totals $1,000 "+review+".");
    flagged("Bea household AUM totals $1,000 "+review+".");
  });

  it("covers a figure outside a bracketed breakdown with the citation that follows it",()=>{
    const text="Ari Park's household holds a total AUM of $1,000 "+review+" across two custodians, Lake Trust and Bay Clearing "+review+
      ", with trailing 12-month net flows of -$59.75 (contributions $760.25, withdrawals -$820) "+review+".";
    allVerified(text);
    for (const bad of [text.replace("-$59.75","$59.75"),text.replace("$760.25","$750.25"),text.replace("-$820","-$821"),
      text.replace("net flows of","dividends of")]) flagged(bad);
  });

  it("reads a trailing 12-month window as a period, not as a comparison",()=>{
    const text="Net flows over the trailing 12 months were -$59.75 "+review+".";
    allVerified(text);
    flagged(text.replace("-$59.75","$59.75"));
    flagged(text.replace("Net flows","Withdrawals"));
  });

  it("accepts accounts listed by custodian and type only when the list is complete",()=>{
    const text="Total household AUM is $1,000 "+review+", held across three active accounts with Lake Trust (RRSP), Bay Clearing (TFSA) and Bay Clearing (Taxable) "+review+".";
    allVerified(text);
    for (const bad of [text.replace("three active","two active"),text.replace("Lake Trust (RRSP)","Lake Trust (TFSA)"),
      text.replace("Bay Clearing (TFSA)","Lake Trust (TFSA)"),text.replace(", Bay Clearing (TFSA)",""),
      text.replace("(Taxable)","(TFSA)"),text.replace("$1,000","$600")]) flagged(bad);
  });

  it("distinguishes actual weights after a target reference and signed gaps before a target",()=>{
    const equity="The household's allocation is underweight equity relative to their growth target: actual equity is 50% versus a 55% target, a drift of -5pp "+review+".";
    const cash="Cash is running 10pp above target at 20% actual vs. 10% target "+review+".";
    const gap="Allocation is significantly underweight equity, running 5 pp below the 55% target "+review+".";
    for(const text of [equity,cash,gap]) allVerified(text);
    for(const bad of [equity.replace("50%","55%"),equity.replace("underweight","overweight"),
      cash.replace("above","below"),cash.replace("20%","10%"),cash.replace("10pp","5pp"),
      gap.replace("55%","50%"),gap.replace("below","above")]) flagged(bad);
  });

  it("binds actual, target and drift by position anywhere in a sentence",()=>{
    const text="Cash is over-weighted at 20% actual vs. 10% target, a drift of +10pp, while fixed income is below target at 30% vs. 35%, a drift of -5pp, and equity is close to target at 50% vs. 55%, a gap of -5pp "+review+".";
    allVerified(text);
    expect(claims(text).slice(-3).map(c=>c.field)).toEqual(["allocation.actual.equity_pct","allocation.target.equity_pct","allocation.drift_pct.equity"]);
    for (const bad of [text.replace("50% vs. 55%","55% vs. 50%"),text.replace("a gap of -5pp","a gap of +5pp"),
      text.replace("equity is close","cash is close"),text.replace("50% vs.","51% vs."),text.replace("vs. 55%","vs. 60%"),
      text.replace("below target","above target"),text.replace("over-weighted","under-weighted"),
      "Last year, "+text.replace("Cash","cash"),"In 2025, "+text.replace("Cash","cash")]) flagged(bad);
    // Words after the comparison can move it to another date or account.
    const equity="Equity is close to target at 50% vs. 55%, a drift of -5pp";
    allVerified(equity+" "+review+".");
    allVerified(equity+", while cash is over-weighted "+review+".");
    for (const after of [" last quarter"," as of 2025-12-31"," in 2025"," a year ago"," projected for next year",", before the rebalance last year"," in the RRSP"," at Lake Trust"])
      flagged(equity+after+" "+review+".");
    for (const before of ["A year ago, ","In March, ","In the RRSP, ","At Lake Trust, ","Before the trade, "]) flagged(before+"e"+equity.slice(1)+" "+review+".");
  });

  it("counts a complete list of open tasks however the list is introduced",()=>{
    const first="one to update the address"+" "+a, second="one to draft the tuition schedule "+t;
    for (const text of [
      "She has two open tasks: "+first+" and "+second+".",
      "There are two open tasks on this household: "+first+" and "+second+", which already overlaps with your request.",
      "Two open tasks already exist on this household: "+first+" and "+second+", which overlaps with this request.",
      "There are two open tasks: "+first+" and "+second+", due 2026-12-14.",
      "Her household has two open tasks: the address (medium priority, due 2026-12-07) "+a+" and the schedule (high priority, due 2026-12-14) "+t+".",
      "Ari Park has two open tasks: "+first+" and "+second+".",
      "There are two open tasks for this household: updating the address, due 2026-12-07 "+a+", and drafting the schedule, due 2026-12-14, high priority "+t+".",
      "The household has two open tasks already on file: the address (due 2026-12-07) "+a+" and the schedule (due 2026-12-14) "+t+".",
      "Two open tasks are pending: "+first+" and "+second+".",
      "There are 2 open tasks for this household: the address by 2026-12-07 "+a+" and the schedule, high priority, by 2026-12-14 "+t+".",
      "There are two open tasks: the address (due 2026-12-07) and the schedule (due 2026-12-14) "+a+t+".",
      "She has two open tasks: "+first+" and "+second+", both cited from this review "+review+".",
    ]) {
      allVerified(text);
      expect(claims(text)[0],text).toMatchObject({unit:"task",value:2,sourceIds:["task_address","task_tuition"]});
    }
    const dated="There are two open tasks for this household: updating the address, due 2026-12-07 "+a+", and drafting the schedule, due 2026-12-14, high priority "+t+".";
    const grouped="There are two open tasks: the address (due 2026-12-07) and the schedule (due 2026-12-14) "+a+t+".";
    for (const bad of [dated.replace("two open","three open"),dated.replace("12-07","12-14"),dated.replace("high priority","low priority"),
      dated.replace(t,a),dated.replace(t,"[task_other]"),dated.replace("two open tasks","two closed tasks"),
      "There are two open tasks: "+first+" and "+second+", due 2026-12-07.",
      dated.replace("two open tasks","two overdue open tasks"),dated.replace("two open tasks","two high-priority open tasks"),
      "There are two overdue open tasks "+review+".",
      "She has two open tasks: the address, low priority, due 2026-12-07 "+a+", and the schedule, due 2026-12-14 "+t+".",
      "She has two open tasks: the address by 2026-12-08 "+a+" and the schedule by 2026-12-14 "+t+".",
      grouped.replace(a+t,t+a),grouped.replace("(due 2026-12-14)","(due 2026-12-15)"),
      "She has one open task: "+first+".","Bea Lane has two open tasks: "+first+" and "+second+".",
      "She has two open tasks: "+first+" and "+second+", both cited from this review [computed_review_other].",
      "She has two open tasks: "+first+" and "+second+", neither cited from this review "+review+"."]) flagged(bad);
  });

  it("requires both receipts and their own deadlines for tasks that are on this household",()=>{
    const text="Two open tasks are on this household: updating the address, due 2026-12-07 "+a+
      ", and drafting the tuition schedule, due 2026-12-14 "+t+".";
    expect(claims(text)[0]).toMatchObject({status:"verified",value:2,sourceIds:["task_address","task_tuition"]});
    allVerified(text.replace(" are on this household",", already on file"));
    for (const bad of [text.replace("Two","Three"),text.replace(t,a),text.replace(t,"[task_other]"),
      text.replace("12-07","12-14"),text.replace("Two open","Two overdue open"),
      text.replace("drafting","low priority, drafting")]) flagged(bad);
  });

  it("counts tasks by priority only when the records give that priority",()=>{
    const text="There is one high-priority open task, drafting the schedule, due 2026-12-14 "+t+".";
    allVerified(text);
    for (const bad of [text.replace("high-priority","low-priority"),text.replace(t,a),text.replace("one high","two high"),
      text.replace("high-priority","overdue"),text.replace("high-priority","urgent")]) flagged(bad);
  });

  it("verifies a figure inside the exact quoted title of the cited task",()=>{
    const text='There is work on this household: "Draft Kim\'s 2027 tuition schedule ($28k/yr)," due 2026-12-14 '+t+".";
    allVerified(text);
    expect(claims(text)[0]).toMatchObject({value:28000,sourceIds:["task_tuition"]});
    expect(claims(text)[0]!.field).toMatch(/title$/);
    for (const bad of [text.replace("$28k","$29k"),text.replace(t,a),text.replace("Draft Kim's","Draft Lee's"),
      text.replace('"Draft','Draft').replace(',"',","),text.replace("2027","2028")]) flagged(bad);
  });

  it("removes a remark crediting listed tasks to the review and nothing else",()=>{
    const head="She has two open tasks: one to update the address "+a+" and one to draft the schedule "+t;
    const fix=(s:string)=>state.repairMissingCitations(s,question);
    for (const remark of [", both cited from this review "+review,", both cited with the review "+review," — all listed in the review "+review,
      ", both already logged "+review])
      expect(fix("AUM is $1,000 "+review+".\n\n"+head+remark+".")).toBe("AUM is $1,000 "+review+".\n\n"+head+".");
    for (const same of [head+".",head+", both cited from this review [computed_review_other].",
      head.replace("two","three")+", both already logged "+review+".",
      head.replace(a,t)+", both already logged "+review+".",
      head+", both already logged [computed_review_old].",
      head.replace(t,"[task_other]")+", both cited from this review "+review+".",
      head+", both due before the 2026-12-20 next review date "+review+".",
      "AUM is $1,000, cited from this review "+review+".",
      "```\n"+head+", both cited from this review "+review+".\n```"]) expect(fix(same),same).toBe(same);
  });

  it("does not verify tasks or titles from an incomplete review",()=>{
    const partial=turn({open_tasks:tasks,open_tasks_truncated:true});
    expect(partial.claims("She has two open tasks: the address "+a+" and the schedule "+t+".")[0]?.status).not.toBe("verified");
    const text="She has two open tasks: the address "+a+" and the schedule "+t+", both cited from this review ["+partial.id+"].";
    expect(partial.state.repairMissingCitations(text,question)).toBe(text);
  });
});
