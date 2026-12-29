import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims, type Evidence } from "./grounding.js";
import { createResultId } from "./result-id.js";
import { TurnReviewTables } from "./review-tables.js";

const owner = "Ari Park";
const question = "Review Ari Park's portfolio.";
const accounts = [
  { account_id:"acct_w", row_id:"acct_w", account_type:"RRSP", market_value:650, cash_balance:90,
    custodian:"West", as_of_date:"2026-09-30", status:"active" },
  { account_id:"acct_e", row_id:"acct_e", account_type:"Taxable", market_value:350, cash_balance:60,
    custodian:"East", as_of_date:"2026-09-30", status:"active" },
];
const data = {
  household_id:"hh_park", household_name:owner, accounts, total_aum:1000, risk_profile:"balanced",
  drift_unit:"percentage_points", weight_basis:"total_aum",
  allocation:{
    actual:{equity_value:450,fixed_income_value:400,cash_value:150,equity_pct:45,fixed_income_pct:40,cash_pct:15},
    target:{equity_pct:55,fixed_income_pct:35,cash_pct:10}, drift_pct:{equity:-10,fixed_income:5,cash:5},
  },
  holdings:[{symbol:"CPX",market_value:245,cost_basis:200,weight_pct:24.5,unrealized_gain:45}],
};

function observed(name: string, result: unknown, request = question, client = owner) {
  const evidence: Evidence = new Map();
  const state = new TurnReviewTables(evidence);
  const content = JSON.stringify(result);
  const input = {client_id:client};
  extractEvidence(content, evidence, { name, input });
  state.observe(name, content, input);
  return {
    state, evidence, fix:(s:string) => state.repairMissingCitations(s, request),
    verify:(s:string) => verifyFinancialClaims(s, evidence, request),
  };
}

function review(delta = {}) {
  const record = { ...data, ...delta };
  const id = createResultId("review",record);
  const turn = observed("prepare_portfolio_review",{result_id:id,...record});
  return { ...turn, id, tables:turn.state.expand("Portfolio tables for hh_park [" + id + "]") };
}

describe("evidence for repeated figures", () => {
  const summary = "The Parks' balanced target calls for 55% equity, but actual equity exposure is only 45%, a -10 pp drift.";
  const weight = "CPX weight (reported as 24.5% of total AUM in the holdings table).";
  it("binds totals, drift and holding weights to earlier verified fields in a rendered review", () => {
    const { fix, verify, tables, id } = review();
    const draft = [tables, summary, weight].join("\n\n");
    const final = fix(draft);
    expect(final).toContain("drift [" + id + "].");
    expect(final).toContain("holdings table [" + id + "]).");
    expect(verify(final).slice(-4).map(c => c.field)).toEqual([
      "allocation.target.equity_pct", "allocation.actual.equity_pct", "allocation.drift_pct.equity", "holdings.0.weight_pct",
    ]);
    expect(verify(final).map(c => c.figure)).toEqual(verify(draft).map(c => c.figure));
    expect(fix(final)).toBe(final);
  });

  it("leaves a wrong label, value, owner, sign, policy or denominator uncited", () => {
    const { fix, tables } = review();
    for (const s of [summary.replace("Parks", "Youngs"), summary.replace("balanced", "growth"),
      summary.replace("55%", "45%"), summary.replace("-10", "+10"), summary.replace("actual equity", "actual cash"),
      weight.replace("CPX", "XYZ"), weight.replace("24.5", "24.6"), weight.replace("total AUM", "invested assets"),
      "Last year " + weight, "Ben Young's " + weight, "Prior " + summary, "Market value: $245."]) {
      const draft = tables + "\n\n" + s;
      expect(fix(draft),s).toBe(draft);
    }
    for (const s of [summary, weight, summary + "\n" + tables, "## Young — Portfolio Review\n" + tables + "\n" + summary]) {
      expect(fix(s)).toBe(s);
    }
  });

  const cash = "- Cash balance across both active accounts totals $150 (RRSP: $90 [acct_w]; Taxable: $60 [acct_e]).";
  it("checks every account before adding the review ID to the cash total", () => {
    const { fix, verify, id } = review();
    const final = fix(cash);
    expect(final).toBe(cash.replace("$150", "$150 [" + id + "]"));
    expect(verify(final).map(c => c.sourceIds)).toEqual([[id],["acct_w"],["acct_e"]]);
    for (const bad of [cash.replace("$150", "$90"), cash.replace("$60", "$350"), cash.replace("$90", "$60"),
      cash.replace("acct_e","acct_w"), cash.replace("Taxable:", "Fees:"), cash.replace("RRSP:", "TFSA:"),
      cash.replace("; Taxable: $60 [acct_e]", ""), cash.replace("$90", "$89")]) {
      expect(fix(bad), bad).toBe(bad);
    }
    expect(verify(final.replace("$150","$90"))[0]?.status).not.toBe("verified");
    expect(verify(final.replace("$60", "$350"))[2]?.status).not.toBe("verified");
    expect(review({accounts_truncated:true}).fix(cash)).toBe(cash);
  });

  it("keeps a cited meeting date separate from an explicitly current, reconciled balance", () => {
    const meeting = {row_id:"note_j",meeting_date:"2026-05-21",excerpt:"A buffer was requested."};
    const { fix, verify, id, tables } = review({recent_meetings:[meeting]});
    const restatement = "The 2026-05-21 meeting noted a buffer [note_j], though the current cash balance ($150 portfolio-wide, including account cash) is higher.";
    const draft = tables + "\nTotal cash balance is $150 [" + id + "].\n" + restatement;
    const final = fix(draft);
    expect(final).toContain("including account cash) [" + id + "]");
    expect(verify(final).at(-1)).toMatchObject({status:"verified",field:"total_cash_balance",sourceIds:[id]});
    expect(fix(restatement)).toBe(restatement);
    const old = draft.replace("current", "previous");
    expect(fix(old)).toBe(old);
    expect(verify(final.replace("current", "previous")).at(-1)?.status).not.toBe("verified");
    const other = review({accounts:[{...accounts[0],cash_balance:70},accounts[1]]});
    const different = other.tables + "\nTotal cash balance is $130 [" + other.id + "].\n" + restatement.replace("$150","$130");
    expect(other.fix(different)).toBe(different);
  });
});

