import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";
import { createResultId } from "./result-id.js";
import { TurnReviewTables } from "./review-tables.js";

const household = { household_id: "hh_park", household_name: "Ari Park" };
const excerpt = "Advisor: How did the transfer go?\nAri Park: Also, I put $900 across my RRSP and TFSA in May. Let's check it.";
const note = { row_id: "note_meeting", meeting_date: "2026-06-10", excerpt };
const review = { ...household, result_id: "computed_review_park", recent_meetings: [note] };
const first = { row_id: "txn_a", account_type: "RRSP", txn_type: "contribution", amount: 650, txn_date: "2026-05-03" };
const second = { ...first, row_id: "txn_b", account_type: "TFSA", amount: 250, txn_date: "2026-05-21" };
const ledger = {
  ...household, result_id: "computed_activity_may",
  period: { start: "2026-05-01", end: "2026-06-01", end_inclusive: false },
  transactions: [second, { ...first, row_id: "txn_buy", txn_type: "buy", symbol:"KLM", amount: -100 }, first],
  totals: { contributions: 900, withdrawals: 0, net_flows: 900, contribution_count: 2, transaction_count: 3 },
};
const header = "- 2026-06-10 Check-In: Ari confirmed a change of address [note_meeting]. ";
const recap = "She also mentioned contributing $900 across her RRSP and TFSA in May — confirmed in the ledger as $650 RRSP [txn_a] and $250 TFSA [txn_b], totaling $900 for May [computed_activity_may].";
const line = header + recap;
const split = header + "She also mentioned contributing to her RRSP and TFSA in May — the ledger confirms $900 in contributions that month, split as a $650 RRSP contribution and a $250 TFSA contribution [computed_activity_may].";
const verify = (answer = line, activity: object = ledger, meeting: object = review, replace?: object) => {
  const evidence = extractEvidence(JSON.stringify(activity), extractEvidence(JSON.stringify(meeting)));
  if (replace) extractEvidence(JSON.stringify(replace), evidence);
  return verifyFinancialClaims(answer, evidence);
};

