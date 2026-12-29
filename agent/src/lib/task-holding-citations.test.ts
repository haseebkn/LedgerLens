import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims, type Evidence } from "./grounding.js";
import { TurnReviewTables } from "./review-tables.js";
import { createResultId } from "./result-id.js";

const owner="Ari Park", client="hh_park", proposalId="prop_pending_01";
const request="Review Ari Park's portfolio and propose a task for the next meeting.";
const title="Discuss CPX concentration (24.5% of total AUM, $2,450 market value) with Ari Park at next review meeting";
const holding={symbol:"CPX",market_value:2450,cost_basis:2300,weight_pct:24.5,unrealized_gain:150};
const note="note_park", terms={priority:"medium",due_date:"2026-10-10"};

function setup(opts:{
  review?:boolean; duplicate?:boolean; other?:boolean; extra?:boolean; draft?:string;
  id?:string; question?:string; pending?:boolean; retries?:boolean; inputTitle?:string;
  partial?:boolean; inconsistent?:boolean; shares?:number;
  sourced?:boolean; inputNote?:string; proposalNote?:string; reviewNote?:string; currency?:string;
  scheduled?:boolean;
}={}) {
  const evidence:Evidence=new Map(), turn=new TurnReviewTables(evidence);
  function observe(name:string,record:unknown,input:Record<string,unknown>) {
    const content=JSON.stringify(record);
    extractEvidence(content,evidence,{name,input});
    turn.observe(name,content,input);
  }
  const position=opts.shares===undefined ? holding : {...holding,shares:opts.shares};
  const portfolio={
    household_id:client, household_name:owner, total_aum:opts.inconsistent?5000:10000, holdings_truncated:!!opts.partial,
    ...(opts.scheduled && {next_review_date:terms.due_date}),
    weight_basis:"total_aum", drift_unit:"percentage_points",
    accounts:[{account_id:"acct_park",row_id:"acct_park",account_type:"RRSP",
      custodian:"West",as_of_date:"2026-10-01",market_value:10000,cash_balance:0}],
    holdings:opts.duplicate?[position,position]:[position],
    ...(opts.currency && {currency:opts.currency}),
    ...(opts.sourced && {recent_meetings:[{
      row_id:opts.reviewNote??note,note_id:opts.reviewNote??note,meeting_date:"2026-09-30",
    }]}),
    allocation:{actual:{equity_pct:100,equity_value:10000,cash_pct:0,cash_value:0,fixed_income_pct:0,fixed_income_value:0}},
  };
  const reviewId=createResultId("review",portfolio);
  if (opts.review!==false) observe("prepare_portfolio_review",{result_id:reviewId,...portfolio},{client_id:owner});
  if (opts.retries) turn.observe("create_task","");
  if (opts.extra) observe("prepare_portfolio_review",{result_id:reviewId,...portfolio},{client_id:owner});
  const task=opts.draft??title, status=opts.pending===false?"approved":"pending";
  const scheduled=opts.scheduled ? {...terms,sources:[client]} : {};
  observe("create_task",{
    proposal_id:proposalId,status,
    proposal:{kind:"create_task",proposalId,status,householdId:opts.other?"hh_unrelated":client,
      householdName:owner,...scheduled,after:{title:task,...((opts.scheduled || opts.sourced) && terms)},
      ...(opts.sourced && {sources:[opts.proposalNote??note]})},
  },{title:opts.inputTitle??task,client_id:owner,...scheduled,...(opts.sourced && {...terms,sources:[opts.inputNote??note]})});
  const answer=opts.sourced
    ? 'Task proposal created (pending your approval): **'+(opts.id??proposalId)+'** — "'+task+'," medium priority, '+
      'due 2026-10-10, sourced from the 2026-09-30 pre-review check-in where Ari asked to check CPX weight ['+note+']. '+
      'The 24.5% weight and $2,450 market value come from the current portfolio review ['+reviewId+'].'
    : 'A pending task proposal has been created ['+(opts.id??proposalId)+']: "'+task+'," due tomorrow.';
  const question=opts.question??request;
  return {
    answer,reviewId,
    repair:(s=answer)=>turn.repairMissingCitations(s,question),
    claims:(s=answer)=>verifyFinancialClaims(s,evidence,question),
  };
}