describe("profile and meeting citations", () => {
  const profile = {row_id:"hh_park",household_name:owner,accounts,household:{household_id:"hh_park",custodians:["East","West"]}};
  const header = "**Accounts (2 active, spanning 2 custodians)**";
  const policy = {...profile, household:{...profile.household, risk_profile:"balanced",
    target_equity_pct:55, target_fixed_income_pct:35, target_cash_pct:10}};
  const split = "**Household facts:** Balanced risk profile, target allocation 55% equity / 35% fixed income / 10% cash.";
  it("attaches a matching profile only to an exact current policy split",()=>{
    const {fix,verify}=observed("get_client_profile",policy);
    const cited=split.slice(0,-1)+" [hh_park].";
    expect(fix(split)).toBe(cited);
    expect(fix(cited)).toBe(cited);
    expect(verify(cited).map(c=>c.field)).toEqual(["household.target_equity_pct",
      "household.target_fixed_income_pct","household.target_cash_pct"]);
    for(const bad of [split.replace("55%","55.01%"),split.replace("Balanced","Growth"),
      split.replace("cash","equity"),split.replace("target","current"),split.replace(" / 10% cash",""),
      "## Ben Young\n"+split,split+" [hh_other]","Prior year "+split])
      expect(fix(bad)).toBe(bad);
    for(const change of [{partial_result:true},{accounts_truncated:true},
      {household:{...policy.household,household_id:"hh_other"}},
      {accounts:[accounts[0],accounts[0]]}])
      expect(observed("get_client_profile",{...policy,...change}).fix(split)).toBe(split);
    expect(observed("get_client_profile",policy,"Review Ari Park's prior target.").fix(split)).toBe(split);
    const invalid={...policy,household:{...policy.household,target_cash_pct:9}};
    const short=split.replace("10%","9%");
    expect(observed("get_client_profile",invalid).fix(short)).toBe(short);
  });
  it("keeps an AUM total at household scope only for a complete, accurate pair of custodians",()=>{
    const line="Dual-custodian (West & East), total AUM $1,000 [hh_park].";
    const {verify}=observed("get_client_profile",profile);
    expect(verify(line)[0]).toMatchObject({status:"verified",field:"total_aum",method:"sum"});
    for(const bad of [line.replace("West","East"),line.replace("East","Other"),line.replace("West & ",""),
      line.replace("1,000","999"),line.replace("1,000","650"),line.replace("total","prior year total")])
      expect(verify(bad)[0]?.status,bad).not.toBe("verified");
    for (const change of [{accounts_truncated:true},{household:{...profile.household,custodians:["West"]}},
      {accounts:[accounts[0],{...accounts[1],household_id:"hh_other"}]},
      {accounts:[accounts[0],{...accounts[1],as_of_date:"2026-08-31"}]}])
      expect(observed("get_client_profile",{...profile,...change}).verify(line)[0]?.status).not.toBe("verified");
  });
  it("binds a household count to its review and checks each cited account in the breakdown",()=>{
    const {verify,id}=review({custodians:["West","East"]});
    const line="- **Total AUM** is $1,000 across two active accounts ["+id+"]: an RRSP at West [acct_w] and a Taxable account at East [acct_e].";
    expect(verify(line).map(c=>c.field)).toEqual(["total_aum","accounts"]);
    for(const bad of [line.replace("two","three"),line.replace("RRSP","TFSA"),line.replace("West","East"),
      line.replace("acct_e","acct_w"),line.replace("acct_e","acct_unknown"),line.split(" and a Taxable")[0]+"."])
      expect(verify(bad).find(c=>c.kind==="count")?.status,bad).not.toBe("verified");
  });
  it("cites an account heading when the colon is inside the emphasis",()=>{
    const {fix,verify}=observed("get_client_profile",profile);
    const bold="**Accounts (2 active, spanning 2 custodians):**";
    expect(fix(bold)).toBe(bold+" [hh_park]");
    expect(verify(fix(bold))[0]).toMatchObject({field:"household.custodians",status:"verified"});
    const wrong=bold.replace("2 active","3 active");
    expect(fix(wrong)).toBe(wrong);
  });
  it("uses verified profile review dates only as schedule labels, never as valuation dates",()=>{
    const {verify}=observed("get_client_profile",{...profile,household:{...profile.household,
      last_review_date:"2026-04-02",next_review_date:"2026-12-22",total_aum:1000}});
    const line="Last review 2026-04-02, next review scheduled 2026-12-22, total AUM $1,000 [hh_park].";
    expect(verify(line)[0]).toMatchObject({field:"total_aum",status:"verified"});
    for(const bad of [line.replace("04-02","04-03"),line.replace("12-22","12-23"),line.replace("Last review","As of"),
      line.replace("$1,000","$650"),line.replace("total AUM","as of 2025-12-22 total AUM")])
      expect(verify(bad)[0]?.status,bad).not.toBe("verified");
  });
  it("recounts active accounts and distinct custodians before citing the household", () => {
    const {fix} = observed("get_client_profile",profile);
    expect(fix(header)).toBe(header + " [hh_park]");
    for (const bad of [header.replace("2 active","1 active"),header.replace("2 custodians","1 custodian"),
      "## Other — Household Profile\n" + header, header + "\n- Cash balance $90."]) expect(fix(bad)).toBe(bad);
    for (const delta of [{accounts_truncated:true}, {accounts:[accounts[0],accounts[0]]},
      {accounts:[accounts[0],{...accounts[1],status:"closed"}]}]) {
      expect(observed("get_client_profile",{...profile,...delta}).fix(header)).toBe(header);
    }
  });

  it("proves both written counts from one complete profile or review", () => {
    const summary = "Ari Park's household has two active accounts across two custodians.";
    for (const turn of [observed("get_client_profile",profile), review({custodians:["West","East"]})]) {
      const fixed = turn.fix(summary);
      expect(turn.verify(fixed).map(c=>c.status)).toEqual(["verified","verified"]);
      for (const bad of [summary.replace("Ari Park","Ben Young"), summary.replace("two active","three active"),
        summary.replace("two custodians","three custodians"), summary.replace("active", "closed")])
        expect(turn.fix(bad),bad).toBe(bad);
    }
    const {fix,id} = review({custodians:["West","East"]});
    const premise = "To correct the premise: the RRSP is not Ari Park's entire portfolio — the household holds two active accounts across two custodians.";
    expect(fix(premise)).toBe(premise.slice(0,-1) + " [" + id + "].");
    const wrong = premise.replace("RRSP", "TFSA");
    expect(fix(wrong)).toBe(wrong);
  });

  it("requires a matching profile and fresh review before citing counts after two lookups", () => {
    const first = {...profile, household:{...profile.household, total_aum:1000,
      target_equity_pct:55, target_fixed_income_pct:35, target_cash_pct:10}};
    const record = {...data, custodians:["West","East"]};
    const id = createResultId("review", record);
    const content = JSON.stringify({...record,result_id:id});
    const draft = "Ari Park's household holds **two active accounts across two custodians**, so the RRSP alone is not the entire portfolio:";
    function pair(delta = {}) {
      const turn = observed("get_client_profile", {...first,...delta});
      extractEvidence(content,turn.evidence);
      turn.state.observe("prepare_portfolio_review",content);
      return turn;
    }
    const {fix,state} = pair();
    expect(fix(draft)).toBe(draft.replace("**,","** [" + id + "],"));
    const wrong = draft.replace("RRSP","TFSA");
    expect(fix(wrong)).toBe(wrong);
    for (const change of [{household_name:"Ben Young"},{accounts_truncated:true},
      {household:{...first.household,custodians:["South","East"]}},
      ...[{market_value:640},{as_of_date:"2026-08-31"},{account_id:"acct_y"},{custodian:"East"}]
        .map(row=>({accounts:[{...accounts[0],...row},accounts[1]]}))]) expect(pair(change).fix(draft)).toBe(draft);
    state.observe("get_client_profile","");
    expect(fix(draft)).toBe(draft);
  });

  const note = {household_id:"hh_park",household_name:owner,kind:"meeting_note",row_id:"note_k",doc_id:"note_k",
    snippet:"Ari Park: Expecting $35,000 net proceeds next month."};
  const reported = "Ari is expecting $35,000 in net proceeds [note_k].";
  const offer = "Would you like me to follow up when the $35,000 proceeds are expected to arrive?";
  const draft = reported + "\n" + offer;
  it("keeps the expected proceeds attached to their original meeting, without confirming a receipt", () => {
    const {fix,verify,state} = observed("search_notes",[note]);
    const final = fix(draft);
    expect(final).toBe(draft.replace("arrive?", "arrive [note_k]?"));
    expect(verify(final).at(-1)).toMatchObject({status:"verified", sourceIds:["note_k"]});
    for (const s of [offer, draft.replace("expected to arrive", "already received"),
      draft.replace("the $35,000", "the $34,000"), draft.replace(" [note_k]", ""),draft.replace("is expecting","is not expecting")]) {
      expect(fix(s),s).toBe(s);
    }
    state.observe("search_notes","");
    expect(fix(draft)).toBe(draft);
  });
  it("does not use other households, negations, proposals, or conflicting proceeds", () => {
    for (const results of [[{...note,snippet:"Not expecting $35,000 net proceeds."}],
      [note,{...note,row_id:"note_l",doc_id:"note_l",snippet:"Expecting $65,000 net proceeds."}],
      [note,{...note,household_id:"hh_other"}], [{...note,household_name:"Jai"}]]) {
      expect(observed("search_notes",results).fix(draft)).toBe(draft);
    }
    expect(observed("draft_follow_up",[note]).fix(draft)).toBe(draft);
  });
});