describe("dated receipts and a quoted contribution", () => {
  it("checks the calendar month and every leg under a shared ledger citation",()=>{
    const line="The ledger confirms $900 in May contributions — $650 to RRSP and $250 to TFSA [computed_activity_may].";
    expect(verify(line).map(c=>c.status)).toEqual(["verified","verified","verified"]);
    for(const bad of [line.replace("May","July"),line.replace("May","May 2024"),line.replace("$900","$901"),
      line.replace("TFSA","RRSP"),line.replace("$650","$250")]) expect(verify(bad).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(verify(line,{...ledger,truncated:true}).some(c=>c.status!=="verified")).toBe(true);
  });

  it("keeps the cash sign and scope of a separate security purchase",()=>{
    const separate="May included a $250 TFSA contribution [computed_activity_may] (a separate $100 KLM purchase in May was an investment trade, not a withdrawal [computed_activity_may]).";
    expect(verify(separate).at(-1)).toMatchObject({status:"verified",value:-100,field:"transactions.1.amount"});
    for(const bad of [separate.replace("KLM","XYZ"),separate.replace("in May","in June"),separate.replace("in May","in the TFSA"),
      separate.replace("$100","+$100"),separate.replace("$100","$250")])
      expect(verify(bad).at(-1)?.status,bad).not.toBe("verified");
    const line="May's figure reflects contributions only — there was a separate $100 KLM purchase in the RRSP that is a trade, not a withdrawal [txn_buy].";
    expect(verify(line)).toMatchObject([{value:-100,status:"verified",sourceIds:["txn_buy"]}]);
    for(const bad of [line.replace("KLM","ABC"),line.replace("May","July"),line.replace("RRSP","TFSA"),
      line.replace("$100","+$100"),line.replace("txn_buy","txn_a")]) expect(verify(bad)[0]?.status,bad).not.toBe("verified");
  });

  const question = "Prepare a portfolio review for Ari Park.";
  const transactions = ledger.transactions.map(t => ({ ...t, transaction_id:t.row_id }));
  const summary = 'Regarding the May contribution Ari mentioned at the pre-review check-in — ' +
    '"I put $900 across my RRSP and TFSA in May" [note_meeting] — the ledger confirms $900 in contributions during May 2026: ';
  const parts = "a $650 RRSP contribution on 2026-05-03 [txn_a] and a $250 TFSA contribution on 2026-05-21 [txn_b].";
  const purchase = "Separately, the RRSP account also shows a $100 KLM purchase on 2026-05-03 [txn_buy], which is a trade rather than a contribution.";
  const text = summary + parts + " " + purchase;
  const swapped = text.replace("txn_b]", "txn_buy]").replace("05-03 [txn_buy]", "05-03 [txn_b]");
  function turn(change:object={}, source:object=review) {
    const {result_id,...payload}={...ledger,transactions,...change};
    const id=createResultId("activity",payload);
    const raw=JSON.stringify({...payload,result_id:id});
    const evidence=extractEvidence(JSON.stringify(source));
    extractEvidence(raw,evidence);
    const state=new TurnReviewTables(evidence);
    state.observe("get_client_activity",raw);
    const fixed=text.replace("] —","] ["+id+"] —").replace("2026:","2026 ["+id+"]:");
    return {state,id,fixed,fix:(s:string,q=question)=>state.repairMissingCitations(s,q),
      claims:(s:string)=>verifyFinancialClaims(s,evidence,question)};
  }

  it("reassigns only the two exchanged receipts and adds the statement to both totals",()=>{
    const {id,fixed,fix,claims}=turn();
    expect(claims(swapped).some(c=>c.status!=="verified")).toBe(true);
    expect(fix(swapped)).toBe(fixed);
    expect(fix(text)).toBe(fixed);
    expect(fix(fixed)).toBe(fixed);
    expect(claims(fixed).map(c=>[c.status,c.value,c.sourceIds])).toEqual([
      ["verified",900,[id]],["verified",900,[id]],["verified",650,["txn_a"]],
      ["verified",250,["txn_b"]],["verified",-100,["txn_buy"]],
    ]);
    const ordered=turn({transactions:[...transactions].reverse()});
    expect(ordered.fix(swapped)).toBe(ordered.fixed);
    const variant=swapped.replace("Regarding the May contribution Ari mentioned at the pre-review check-in — ","")
      .replace("the ledger confirms","the transaction ledger shows");
    expect(fix(variant)).toBe(fixed.slice(fixed.indexOf('"')).replace("the ledger confirms","the transaction ledger shows"));
  });

  it("does not certify the wrong receipts even if the totals each have a valid citation",()=>{
    const {fixed,claims}=turn();
    for (const bad of [fixed.replace("05-21 [txn_b]","05-21 [txn_buy]"),fixed.replace("05-21","05-20"),
      fixed.replace("KLM","XYZ"),fixed.replace("txn_buy","txn_b"),fixed.replace("Ari mentioned","Bea mentioned"),
      fixed.replace("note_meeting","note_other"),fixed.replace("I put","I contributed"),
      fixed.replace("in May","in April"),fixed.replace("during May","during June"),fixed.replace("May 2026","May 2025"),
      fixed.replace("$900","$901"),fixed.replace("confirms $900","confirms $800"),fixed.replace("$650","$660")])
      expect(claims(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("leaves unmatched, repeated, conflicting and invented citations untouched",()=>{
    const {fix}=turn();
    for(const bad of [swapped.replace("KLM","ABC"),swapped.replace("purchase","sale"),swapped.replace("$100","$101"),
      swapped.replace("RRSP account","TFSA account"),swapped.replace("05-21","05-20"),swapped.replace("txn_b]","txn_a]"),
      swapped.replace("txn_a","txn_other"),swapped.replace("TFSA contribution","RRSP contribution"),
      swapped.replace("$250","$251"),swapped.replace("$250","USD $250"),swapped.replace("confirms","does not confirm"),
      swapped.replace("Ari mentioned","Bea mentioned"),swapped.replace("note_meeting","note_missing"),
      swapped.replace("I put","I deposited"),swapped.replace("May contribution","June contribution"),
      swapped.replace("confirms $900","confirms $950"),swapped.replace("I put $900","I put $950"),
      swapped.replace("during May","during April"),swapped+" "+purchase,"~~~\n"+swapped+"\n~~~"])
      expect(fix(bad),bad).toBe(bad);
    expect(fix(swapped,"Prepare a portfolio review for Bea Lane.")).toBe(swapped);
  });

  it("only exchanges standalone postings when both statements affirm that they occurred",()=>{
    const {fix,claims}=turn();
    const deposit="A $250 TFSA contribution on 2026-05-21 [txn_buy]. ";
    const buy="A $100 KLM purchase in the RRSP on 2026-05-03 [txn_b].";
    const pair=deposit+buy;
    const fixed=deposit.replace("txn_buy","txn_b")+buy.replace("txn_b","txn_buy");
    expect(fix(pair)).toBe(fixed);
    expect(claims(fixed).map(c=>c.sourceIds)).toEqual([["txn_b"],["txn_buy"]]);
    for(const s of ["She did not make "+pair, "If she made "+pair, "An approximate "+pair.slice(2),
      pair.replace("].","] did not post."),pair.replace("].","] was declined."),
      pair.replace("].","] is pending."),pair.replace("].","] in the RRSP."),
      pair.replace("].","] for another client."),pair.replace("].","] has not been confirmed."),
      pair.replace("in the RRSP","in the TFSA"),pair.replace("KLM","XYZ"),pair.replace("$100","$101")])
      expect(fix(s),s).toBe(s);
  });

  it("does not change an unrelated claim or use a stale or ambiguous statement",()=>{
    const {fix,fixed,state}=turn();
    const other="There was also a $12 withdrawal.\n";
    expect(fix(other+swapped)).toBe(other+fixed);
    const wrong={...household, household_id:"hh_other", household_name:"Bea Lane"};
    state.observe("get_client_profile",JSON.stringify({...wrong,row_id:wrong.household_id,household:wrong,accounts:[]}));
    expect(fix(swapped)).toBe(swapped);
    const additional=turn();
    additional.state.observe("get_client_activity",JSON.stringify(ledger));
    expect(additional.fix(swapped)).toBe(swapped);
  });

  it("requires complete, unambiguous, current evidence and the client's own quotation",()=>{
    const duplicate={...transactions[1]!,row_id:"txn_extra",transaction_id:"txn_extra"};
    for (const change of [{transactions_truncated:true},{partial_result:true},{has_more:true},{error:true},
      {transactions:[...transactions,duplicate],totals:{...ledger.totals,transaction_count:4}},
      {transactions:transactions.map(t=>({...t,transaction_id:"txn_other"}))},
      {totals:{...ledger.totals,contributions:901}},{totals:{...ledger.totals,transaction_count:4}}])
      expect(turn(change).fix(swapped)).toBe(swapped);
    for (const source of [{...review,household_id:"hh_other"},{...review,recent_meetings:[]},
      {...review,recent_meetings:[{...note,meeting_date:"2026-05-12"}]},
      {...review,recent_meetings:[{...note,excerpt:excerpt.replace("Ari Park","Advisor")}]}])
      expect(turn({},source).fix(swapped)).toBe(swapped);
    const {state,fix}=turn();
    state.observe("get_client_activity","");
    expect(fix(swapped)).toBe(swapped);
  });
});

describe("reported contributions reconciled with itemized ledger activity", () => {
  const question="Prepare a portfolio review for Ari Park.";
  function fixture(change:object={}) {
    const {result_id,...payload}={...ledger,...change};
    const id=createResultId("activity",payload);
    const raw=JSON.stringify({...payload,result_id:id});
    const evidence=extractEvidence(raw);
    const state=new TurnReviewTables(evidence);
    state.observe("get_client_activity",raw);
    return {id,state,fix:(s:string,q=question)=>state.repairMissingCitations(s,q),verify:(s:string)=>verifyFinancialClaims(s,evidence)};
  }

  it("keeps an independently cited purchase separate from the preceding contributions",()=>{
    const text="- May: TFSA contribution of $250 on 2026-05-21 [txn_b], RRSP contribution of $650 on 2026-05-03 [txn_a], and a $100 KLM buy on 2026-05-03 in the RRSP (not a cash flow, excluded from net) [txn_buy].";
    expect(verify(text).map(c=>[c.status,c.value,c.sourceIds[0]])).toEqual([
      ["verified",250,"txn_b"],["verified",650,"txn_a"],["verified",-100,"txn_buy"]]);
    const unidentified={...ledger,transactions:ledger.transactions.map(t=>({...t,symbol:undefined}))};
    expect(verify(text,unidentified).at(-1)?.status).not.toBe("verified");
    for(const bad of [text.replace("$100","+$100"),text.replace("$100","$101"),text.replace("KLM","XYZ"),
      text.replace("buy on","sale on"),text.replace("buy on 2026-05-03","buy on 2026-05-04"),
      text.replace("the RRSP","the TFSA"),text.replace("txn_buy","txn_a")])
      expect(verify(bad).at(-1)?.status,bad).not.toBe("verified");
  });

  it("resolves grouped posting IDs by date and account and separately proves the monthly total",()=>{
    const text="The May contribution total of $900 is confirmed in the ledger — $650 to RRSP on 2026-05-03 and $250 to TFSA on 2026-05-21 [txn_b][txn_a]";
    const trade=", alongside a $100 KLM purchase in the RRSP on 2026-05-03 [txn_buy].";
    const {id,fix,verify:claims}=fixture();
    expect(claims(text+trade).map(c=>c.reason)).toEqual(["uncited","matched","matched","matched"]);
    for (const s of [text+trade,text+".",text.replace("[txn_b][txn_a]","[txn_a] [txn_b]")+trade]) {
      const fixed=s.replace("$900","$900 ["+id+"]");
      expect(fix(s)).toBe(fixed);
      expect(fix(fixed)).toBe(fixed);
      expect(claims(fixed).map(c=>c.sourceIds)).toEqual([[id],["txn_a"],["txn_b"],["txn_buy"]].slice(0,s.includes("KLM")?4:3));
    }
    expect(fix(text+trade,"Prepare a portfolio review for Bea Lane.")).toBe(text+trade);
    for(const bad of [text.replace("May","April"),text.replace("$900","$650"),text.replace("$900","USD $900"),
      text.replace("$250","$251"),text.replace("txn_a","txn_b"),text.replace("txn_b","txn_buy"),
      text.replace("TFSA","RRSP"),text.replace("05-21","05-03"),text.replace("05-03","05-21"),
      text+trade.replace("$100","$101"),text+trade.replace("txn_buy","txn_b")]) expect(fix(bad),bad).toBe(bad);
    for(const change of [{truncated:true},{has_more:true},{totals:{...ledger.totals,transaction_count:4}},
      {transactions:ledger.transactions.slice(1)}]) expect(fixture(change).fix(text)).toBe(text);
    expect(verify(text.replace("$900","$900 [computed_activity_may]"),ledger,review,
      {...ledger,household_id:"hh_other",result_id:"computed_activity_other"})[0]?.status).not.toBe("verified");
  });

  it("cites an uncited total only when both individually cited postings reconcile to the exact month",()=>{
    const summary="Her May RRSP/TFSA contributions totaled $900 ($650 RRSP [txn_a] + $250 TFSA [txn_b]), confirmed against the ledger.";
    const f=fixture();
    expect(f.verify(summary).map(c=>c.reason)).toEqual(["uncited","matched","matched"]);
    const fixed=summary.replace("$900","$900 ["+f.id+"]");
    expect(f.fix(summary)).toBe(fixed);
    expect(f.fix(fixed)).toBe(fixed);
    expect(f.verify(fixed).map(c=>[c.status,c.field,c.sourceIds[0]])).toEqual([
      ["verified","totals.contributions",f.id],["verified","transactions.2.amount","txn_a"],["verified","transactions.0.amount","txn_b"]]);
    const swapped=summary.replace("$650 RRSP [txn_a] + $250 TFSA [txn_b]","$250 TFSA [txn_b] + $650 RRSP [txn_a]");
    expect(f.fix(swapped)).toContain("$900 ["+f.id+"]");
    expect(f.fix(summary,"Prepare a portfolio review for Bea Lane.")).toBe(summary);
    for(const bad of [summary.replace("May","April"),summary.replace("May","May 2025"),
      summary.replace("RRSP/TFSA","RRSP/RRIF"),summary.replace("RRSP/TFSA","RRSP/RRSP"),
      summary.replace("$650 RRSP","$650 TFSA"),summary.replace("txn_a","txn_b"),summary.replace("txn_b","txn_buy"),
      summary.replace("$900","$901"),summary.replace("$900","USD $900"),summary.replace("$650","-$650"),
      summary.replace("$250","$251"),summary.replace("Her","Bea's")]) expect(f.fix(bad),bad).toBe(bad);
    for (const record of [{transactions_truncated:true},{truncated:true},{partial_result:true},{has_more:true},{error:true},
      {totals:{...ledger.totals,transaction_count:4}},
      {transactions:ledger.transactions.map(t=>({...t,account_id:"acct_same"}))},
      {transactions:ledger.transactions.map(t=>({...t,txn_date:"2026-04-25"}))},
      {transactions:ledger.transactions.map(t=>({...t,txn_date:undefined}))},
      {transactions:[...ledger.transactions,{...first,row_id:"txn_c",amount:50}],
       totals:{...ledger.totals,contributions:950,transaction_count:4,contribution_count:3}}])
      expect(fixture(record).fix(summary)).toBe(summary);
    f.state.observe("get_client_activity","");
    expect(f.fix(summary)).toBe(summary);
  });

  it("requires a reconciled net when the reported deposits are said to make up all net flows", () => {
    const summary=header+"She mentioned contributing $900 across RRSP and TFSA in May, which the ledger confirms as "+
      "a $650 RRSP contribution [txn_a] and a $250 TFSA contribution [txn_b], totaling $900 in net flows for that window [computed_activity_may].";
    expect(verify(summary).map(c=>[c.status,c.field,c.sourceIds[0]])).toEqual([
      ["verified","totals.contributions",ledger.result_id],["verified","transactions.2.amount","txn_a"],
      ["verified","transactions.0.amount","txn_b"],["verified","totals.net_flows",ledger.result_id],
    ]);
    for (const bad of [summary.replace("May","April"),summary.replace("$900","$901"),summary.replace("$900 in","$901 in"),
      summary.replace("txn_a","txn_b"),summary.replace("RRSP contribution","TFSA contribution"),summary.replace("$250","-$250"),
      summary.replace("note_meeting","note_other"),summary.replace("Ari","Taylor"),summary.replace(header,"")])
      expect(verify(bad).every(c=>c.status!=="verified"),bad).toBe(true);
    const withdrawal={...first,row_id:"txn_out",txn_type:"withdrawal",amount:-150};
    const stale={...ledger,totals:{...ledger.totals,net_flows:901}};
    expect(verify(summary,stale).at(-1)).toMatchObject({status:"verified",method:"sum",value:900});
    expect(verify(summary.replace("$900 in","$901 in"),stale).at(-1)?.status).not.toBe("verified");
    for (const activity of [{...ledger,transactions_truncated:true},{...ledger,household_id:"hh_other"},
      {...ledger,totals:{...ledger.totals,withdrawals:-1}},
      {...ledger,transactions:[...ledger.transactions,withdrawal],totals:{...ledger.totals,withdrawals:-150,net_flows:750,transaction_count:4}}])
      expect(verify(summary,activity).every(c=>c.status!=="verified")).toBe(true);
  });

  it("binds a single activity citation to the total and both typed legs even when net flows differ", () => {
    const withdrawal = { ...first, row_id: "txn_out", txn_type: "withdrawal", amount: -150 };
    const activity = { ...ledger, transactions: [...ledger.transactions, withdrawal],
      totals: { ...ledger.totals, transaction_count: 4, withdrawals: -150, net_flows: 750 } };
    expect(verify(split, activity).map(c => [c.status, c.field, c.sourceIds])).toEqual([
      ["verified", "totals.contributions", [ledger.result_id]],
      ["verified", "transactions.2.amount", [ledger.result_id]],
      ["verified", "transactions.0.amount", [ledger.result_id]],
    ]);
    expect(verify(split.replace("$900", "$750"), activity).every(c => c.status !== "verified")).toBe(true);
    const reversed = split.replace("May", "May 2026").replace("$650 RRSP contribution and a $250 TFSA", "$250 TFSA contribution and a $650 RRSP");
    expect(verify(reversed).map(c => c.field)).toEqual(["totals.contributions", "transactions.0.amount", "transactions.2.amount"]);
  });
  it("rejects a split when the speaker, date, ledger, accounts, signs or amounts conflict", () => {
    for (const bad of [
      split.replace("Ari", "Jo"), split.replace("06-10", "06-09"), split.replace("note_meeting", "note_missing"),
      split.replace(header, ""), split.replace("May", "May 2025"), split.replace("May", "April"),
      split.replace("RRSP and", "Taxable and"), split.replace("$650 RRSP", "$650 TFSA"),
      split.replace("$250", "$251"), split.replace("$900", "$901"), split.replace("$650", "-$650"),
      split.replace("$250", "USD $250"), split.replace("_may", "_other"),
    ]) expect(verify(bad).every(c => c.status !== "verified"), bad).toBe(true);
    for (const record of [
      { ...ledger, transactions_truncated: true }, { ...ledger, partial_result: true },
      { ...ledger, household_id: "hh_another" }, { ...ledger, totals: { ...ledger.totals, transaction_count: 4 } },
      { ...ledger, transactions: ledger.transactions.map(t => ({ ...t, account_id: "acct_same" })) },
      { ...ledger, transactions: ledger.transactions.map(t => ({ ...t, txn_date: "2026-04-03" })) },
      { ...ledger, transactions: [first, { ...second, txn_type: "buy" }] },
    ]) expect(verify(split, record).every(c => c.status !== "verified")).toBe(true);
    expect(verify(split, ledger, { ...review, recent_meetings: [{ ...note, excerpt: excerpt.replace("I put", "I plan to put") }] })
      .every(c => c.status !== "verified")).toBe(true);
  });

  it("binds both totals to the cited month and each detail to its own transaction", () => {
    for (const answer of [line, line.replaceAll("May", "May 2026").replace("Ari", "Ari Park")]) {
      expect(verify(answer).map(c => [c.status, c.field, c.sourceIds])).toEqual([
        ["verified", "totals.contributions", [ledger.result_id]],
        ["verified", "transactions.2.amount", ["txn_a"]],
        ["verified", "transactions.0.amount", ["txn_b"]],
        ["verified", "totals.contributions", [ledger.result_id]],
      ]);
    }
  });

  it("rejects any conflicting amount, row, account, sign, currency, date or household attribution", () => {
    for (const answer of [
      line.replace("$900", "$901"), line.replace("$900 for", "$650 for"),
      line.replace("$650", "-$650"), line.replace("$250", "CAD $250"), line.replace("$650", "$250"),
      line.replace("txn_a", "txn_b"), line.replace("txn_b", "txn_buy"), line.replace("txn_b", "txn_missing"),
      line.replace("$650 RRSP", "$650 TFSA"), line.replace("RRSP and", "Taxable and"),
      line.replace("May", "April"), line.replace("for May", "for May 2025"), line.replace("May", "May 2025"),
      line.replace("Ari", "Lee"), line.replace("06-10", "06-11"), line.replace("note_meeting", "note_else"),
      line.replace("computed_activity_may", "computed_activity_apr"), recap, header + "\n" + recap,
    ]) expect(verify(answer).every(c => c.status !== "verified"), answer).toBe(true);
  });

  it("requires an actual same-household statement from the cited speaker without using it as proof of posting", () => {
    for (const text of [
      excerpt.replace("I put", "I will put"), excerpt.replace("I put", "I did not put"),
      excerpt.replace("Ari Park:", "Advisor:"), excerpt.replace("TFSA", "RRIF"),
      excerpt.replace("$900", "$901"), excerpt.replace("May", "April"), excerpt.replace("May", "May 2025"),
    ]) expect(verify(line, ledger, { ...review, recent_meetings: [{ ...note, excerpt: text }] })
      .every(c => c.status !== "verified"), text).toBe(true);
    for (const data of [{}, { ...review, household_id: "hh_other" }, { ...review, truncated: true }]) {
      expect(verify(line, ledger, data).every(c => c.status !== "verified")).toBe(true);
    }
    expect(verify(line, {}).every(c => c.status !== "verified")).toBe(true);
  });

  it("rejects incomplete or replaced rows, different periods and unreconciled totals", () => {
    for (const data of [
      { ...ledger, transactions_truncated: true }, { ...ledger, partial_result: true },
      { ...ledger, totals: { ...ledger.totals, contributions: 900.01 } },
      { ...ledger, totals: { ...ledger.totals, contribution_count: 3 } },
      { ...ledger, totals: { ...ledger.totals, transaction_count: 4 } },
      { ...ledger, transactions: ledger.transactions.map(t => ({ ...t, account_id: "acct_same" })) },
      { ...ledger, transactions: ledger.transactions.map(t => ({ ...t, txn_date: undefined })) },
      { ...ledger, transactions: ledger.transactions.map(t => ({ ...t, transaction_id: "txn_wrong" })) },
      { ...ledger, transactions: [first, { ...second, txn_date: "2026-04-21" }] },
      { ...ledger, transactions: [first, { ...second, household_id: "hh_else" }] },
      { ...ledger, transactions: [first, { ...second, txn_type: "withdrawal" }] },
      { ...ledger, transactions: [first, second, { ...first, row_id: "txn_c", amount: 1 }] },
      { ...ledger, period: { ...ledger.period, start: "2026-05-02" } },
    ]) expect(verify(line, data).every(c => c.status !== "verified")).toBe(true);
    expect(verify(line, ledger, review, { ...second, ...household }).every(c => c.status !== "verified")).toBe(true);
  });
});

describe("scorer 40: a list of deposits that ends with its total", () => {
  const legs = "a $650 RRSP contribution on 2026-05-03 [txn_a] and a $250 TFSA contribution on 2026-05-21 [txn_b]";
  const text = "The May 2026 contribution Ari mentioned in his check-in is confirmed in the ledger: " + legs +
    ", matching the $900 total he described [computed_activity_may].";
  const statuses = (...args: Parameters<typeof verify>) => verify(...args).map(c => c.status);

  it("proves the total from the complete activity and each deposit from its own receipt", () => {
    for (const s of [text, "May 2026 contributions: " + legs + ", totaling $900 [computed_activity_may].",
      "The ledger shows " + legs + ", for a total of $900 [computed_activity_may].",
      "In May 2026, Ari Park contributed $650 to his RRSP [txn_a] and $250 to his TFSA [txn_b], totalling $900 [computed_activity_may]."]) {
      expect(verify(s).map(c => [c.status, c.value, c.sourceIds]), s).toEqual([
        ["verified", 650, ["txn_a"]], ["verified", 250, ["txn_b"]], ["verified", 900, ["computed_activity_may"]]]);
    }
  });

  it("rejects the total when any part of the statement differs", () => {
    for (const bad of [text.replace("$900", "$901"), text.replace("May 2026", "April 2026"), text.replace("May 2026", "May 2025"),
      text.replace("Ari mentioned", "Bea mentioned"), text.replace("he described", "Bea described"), text.replace("$650", "$640"),
      text.replace("05-03", "05-04"), text.replace("[txn_b]", "[txn_a]"), text.replace("[txn_b]", "[txn_buy]"),
      text.replace("RRSP", "TFSA"), text.replace("is confirmed", "is not confirmed"), text.replace("May 2026 contribution", "May 2026 withdrawal"),
      text.replace("matching", "not matching"), text.replace("computed_activity_may", "computed_activity_other")])
      expect(verify(bad).at(-1)?.status, bad).not.toBe("verified");
  });

  it("needs every contribution in the month and the client's own report", () => {
    const third = { ...first, row_id: "txn_c", amount: 100, txn_date: "2026-05-25" };
    expect(statuses(text, { ...ledger, transactions: [...ledger.transactions, third],
      totals: { ...ledger.totals, contributions: 1000, net_flows: 1000, contribution_count: 3, transaction_count: 4 } }).at(-1)).not.toBe("verified");
    expect(statuses(text, { ...ledger, transactions_truncated: true }).at(-1)).not.toBe("verified");
    for (const said of ["Ari Park: Also, I put $800 across my RRSP and TFSA in May.", "Advisor: I put $900 across my RRSP and TFSA in May.",
      "Ari Park: Also, I put $900 across my RRSP and TFSA in April.", "Ari Park: Let's check the address."])
      expect(statuses(text, ledger, { ...review, recent_meetings: [{ ...note, excerpt: said }] }).at(-1), said).not.toBe("verified");
  });
});
