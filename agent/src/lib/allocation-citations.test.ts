import { describe, expect, it } from "vitest";
import { citeEducationEstimate, citeReviewEvidence } from "./allocation-citations.js";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";
import { createResultId } from "./result-id.js";
import { TurnReviewTables } from "./review-tables.js";

const family = { household_id:"hh_park", household_name:"Park Family" };
const meeting = { row_id:"note_plan", note_id:"note_plan", meeting_date:"2026-08-14" };
const excerpt = "Jordan starts in September 2028. Tuition and residence will be $12,500 per year.";
const data = {
  ...family, total_aum:10000, weight_basis:"total_aum", drift_unit:"percentage_points",
  accounts:[{ account_id:"acct_park", market_value:10000, as_of_date:"2026-11-30" }],
  allocation:{
    actual:{ equity_value:5200, fixed_income_value:3300, cash_value:1500,
      equity_pct:52, fixed_income_pct:33, cash_pct:15 },
    target:{ equity_pct:70, fixed_income_pct:20, cash_pct:10 },
    drift_pct:{ equity:-18, fixed_income:13, cash:5 },
  },
  recent_meetings:[{ ...meeting, excerpt }],
};
const id = createResultId("review",data);
const review = { ...data, result_id:id };
const context = { evidence:extractEvidence(JSON.stringify(review)), question:"Review the Park Family allocation." };
const table = [
  "| Asset class | Actual | Target | Drift | Source |","|---|---|---|---|---|",
  "| Cash | 15% | 10% | 5 pp | [" + id + "] |",
].join("\n");
const pair = "cash position (15% actual vs. 10% target)";
const comparison = "- The large " + pair + " is likely elevated due to a plan discussed in an August meeting " +
  "to hold tuition ahead of Jordan's 2028 university costs [note_plan].";
const caveat = "- I have not independently verified any contribution/withdrawal dollar amounts tied to that tuition plan " +
  "— the $12,500/year figure comes from the meeting note only and hasn't been confirmed against a ledger transaction.";
const text = [table,comparison,caveat].join("\n");