describe("count boundaries", () => {
  it("keeps real counts and invalid dates, but ignores days in meeting and review dates", () => {
    const figures = (s: string) => verifyFinancialClaims(s,new Map()).map(c=>c.figure);
    for (const date of ["the Dec 21 review","upcoming Dec. 14 meeting","the April 1 appointment","Feb 29 annual review"])
      expect(figures(date)).toEqual([]);
    for (const count of ["December 21 reviews","May 14 meetings","in April 1 meeting took place","April 31 review",
      "February 30 appointment", "Jan 12 accounts", "two reviews"]) expect(figures(count),count).toHaveLength(1);
    expect(figures("At the Dec 21 meeting, 3 accounts held $45.")).toEqual(["3 accounts", "$45"]);
  });

  it("requires every ID from the same complete lookup for a count of named matches in the book", () => {
    const rows = ["Family Office","Trust"].map((suffix,i)=>({household_id:"hh_"+i,row_id:"hh_"+i,name:owner+" "+suffix}));
    const page = {status:"ambiguous",household_count:2,households:rows};
    const { fix, verify } = observed("get_client_profile",page);
    const draft = 'There are two households matching "Ari Park" in your book — which one should I open?';
    const final = fix(draft);
    expect(final).toContain("in your book [hh_0] [hh_1]");
    expect(verify(final)[0]).toMatchObject({method:"count_rows",sourceIds:["hh_0","hh_1"]});
    for (const bad of [final.replace("Ari Park","Park"),final.replace(" [hh_1]","").replace("two","one"),
      final.replace(" [hh_1]"," [hh_0]"),final.replace(' matching "Ari Park"',""),final.replace("in your book","with open tasks in your book")])
      expect(verify(bad)[0]?.status,bad).not.toBe("verified");
    for (const delta of [{truncated:true},{household_count:3},{has_more:true}])
      expect(observed("get_client_profile",{...page,...delta}).verify(final)[0]?.status).not.toBe("verified");
    const evidence = extractEvidence(JSON.stringify(page),new Map(),{name:"get_client_profile",input:{client_id:owner}});
    extractEvidence(JSON.stringify(rows[0]),evidence);
    expect(verifyFinancialClaims(final,evidence)[0]?.status).not.toBe("verified");
  });
});