describe("independent review evidence for a proposed task",()=>{
  it("separates the holding from a verified pending task without changing its saved terms",()=>{
    const draft=title+" ("+terms.due_date+")";
    const {reviewId,repair,claims}=setup({scheduled:true,draft});
    const text='I\'ve created a task proposal titled "'+draft+'" ['+reviewId+'], due 2026-10-10 at medium priority.\n\nProposal '+proposalId+' is pending your approval.';
    const fixed=repair(text);
    expect(fixed).toBe("CPX concentration (24.5% of total AUM, $2,450 market value) ["+reviewId+"].\n\n"+
      "Pending task proposal ["+proposalId+"]: Discuss CPX concentration with Ari Park at next review meeting (2026-10-10), due 2026-10-10 at medium priority.\n\n"+
      "It is pending your approval.");
    expect(claims(fixed).map(c=>c.sourceIds)).toEqual([[reviewId],[reviewId]]);
    expect(repair(fixed)).toBe(fixed);
    for(const bad of [text+" See [prop_other].",text.replace("CPX","XYZ"),text.replace("medium","high"),text.replace("10-10","10-11"),
      text.replace(proposalId,"prop_other"),text.replace("pending your approval","approved"),text.replace(reviewId,"computed_review_other")])
      expect(repair(bad)).toBe(bad);
    for(const options of [{pending:false},{other:true},{inputTitle:"Edited"},{question:request+" Quote the title verbatim."}])
      expect(setup({scheduled:true,draft,...options}).repair(text)).toBe(text);
  });
  it("keeps the source note and task terms separate from the two independently verified holding figures",()=>{
    const {answer,repair,reviewId,claims}=setup({sourced:true,retries:true,currency:"CAD",draft:title.replace("review meeting","meeting")});
    const before=claims();
    expect(before.map(c=>c.status)).toEqual(["insufficient_evidence","insufficient_evidence","verified","insufficient_evidence"]);
    const fixed=repair();
    expect(fixed).toBe(answer.replace(proposalId,"["+proposalId+"]").replace(',"','," (holding figures from ['+reviewId+'])')
      .replace("market value come","market value for CPX come"));
    expect(repair(fixed)).toBe(fixed);
    const after=claims(fixed);
    expect(after.map(c=>c.figure)).toEqual(before.map(c=>c.figure));
    expect(after.map(c=>[c.status,c.field,c.sourceIds,c.currency])).toEqual(Array(2).fill([
      ["verified","holdings.0.weight_pct",[reviewId],undefined],["verified","holdings.0.market_value",[reviewId],"CAD"],
    ]).flat());
  });
  it("supports a pending receipt without a restatement or with equivalent source wording",()=>{
    const {answer,repair,reviewId,claims}=setup({sourced:true});
    const pending=answer.replace("Task proposal created (pending your approval)","Pending task proposal")
      .replace("sourced from","based on").replace("come from the current","are from the");
    for (const variant of [pending,pending.slice(0,pending.indexOf(" The "))]) {
      const fixed=repair(variant);
      expect(fixed).toContain('," (holding figures from ['+reviewId+'])');
      expect(claims(fixed).every(c=>c.status==="verified" && c.sourceIds[0]===reviewId)).toBe(true);
    }
  });
  it.each([
    {inputNote:"note_other"},{proposalNote:"note_other"},{reviewNote:"note_other"},
    {other:true},{pending:false},{extra:true},{id:"prop_other"},{inputTitle:"Edited"},
    {draft:title.replace("24.5%","25%")},{draft:title.replace("$2,450","$2,460")},
  ])("requires consistent task and note provenance %o",options=>{
    const {answer,repair}=setup({sourced:true,...options});
    expect(repair()).toBe(answer);
  });
  it("declines altered task terms and does not overwrite a conflicting or differently scoped restatement",()=>{
    const {answer,repair,reviewId,claims}=setup({sourced:true});
    for (const altered of [answer.replace("medium","high"),answer.replace("10-10","10-11"),
      answer.replace("09-30","09-29"),answer.replace(note,"note_other"),answer.replace("$2,450","USD $2,450")])
      expect(repair(altered)).toBe(altered);
    for (const changed of ["$2,451 market","USD $2,450 market","$2,450 overall portfolio market"]) {
      const altered=answer.replace("and $2,450 market","and "+changed);
      const fixed=repair(altered);
      expect(fixed).toContain(changed+" value come from the current portfolio review ["+reviewId+"]");
      expect(claims(fixed).slice(-2)).toEqual(claims(altered).slice(-2));
    }
  });
  it.each([false,true])("preserves the proposal citation and corroborates both figures (retry %s)",retries=>{
    const {answer,repair,reviewId,claims}=setup({retries});
    expect(claims().every(c=>c.status!=="verified")).toBe(true);
    const fixed=repair();
    expect(fixed).toBe(answer.replace(',"','," (holding figures from ['+reviewId+'])'));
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

  it("corroborates an em-dash quoted task title without 'market value' suffix at next portfolio review",()=>{
    const compact = "Discuss CPX concentration (24.5% of total AUM, $2,450) with Ari Park at next portfolio review";
    const {repair,reviewId,claims} = setup({draft:compact,retries:true});
    const draft = 'A task proposal has been created, pending your approval: [' + proposalId + '] — "' + compact + '," medium priority, due 2026-10-10.';
    const fixed = repair(draft);
    expect(fixed).toBe(draft.replace(',"', '," (holding figures from [' + reviewId + '])'));
    expect(repair(fixed)).toBe(fixed);
    expect(claims(fixed).map(c => [c.status, c.field, c.sourceIds])).toEqual([
      ["verified", "holdings.0.weight_pct", [reviewId]],
      ["verified", "holdings.0.market_value", [reviewId]],
    ]);
    for (const bad of [
      draft.replace("24.5%", "24.6%"),
      draft.replace("$2,450", "$2,451"),
      draft.replace("CPX", "XYZ"),
    ]) expect(repair(bad), bad).toBe(bad);
  });

  const withShares=title.replace("(24.5%","(1,250 shares, 24.5%");
  it("checks a share count in the quoted title and accepts an unbracketed pending receipt",()=>{
    const {repair,reviewId,claims}=setup({draft:withShares,shares:1250});
    for (const draft of [
      'A task proposal has been created and is pending your approval: '+proposalId+' — "'+withShares+'," priority medium.',
      'Pending task proposal: '+proposalId+' — "'+withShares+'" (medium priority).',
      'A pending task proposal has been created ['+proposalId+']: "'+withShares+'."',
    ]) {
      const fixed=repair(draft);
      expect(fixed,draft).toContain('" (holding figures from ['+reviewId+'])');
      expect(repair(fixed)).toBe(fixed);
      expect(claims(fixed).map(c=>[c.status,c.field,c.sourceIds])).toEqual(
        ["shares","weight_pct","market_value"].map(f=>["verified","holdings.0."+f,[reviewId]]));
    }
  });
  it("declines a wrong share count, another receipt or a task no longer pending",()=>{
    const draft='A task proposal has been created and is pending your approval: '+proposalId+' — "'+withShares+'," priority medium.';
    expect(setup({draft:withShares,shares:1251}).repair(draft)).toBe(draft);
    expect(setup({draft:withShares}).repair(draft)).toBe(draft);
    const {repair}=setup({draft:withShares,shares:1250});
    for (const bad of [draft.replace("1,250","1,260"),draft.replace("24.5%","24.6%"),draft.replace("CPX","XYZ"),
      draft.replace(proposalId,"prop_other"),draft.replace("is pending your approval","was approved"),
      draft.replace("is pending","is no longer pending")]) expect(repair(bad),bad).toBe(bad);
  });
});