describe("paired allocation claims", () => {
  const sentence = "Equity is underweight by -18pp against the 70% target, while fixed income (+13pp) and cash (+5pp) " +
    "are both overweight relative to the 20% and 10% targets, respectively [" + id + "].";
  const claims = (s:string) => verifyFinancialClaims(s,context.evidence,context.question);
  it("binds targets to their assets in order, even with another asset in the sentence", () => {
    expect(claims(sentence).slice(-2).map(c=>c.field)).toEqual(["allocation.target.fixed_income_pct","allocation.target.cash_pct"]);
    for (const bad of [sentence.replace("20% and 10%","10% and 20%"),sentence.replace("overweight","underweight"),
      sentence.replace("cash","fixed income"),sentence.replace("+5pp","-5pp")]) {
      expect(claims(bad).slice(-2).every(c=>c.status!=="verified")).toBe(true);
    }
  });

  it("retains the explanatory note and rechecks the table source for both figures", () => {
    const fixed = citeReviewEvidence(text,review,context);
    expect(fixed).toBe(text.replace(pair,pair+" ["+id+"]").replace("note only","note only [note_plan]"));
    const turn = new TurnReviewTables(context.evidence);
    turn.observe("prepare_portfolio_review",JSON.stringify(review),{ client_id:family.household_id });
    expect(turn.repairMissingCitations(text,context.question)).toBe(fixed);
    expect(citeReviewEvidence(fixed,review,context)).toBe(fixed);
    expect(claims(fixed).slice(-3).map(c=>[c.field,c.sourceIds])).toEqual([
      ["allocation.actual.cash_pct",[id]],["allocation.target.cash_pct",[id]],["recent_meetings.0.excerpt",["note_plan"]],
    ]);
  });

  it("requires the same household, review, asset, beneficiary and meeting date", () => {
    for (const draft of [text.replace("15% actual","16% actual"),text.replace("10% target","20% target"),
      text.replace("August","September"),text.replace("2028","2027"),text.replace("Jordan","Taylor"),
      text.replace("cash position","equity position"),text.replace("note_plan","note_other"),
      text.replace(table,""),text.replace(id,"computed_review_unknown"),"hh_other\n"+text]) {
      expect(citeReviewEvidence(draft,review,context)).toBe(draft);
    }
    expect(citeReviewEvidence(text,review,{ ...context, question:"Review a different family." })).toBe(text);
    expect(citeReviewEvidence(text,{ ...review, total_aum:11000 },context)).toBe(text);
  });

  it("does not cite a ledger event, a changed annual amount, or a monthly rate from this note", () => {
    const source = (id:string, body:string) => extractEvidence(JSON.stringify({ row_id:id, snippet:body }));
    for (const [id,body] of [["note_rent","Rent is $12,500/year."], ["note_once","Tuition is $12,500."],
      ["email_plan",excerpt],["txn_cash",excerpt]] as const) {
      const cited = caveat.replace("note only","note only [" + id + "]");
      expect(verifyFinancialClaims(cited,source(id,body))[0]?.status).not.toBe("verified");
    }
    for (const bad of [caveat.replace("not independently ",""),caveat.replace("12,500","12,000"),
      caveat.replace("/year","/month")]) {
      expect(claims(bad.replace("note only","note only [note_plan]"))[0]?.status).not.toBe("verified");
      expect(citeReviewEvidence(text.replace(caveat,bad),review,context)).toContain(bad);
    }
  });

  it("cites a tuition-estimate caveat immediately following the cited meeting sentence without a cash-position lead-in", () => {
    const notePara = "A note on upcoming plans: in an August 2026 meeting, Park discussed funding two years of tuition ahead of daughter Jordan's university start [note_plan]. That is a stated intention, not a reflection of the current allocation shown above, and the $12,500/year tuition estimate comes directly from that note, not from posted transaction activity.";
    const standalone = [table, notePara].join("\n\n");
    const fixed = citeReviewEvidence(standalone, review, context);
    expect(fixed).toContain("from that note [note_plan], not from posted");
    expect(citeReviewEvidence(fixed, review, context)).toBe(fixed);
    expect(claims(fixed).at(-1)).toMatchObject({ status: "verified", field: "recent_meetings.0.excerpt", sourceIds: ["note_plan"] });
    for (const bad of [
      standalone.replace("$12,500", "$12,000"),
      standalone.replace("/year", "/month"),
      standalone.replace("August", "September"),
      standalone.replace("2026", "2025"),
      standalone.replace("Jordan's", "Taylor's"),
      standalone.replace("not from posted", "from posted"),
      standalone.replace(" [note_plan]", ""),
    ]) expect(citeReviewEvidence(bad, review, context), bad).toBe(bad);
  });
});

const profile = { row_id:family.household_id, household_name:family.household_name,
  recent_meetings:[{ ...meeting, preview:excerpt }] };
const note = { ...family, kind:"meeting_note", doc_id:"note_plan", row_id:"note_plan", citation:"[note_plan]",
  date:meeting.meeting_date, snippet:excerpt };
const email = { ...family, kind:"email", doc_id:"email_plan", row_id:"email_plan", citation:"[email_plan]",
  date:"2026-08-16", snippet:"Jordan's tuition plus residence is $12,500/year starting September 2028." };
const education = {
  evidence:extractEvidence(JSON.stringify(profile),extractEvidence(JSON.stringify([note,email]))),
  question:"Draft an email to Park Family about Jordan's September 2028 tuition plan.",
};
const summary = "- Jordan's September 2028 tuition plan: $12,500/year estimated tuition and residence for four years, " +
  "per the 2026-08-14 call [note_plan] and the confirmation email [email_plan].";
const estimate = "Note: the $12,500/year figure is a client-stated planning estimate from the meeting and email, not a posted ledger transaction.";
const draft = summary + "\n" + estimate;