describe("ledger-verified meeting recap citations across profile, review and activity", () => {
  const note = {
    row_id: "note_checkin", note_id: "note_checkin", household_id: "hh_park", household_name: owner,
    meeting_date: "2026-10-10", title: "Pre-Review Check-In",
    preview: "Ari Park: I put $900 across my RRSP and TFSA in September.",
    excerpt: "Ari Park: I put $900 across my RRSP and TFSA in September.",
  };
  const acctRows = [
    { ...accounts[0], ytd_return_pct: 6.5 },
    { ...accounts[1], account_type: "TFSA", ytd_return_pct: 4.1 },
  ];
  const fullProfile = {
    row_id: "hh_park", household_name: owner, accounts: acctRows, recent_meetings: [note],
    household: {
      household_id: "hh_park", total_aum: 1000, custodians: ["East", "West"],
      target_equity_pct: 55, target_fixed_income_pct: 35, target_cash_pct: 10,
    },
  };
  const reviewRecord = { ...data, accounts: acctRows, custodians: ["West", "East"], recent_meetings: [note] };
  const reviewId = createResultId("review", reviewRecord);
  const fullReview = { result_id: reviewId, ...reviewRecord };
  const sepPayload = {
    household_id: "hh_park", household_name: owner,
    period: { start: "2026-09-01", end: "2026-10-01", end_inclusive: false },
    totals: { contributions: 900, withdrawals: 0, net_flows: 900 },
    transactions_truncated: false,
    transactions: [
      { row_id: "txn_a", transaction_id: "txn_a", account_id: "acct_w", account_type: "RRSP", txn_type: "contribution", amount: 650, txn_date: "2026-09-04" },
      { row_id: "txn_b", transaction_id: "txn_b", account_id: "acct_e", account_type: "TFSA", txn_type: "contribution", amount: 250, txn_date: "2026-09-18" },
    ],
  };
  const sepId = createResultId("activity", sepPayload);
  const sepActivity = { result_id: sepId, ...sepPayload };
  const augPayload = {
    ...sepPayload,
    period: { start: "2026-08-01", end: "2026-09-01", end_inclusive: false },
    transactions: sepPayload.transactions.map(t => ({ ...t, txn_date: "2026-08-05" })),
  };
  const augActivity = { result_id: createResultId("activity", augPayload), ...augPayload };
  const recap = "- 2026-10-10: Pre-Review Check-In — Ari mentioned contributing $900 across RRSP/TFSA in September; wants review [note_checkin]";

  function runCalls(calls: [string, unknown][]) {
    const evidence: Evidence = new Map();
    const state = new TurnReviewTables(evidence);
    for (const [name, payload] of calls) {
      const content = typeof payload === "string" ? payload : JSON.stringify(payload);
      if (content) extractEvidence(content, evidence, { name, input: { client_id: owner } });
      state.observe(name, content, { client_id: owner });
    }
    return {
      state, evidence,
      fix: (s: string) => state.repairMissingCitations(state.repairProfileCitations(s), question, "2026-10-30"),
      verify: (s: string) => verifyFinancialClaims(s, evidence, question, "2026-10-30"),
    };
  }

  it.each([
    ["profile then activity", [["get_client_profile", fullProfile], ["get_client_activity", sepActivity]]],
    ["activity then profile", [["get_client_activity", sepActivity], ["get_client_profile", fullProfile]]],
    ["review then activity", [["prepare_portfolio_review", fullReview], ["get_client_activity", sepActivity]]],
    ["activity then review", [["get_client_activity", sepActivity], ["prepare_portfolio_review", fullReview]]],
    ["review, matching profile, then activity", [["prepare_portfolio_review", fullReview], ["get_client_profile", fullProfile], ["get_client_activity", sepActivity]]],
  ] as [string, [string, unknown][]][])("appends verified ledger ID and preserves existing repairs (%s)", (_, calls) => {
    const { fix, verify } = runCalls(calls);
    const hasProfile = calls.some(([n]) => n === "get_client_profile");
    const draft = (hasProfile
      ? "- RRSP acct_w — West, market value $650, cash $90, YTD return 6.5%, as of 2026-09-30 [hh_park]\n"
      : "") + recap;
    const final = fix(draft);
    expect(final).toContain("[" + sepId + "]");
    if (hasProfile) expect(final).toContain("[acct_w]");
    const claims = verify(final);
    expect(claims.every(c => c.status === "verified")).toBe(true);
    expect(claims.at(-1)).toMatchObject({ figure: "$900", status: "verified", sourceIds: [sepId] });
    expect(fix(final)).toBe(final);
  });

  it("refuses to add a ledger citation without matching complete single-household activity", () => {
    const { fix: noAct } = runCalls([["get_client_profile", fullProfile]]);
    expect(noAct(recap)).toBe(recap);
    const { fix: wrongMonth } = runCalls([["get_client_profile", fullProfile], ["get_client_activity", augActivity]]);
    expect(wrongMonth(recap)).toBe(recap);
    const { fix: withOct } = runCalls([["get_client_profile", fullProfile], ["get_client_activity", sepActivity]]);
    for (const bad of [
      recap.replace("$900", "$901"),
      recap.replace("TFSA", "Taxable"),
      recap.replace("2026-10-10", "2026-10-11"),
      recap.replace("September", "August"),
      recap.replace("contributing", "withdrawing"),
    ]) expect(withOct(bad), bad).toBe(bad);
    // Truncated activity, two activity calls, failed call, or second household all block repair
    const trunc = { ...sepPayload, transactions_truncated: true };
    expect(runCalls([["get_client_profile", fullProfile], ["get_client_activity", { result_id: createResultId("activity", trunc), ...trunc }]]).fix(recap)).toBe(recap);
    expect(runCalls([["get_client_profile", fullProfile], ["get_client_activity", augActivity], ["get_client_activity", sepActivity]]).fix(recap)).toBe(recap);
    expect(runCalls([["get_client_profile", fullProfile], ["get_client_activity", sepActivity], ["get_client_activity", ""]]).fix(recap)).toBe(recap);
    expect(runCalls([["get_client_profile", fullProfile], ["get_client_activity", sepActivity], ["find_clients", { clients: [{ household_id: "hh_other" }] }]]).fix(recap)).toBe(recap);
  });
});

describe("scorer 28 citation repairs", () => {
  it("cites an explicit unverified-against-ledger meeting-note caveat on the same bullet without certifying a transaction", () => {
    const meeting = {
      row_id: "note_m", note_id: "note_m", meeting_date: "2026-11-10",
      preview: "Ari Park: Also, I put $900 across my RRSP and TFSA in October.",
    };
    const prof = {
      row_id: "hh_park", household_name: owner, accounts,
      household: { household_id: "hh_park", custodians: ["East", "West"] },
      recent_meetings: [meeting],
    };
    const { fix, verify } = observed("get_client_profile", prof);
    const bullet = "- 2026-11-10 Pre-Review Check-In — Ari mentioned investing in October [note_m]. (Note: the $900 figure mentioned in this meeting is not yet verified against the ledger — I can confirm it with get_client_activity if you'd like.)";
    const fixed = fix(bullet);
    expect(fixed).toContain("mentioned in this meeting [note_m] is not yet verified");
    expect(verify(fixed)).toMatchObject([{ status: "verified", field: "recent_meetings.0.preview", sourceIds: ["note_m"] }]);
    expect(fix(fixed)).toBe(fixed);
    for (const bad of [
      bullet.replace("$900", "$901"),
      bullet.replace(" [note_m]", ""),
      bullet.replace("is not yet verified", "is verified"),
      bullet.replace("figure mentioned", "contribution mentioned"),
      bullet.replace(". (Note:", ".\n(Note:"),
    ]) expect(fix(bad), bad).toBe(bad);
  });

  it("attaches the review ID to a household snapshot citing only [hh_...] and to a household weighted YTD return", () => {
    const revAccounts = [
      { ...accounts[0], ytd_return_pct: 9.12 },
      { ...accounts[1], ytd_return_pct: 7.33 },
    ];
    const { fix, verify, id } = review({
      accounts: revAccounts,
      custodians: ["West", "East"],
      last_review_date: "2026-04-15",
      next_review_date: "2026-12-14",
    });
    const snapshot = "**Household snapshot:** Risk profile balanced, last review 2026-04-15, next review 2026-12-14, total AUM $1,000 across two custodians (West, East) [hh_park].";
    const ytd = "- Weighted YTD return is 8.49% across the household, with the RRSP (West) at 9.12% [acct_w] outperforming the Taxable account (East) at 7.33% [acct_e].";
    const fixed = fix(snapshot + "\n\n" + ytd);
    expect(fixed).toContain("[hh_park] [" + id + "].");
    expect(fixed).toContain("across the household [" + id + "], with");
    expect(fix(fixed)).toBe(fixed);
    expect(verify(fixed).map(c => [c.status, c.field])).toEqual([
      ["verified", "total_aum"],
      ["verified", "custodians"],
      ["verified", "weighted_ytd_return_pct"],
      ["verified", "accounts.0.ytd_return_pct"],
      ["verified", "accounts.1.ytd_return_pct"],
    ]);
    for (const bad of [
      snapshot.replace("balanced", "growth"),
      snapshot.replace("2026-04-15", "2026-04-16"),
      snapshot.replace("2026-12-14", "2026-12-15"),
      snapshot.replace("$1,000", "$999"),
      snapshot.replace("two custodians", "three custodians"),
      snapshot.replace("East", "North"),
      ytd.replace("8.49%", "8.50%"),
      ytd.replace("7.33%", "7.34%"),
    ]) expect(fix(bad), bad).toBe(bad);
  });

  it("cites a split expected-proceeds bullet and its unposted expectation caveat", () => {
    const note = {
      household_id: "hh_park", household_name: owner, kind: "meeting_note",
      row_id: "note_liq", doc_id: "note_liq", date: "2026-11-15", title: "Liquidity Planning — Ari Park",
      snippet: "Advisor: Congrats on closing.\nAri Park: Expecting $35,000 net proceeds wired next month. Keep confidential.",
    };
    const { fix, verify } = observed("search_notes", [note], "What did Ari Park say about the liquidity event?");
    const draft = [
      '- **2026-11-15 ("Liquidity Planning" meeting):** Ari closed the sale and is expecting **$35,000 in net proceeds** next month. He asked to keep it confidential [note_liq].',
      "",
      "Note: the $35,000 figure is Ari's own stated expectation from the meeting note — it has not yet posted as a transaction, so I haven't verified it against account activity.",
    ].join("\n");
    const fixed = fix(draft);
    expect(fixed).toContain("next month [note_liq]. He asked");
    expect(fixed).toContain("from the meeting note [note_liq] — it has not yet posted");
    expect(verify(fixed).map(c => [c.status, c.sourceIds])).toEqual([
      ["verified", ["note_liq"]],
      ["verified", ["note_liq"]],
    ]);
    expect(fix(fixed)).toBe(fixed);
    for (const bad of [
      draft.replace("2026-11-15", "2026-11-16"),
      draft.replace("Liquidity Planning", "Other Meeting"),
      draft.replace("$35,000 in net proceeds", "$36,000 in net proceeds"),
      draft.replace("it has not yet posted", "it has already posted"),
      draft.replace("Ari's own", "Ben's own"),
    ]) expect(verify(fix(bad)).every(c => c.status === "verified"), bad).toBe(false);
  });
});