describe("education estimates", () => {
  it("keeps a profile date separate from a confirmed annual estimate in a pending draft",()=>{
    const name="Bo & Ari Park", member={full_name:"Bo Park"};
    const request="Draft an email to Bo & Ari Park about Jordan's September 2028 tuition plan.";
    const line="I drafted a follow-up about Jordan's tuition plan from the call [note_plan] and confirming email [email_plan]. "+
      "The draft recaps the $12,500/year estimate, and invites them to schedule a meeting ahead of their next review on 2026-12-21 [hh_park].";
    const proposal={proposalId:"prop_letter",kind:"draft_follow_up",status:"pending",householdId:"hh_park",
      householdName:name,sources:["hh_park","note_plan","email_plan"],after:{body:excerpt}};
    function run(text=line,change={},members=[member],lookup="Bo Park",source=excerpt) {
      const evidence=new Map<string,Set<number>>(), turn=new TurnReviewTables(evidence);
      const observe=(tool:string,record:unknown,input:unknown)=>{
        const content=JSON.stringify(record);
        extractEvidence(content,evidence,{name:tool,input});turn.observe(tool,content,input);
      };
      observe("search_notes",[{...note,household_name:name,snippet:source},{...email,household_name:name}],{client_id:lookup});
      observe("get_client_profile",{...profile,household_name:name,household:{...family,household_name:name,next_review_date:"2026-12-21"},
        members,accounts:[],recent_meetings:[{...meeting,preview:source}]},{client_id:lookup});
      observe("draft_follow_up",{proposal_id:"prop_letter",status:"pending",proposal:{...proposal,...change}},{client_id:"hh_park"});
      return turn.repairMissingCitations(text,request);
    }
    const fixed=line.replace("/year","/year [note_plan] [email_plan]");
    expect(run()).toBe(fixed);
    expect(run(fixed)).toBe(fixed);
    for(const bad of [line.replace("12-21","12-22"),line.replace("12,500","12,501"),line.replace("Jordan","Drew"),
      line.replace("note_plan","note_other"),line.replace("hh_park","hh_other"),line.replace("estimate","estimate already paid")])
      expect(run(bad),bad).toBe(bad);
    for(const change of [{after:{body:excerpt.replace("year","month")}},{sources:["hh_park"]},{status:"approved"},
      {householdId:"hh_other"}]) expect(run(line,change)).toBe(line);
    expect(run(line,{},[member,member])).toBe(line);
    expect(run(line,{},[member],"Jo Park")).toBe(line);
    const undated=line.split("estimate,")[0]!.trimEnd()+" four-year estimate, and invites them to a review.";
    const source=excerpt.replace("per year.","per year for four years.");
    const fromSurname=(text:string,lookup="Park",body=source)=>run(text,{after:{body}},[member],lookup,source);
    const cited=undated.replace("/year","/year [note_plan] [email_plan]");
    expect(fromSurname(undated)).toBe(cited);
    expect(fromSurname(cited)).toBe(cited);
    expect(fromSurname(undated,"Other")).toBe(undated);
    expect(fromSurname(undated,"Park",excerpt)).toBe(undated);
    for(const bad of [undated.replace("four-year","five-year"),undated.replace("12,500","12,510"),
      undated.replace("year estimate","year estimate already paid"),undated.replace("Jordan","Sam")])
      expect(fromSurname(bad),bad).toBe(bad);
  });

  it("repeats both sources after the annual rate when a surname search resolves to one confirmed family",()=>{
    const name="Bo & Ari Park", client={client_id:family.household_id};
    const request="Draft an email to Bo & Ari Park about Jordan's September 2028 tuition plan.";
    const line="I've drafted a recap of Jordan's tuition plan. It draws on the education call [note_plan] and the confirming email from Bo [email_plan], where the $12,500/year estimate for four years starting September 2028 was discussed.";
    const preview=excerpt.replace("per year.","per year for four years.");
    function fix(text:string,search="Park",extra={}) {
      const evidence=new Map<string,Set<number>>(), turn=new TurnReviewTables(evidence);
      const observe=(tool:string,record:unknown,input:unknown)=>{
        const content=JSON.stringify(record);
        extractEvidence(content,evidence,{name:tool,input});turn.observe(tool,content,input);
      };
      observe("search_notes",[{...note,household_name:name,snippet:preview},{...email,household_name:name,...extra}],{client_id:search});
      observe("get_client_profile",{...profile,household_name:name,household:{...family,household_name:name},
        recent_meetings:[{...meeting,preview}],accounts:[]},client);
      observe("draft_follow_up",{proposal_id:"prop_letter",status:"pending",proposal:{proposalId:"prop_letter",status:"pending",
        kind:"draft_follow_up",householdId:family.household_id,householdName:name}},client);
      return turn.repairMissingCitations(text,request);
    }
    const fixed=line.replace("/year","/year [note_plan] [email_plan]");
    expect(fix(line)).toBe(fixed);
    expect(fix(fixed)).toBe(fixed);
    for(const bad of [line.replace("four","six"),line.replace("2028","2029"),line.replace("Jordan","Sam"),
      line.replace("Bo","Sam"),line.replace("12,500","11,500"),line.replace("/year","/month")]) expect(fix(bad),bad).toBe(bad);
    expect(fix(line,"Other")).toBe(line);
    for(const change of [{household_id:"hh_other"},{truncated:true},{snippet:email.snippet.replace("12,500","10,000")}])
      expect(fix(line,"Park",change)).toBe(line);
  });

  it("requires a pending draft receipt for exactly the same client and invalidates stale lookups", () => {
    const client = { client_id:profile.row_id };
    const receipt = { proposal_id:"prop_email", status:"pending", proposal:{
      proposalId:"prop_email", status:"pending", kind:"draft_follow_up",
      householdId:profile.row_id, householdName:profile.household_name,
    } };
    function run(result:unknown, refresh=false, lookup=client) {
      const evidence = new Map<string,Set<number>>();
      const turn = new TurnReviewTables(evidence);
      function observe(name:string, record:unknown, input:unknown) {
        const content = JSON.stringify(record);
        extractEvidence(content,evidence,{name,input});
        turn.observe(name,content,input);
      }
      observe("search_notes",[note,email],{ query:"tuition", limit:5 });
      observe("get_client_profile",{ ...profile, household:family, accounts:[] },lookup);
      if (result) observe("draft_follow_up",result,client);
      if (refresh) turn.observe("get_client_profile","",client);
      return turn.repairMissingCitations(draft,education.question);
    }
    expect(run(receipt)).toBe(draft.replace("meeting and email,","meeting and email [note_plan] [email_plan],"));
    expect(run(receipt,true)).toBe(draft);
    expect(run(receipt,false,{ client_id:"hh_other" })).not.toContain("[note_plan] [email_plan]");
    for (const bad of [undefined,{}, { ...receipt, proposal_id:"prop_other" },{ ...receipt, status:"approved" },
      { ...receipt, proposal:{ ...receipt.proposal, householdId:"hh_other" } }]) {
      // Without the receipt, only the plain repeat of a verified amount is cited.
      const text = run(bad);
      expect(text).not.toContain("[note_plan] [email_plan]");
      expect(text.replace(/(the \$12,500\/year) \[(?:note|email)_plan\]/,"$1")).toBe(draft);
    }
  });

  it("reuses both confirmed records for the repeated annual figure", () => {
    const fixed = citeEducationEstimate(draft,profile,[note,email],education);
    expect(fixed).toBe(draft.replace("meeting and email,","meeting and email [note_plan] [email_plan],"));
    expect(citeEducationEstimate(fixed,profile,[note,email],education)).toBe(fixed);
    expect(verifyFinancialClaims(fixed,education.evidence,education.question).map(c=>c.status)).toEqual(["verified","verified"]);
  });

  it("rejects conflicting documentation, missing confirmation and invalid repeats", () => {
    for (const docs of [[note], [note,email,note], [note,{ ...email, household_id:"hh_other" }],
      [note,{ ...email, date:"2026-08-13" }], [{ ...note, date:"2026-08-16" },email],
      [note,{ ...email, truncated:true }], [{ ...note, partial_result:true },email],
      [note,{ ...email, snippet:email.snippet.replace("Jordan","Taylor") }],
      [note,{ ...email, snippet:email.snippet.replace("2028","2029") }],
      [note,{ ...email, snippet:email.snippet.replace("12,500","12,000") }],
      [note,{ ...email, snippet:email.snippet.replace("$12,500","USD $12,500") }],
      [note,{ ...email, snippet:email.snippet.replace("/year","/month") }],
      [note,{ ...email, snippet:email.snippet.replace("tuition","mortgage") }]]) {
      expect(citeEducationEstimate(draft,profile,docs,education)).toBe(draft);
    }
    for (const changed of [estimate,draft.replace("2026-08-14","2026-08-15"),draft.replace("[email_plan]",""),
      draft.replace("Jordan","Taylor"),draft.replace("2028","2029"),
      draft.replace("12,500/year figure","13,500/year figure"),draft.replace("not a posted","a posted")]) {
      expect(citeEducationEstimate(changed,profile,[note,email],education)).toBe(changed);
    }
  });
});