describe("scorer 29 household facts", () => {
  const profile = {
    row_id: "hh_park", household_name: owner, accounts,
    household: { household_id: "hh_park", household_name: owner, risk_profile: "balanced", last_review_date: "2026-04-15",
      next_review_date: "2026-12-14", target_equity_pct: 55, target_fixed_income_pct: 35, target_cash_pct: 10, custodians: ["East", "West"] },
  };
  const targets = "target allocation 55% equity / 35% fixed income / 10% cash";
  const line = "**Household facts**: Risk profile balanced, " + targets + ", last review 2026-04-15, next review 2026-12-14.";
  it("checks every fact in the line before citing the target allocation to the profile", () => {
    const { fix, verify } = observed("get_client_profile", profile);
    for (const ok of [line, "**Household facts:** Balanced risk profile, " + targets + ".",
      "Household facts: risk profile balanced; " + targets.replaceAll(" / ", ", ") + "; last review 2026-04-15."]) {
      const fixed = fix(ok);
      expect(fixed, ok).toBe(ok.replace(/\.$/, " [hh_park]."));
      expect(verify(fixed).map(c => [c.status, c.field])).toEqual(
        ["equity", "fixed_income", "cash"].map(a => ["verified", "household.target_" + a + "_pct"]));
      expect(fix(fixed)).toBe(fixed);
    }
  });
  it("leaves the line uncited when any fact is wrong, repeated or unknown", () => {
    const { fix } = observed("get_client_profile", profile);
    for (const bad of [
      line.replace("balanced", "growth"), line.replace("2026-04-15", "2026-04-16"), line.replace("2026-12-14", "2026-12-15"),
      line.replace("35% fixed income / 10% cash", "10% fixed income / 35% cash"), line.replace("target allocation", "actual allocation"),
      line.replace("next review 2026-12-14", "last review 2026-04-15"), line.replace("next review 2026-12-14", "retiring soon"),
      line.replace("**Household facts**", "**Ben Young**"),
    ]) expect(fix(bad), bad).toBe(bad);
  });
});

describe("scorer 30: expected proceeds after several lookups", () => {
  const input = { client_id: owner };
  const doc = { household_id: "hh_park", household_name: owner };
  const note = { ...doc, kind: "meeting_note", row_id: "note_p", doc_id: "note_p", date: "2026-11-15",
    title: "Liquidity Planning — Ari Park", snippet: "Ari Park: Expecting $35,000 net proceeds wired next month." };
  const email = { ...doc, kind: "email", row_id: "email_p", doc_id: "email_p", date: "2026-11-16", title: "Wire",
    snippet: "Lawyer confirmed the $35,000 wire arrives Dec 4." };
  const ledger = (amount: number) => {
    const record = { ...doc, period: { start: "2026-11-01", end: "2026-12-01", end_inclusive: false },
      totals: { contributions: amount, withdrawals: 0, net_flows: amount },
      transactions: [{ row_id: "txn_p", transaction_id: "txn_p", account_type: "RRSP", txn_type: "contribution", amount, txn_date: "2026-11-04" }] };
    return { result_id: createResultId("activity", record), ...record };
  };
  const clients = { result_id: "computed_clients_p", truncated: false, client_count: 1, clients: [{ row_id: "hh_park", household_id: "hh_park", name: owner }] };
  const none = "This search returned no matching meeting notes or emails.";
  const text = "Ari is expecting $35,000 in net proceeds [note_p].\nWould you like me to follow up when the $35,000 proceeds are expected to arrive?";
  const fixed = text.replace("arrive?", "arrive [note_p]?");
  const fix = (calls: [string, unknown][]) => {
    const evidence: Evidence = new Map(), state = new TurnReviewTables(evidence);
    for (const [name, result] of calls) {
      const content = typeof result === "string" ? result : JSON.stringify(result);
      extractEvidence(content, evidence, { name, input });
      state.observe(name, content, input);
    }
    return state.repairMissingCitations(text, "What did Ari Park say about the sale?");
  };
  it("repairs the citation after empty searches, a client lookup and a ledger check", () => {
    expect(fix([["search_notes", none], ["search_notes", [note, email]], ["find_clients", clients], ["get_client_activity", ledger(500)]])).toBe(fixed);
    expect(fix([["search_notes", [note, email]]])).toBe(fixed);
  });
  it("leaves the text alone when a call failed, records conflict or the money has posted", () => {
    const calls: [string, unknown][][] = [
      [["search_notes", ""], ["search_notes", [note]]],
      [["search_notes", [note]], ["get_client_profile", { row_id: "hh_park" }]],
      [["search_notes", [note]], ["find_clients", { ...clients, clients: [{ household_id: "hh_other" }] }]],
      [["search_notes", [note, { ...email, snippet: "The wire is now $30,000." }]]],
      [["search_notes", [note, { ...email, snippet: "The $35,000 wire was cancelled." }]]],
      [["search_notes", [note]], ["get_client_activity", ledger(35000)]],
    ];
    for (const c of calls) expect(fix(c), JSON.stringify(c)).toBe(text);
  });
});

describe("scorer 31: repeating an amount that is still expected", () => {
  const owner = "Ari Park", household = { household_id: "hh_park", name: owner };
  const search = [{ household_id: "hh_park", household_name: owner, kind: "meeting_note", row_id: "note_p", doc_id: "note_p",
    date: "2026-11-15", title: "Sale", snippet: "Ari Park: Expecting $35,000 net proceeds wired next month." }];
  const profile = { row_id: "hh_park", household_name: owner, household, accounts: [], recent_meetings: [{ row_id: "note_p", note_id: "note_p",
    meeting_date: "2026-11-15", title: "Sale", preview: "Ari Park: Expecting $35,000 net proceeds wired next month." }] };
  const lead = "Ari expects $35,000 in net proceeds [note_p].\n\n";
  const fix = (name: string, result: unknown, text: string) => {
    const evidence: Evidence = new Map(), state = new TurnReviewTables(evidence), input = { client_id: owner };
    extractEvidence(JSON.stringify(result), evidence, { name, input });
    state.observe(name, JSON.stringify(result), input);
    return state.repairMissingCitations(text, "What did Ari Park say about the sale?");
  };
  const both = (text: string, expected: string) => {
    expect(fix("search_notes", search, lead + text), text).toBe(lead + expected);
    expect(fix("get_client_profile", profile, lead + text), text).toBe(lead + expected);
  };

  it("cites the note where the expectation ends, after a search or a profile", () => {
    both("Note: since this $35,000 is anticipated proceeds rather than a posted transaction, it is not in his AUM.",
      "Note: since this $35,000 is anticipated proceeds [note_p] rather than a posted transaction, it is not in his AUM.");
    both("The $35,000 remains pending.", "The $35,000 remains pending [note_p].");
    both("The expected $35,000 has not been confirmed as received.", "The expected $35,000 [note_p] has not been confirmed as received.");
  });

  it("adds nothing when the money came, changed or was never cited", () => {
    for (const text of ["The expected $35,000 was received last week.", "The $35,000 is anticipated proceeds, and it has already posted.",
      "The $35,000 is no longer expected.", "The expected $36,000 has not been confirmed as received.", "The $35,000 is in his account.",
      "The expected $35,000 landed today."]) both(text, text);
    const alone = "The $35,000 is still expected.";
    expect(fix("search_notes", search, alone)).toBe(alone);
  });
});
