import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims, type Evidence } from "./grounding.js";
import { renderProfileSummary, ReviewStream, TurnReviewTables } from "./review-tables.js";

const owner = "Ari Park";
const doc = (kind: string, id: string, snippet: string, extra = {}) => ({
  household_id: "hh_park", household_name: owner, kind, row_id: id, doc_id: id, date: "2026-11-15", title: "Sale", snippet, ...extra });
const note = doc("meeting_note", "note_p", "Ari Park: Expecting $35,000 net proceeds wired next month.");
const account = (id: string, custodian: string, account_type: string, market_value: number, extra = {}) => ({
  row_id: id, account_id: id, custodian, account_type, status: "active", cash_balance: 20, market_value, ytd_return_pct: 4.5, as_of_date: "2026-11-30", ...extra });
const profile = {
  row_id: "hh_park", household_name: owner,
  household: { household_id: "hh_park", name: owner, risk_profile: "balanced", target_equity_pct: 60, target_fixed_income_pct: 30, target_cash_pct: 10,
    last_review_date: "2026-04-15", next_review_date: "2026-12-14", total_aum: 7000, custodians: ["West Clearing", "East Custody"] },
  accounts: [account("acct_a", "West Clearing", "RRSP", 4000), account("acct_b", "East Custody", "TFSA", 3000)],
  recent_meetings: [{ row_id: "note_p", note_id: "note_p", meeting_date: "2026-11-15", title: "Sale", preview: note.snippet }],
};

function turn(...calls: [string, unknown][]) {
  const evidence: Evidence = new Map(), state = new TurnReviewTables(evidence);
  for (const [name, result] of calls) {
    const content = typeof result === "string" ? result : JSON.stringify(result), input = { client_id: owner };
    extractEvidence(content, evidence, { name, input });
    state.observe(name, content, input);
  }
  return { evidence, state, fix: (text: string, question = "What did Ari Park say?") => state.repairMissingCitations(text, question, "2026-11-30") };
}

describe("figures repeated after they were verified", () => {
  const lead = "Ari expects $35,000 in net proceeds [note_p].\n\n";
  const search = turn(["search_notes", [note]]);

  it("distinguishes expected proceeds from a statement that funds already arrived",()=>{
    const text="Since the $35,000 is proceeds Ari expects rather than funds already received, I have not checked whether it has posted to the ledger.";
    const fixed=lead+text.replace("$35,000","$35,000 [note_p]");
    expect(search.fix(lead+text)).toBe(fixed);
    expect(search.fix(fixed)).toBe(fixed);
    for(const bad of [text.replace("Ari","Bea"),text.replace("$35,000","$34,000"),
      text.replace("rather than","and"),text.replace("I have not checked","it was deposited and I checked"),
      text.replace("Ari expects","Ari no longer expects")]) expect(search.fix(lead+bad),bad).toBe(lead+bad);
    const revised=turn(["search_notes",[note,doc("email","email_p","Ari Park: It was cancelled.")]]);
    expect(revised.fix(lead+text)).toBe(lead+text);
    const settled=turn(["search_notes",[{...note,snippet:"Ari Park: Received $35,000 in net proceeds."}]]);
    const receipt="Ari received $35,000 in net proceeds [note_p].\n\n";
    expect(settled.fix(receipt+text)).toBe(receipt+text);
  });

  it("cites the repeat whatever the sentence says about it", () => {
    for (const s of ["This $35,000 represents proceeds Ari expects but has not yet received.", "The $35,000 is expected but not yet received.",
      "Plan how to deploy the $35,000 once it arrives.", "He wants the $35,000 kept quiet until closing settles.", "That $35,000 is based on the meeting note.", "I can draft a note about the $35,000 if that helps."]) {
      const fixed = search.fix(lead + s);
      expect(fixed, s).toBe(lead + s.replace("$35,000", "$35,000 [note_p]"));
      expect(verifyFinancialClaims(fixed, search.evidence).every(c => c.status === "verified"), s).toBe(true);
      expect(search.fix(fixed)).toBe(fixed);
    }
  });

  it("keeps bold text and the unit in front of the citation", () => {
    expect(search.fix(lead + "Deploy the **$35,000** once it arrives.")).toBe(lead + "Deploy the **$35,000** [note_p] once it arrives.");
    const yearly = turn(["search_notes", [doc("meeting_note", "note_p", "Tuition will be $9,000 per year.")]]);
    const first = "Ari plans $9,000/year for tuition [note_p].\n\n";
    expect(yearly.fix(first + "The $9,000/year figure is his estimate.")).toBe(first + "The $9,000/year [note_p] figure is his estimate.");
  });

  it("adds nothing when the sentence changes the figure, its owner or its outcome", () => {
    for (const s of ["The $35,000 has arrived.", "He already received the $35,000.", "The $35,000 is in his account.", "The $35,000 sale fell through.",
      "The $35,000 is no longer expected.", "He is not expecting the $35,000.", "He expects another $35,000 next year.", "He expects at least $35,000.",
      "Half of the $35,000 goes to his TFSA.", "The $35,000 was revised.", "The $35,000 was wrong.", "His accounts total $35,000.", "He contributed $35,000.",
      "He owes $35,000 in tax.", "He spent the $35,000.", "He told us the $35,000 went to his brother.", "The buyer backed out, so the $35,000 is off the table.",
      "He expects $35,000 on top of the sale proceeds.", "The $35,000 now belongs to his daughter.", "The $35,000 bonus is expected in March.", "He has $35,000.",
      "David Chen also expects $35,000.", "David expects the $35,000.", "The $36,000 is still expected.", "The $35,000 covers all four years."]) {
      expect(search.fix(lead + s), s).toBe(lead + s);
    }
    const never = "Ari is not expecting $35,000 [note_p].\n\nThe $35,000 is his figure.";
    expect(search.fix(never)).toBe(never);
    expect(search.fix("The $35,000 is still expected.")).toBe("The $35,000 is still expected.");
  });

  it("adds nothing when another record disagrees, a lookup failed or the client was never named", () => {
    const text = lead + "The $35,000 is still expected.";
    const other = (snippet: string) => doc("email", "email_p", snippet);
    expect(turn(["search_notes", [note, other("The $35,000 wire is due Dec 4.")]]).fix(text)).not.toBe(text);
    for (const calls of [
      [["search_notes", [note, other("The wire is now $30,000.")]]], [["search_notes", [note, other("The sale was cancelled.")]]],
      [["search_notes", [note, other("The $35,000 has arrived.")]]], [["search_notes", [note]], ["search_notes", ""]],
      [["search_notes", [note]], ["get_client_profile", { row_id: "hh_park" }]], [["search_notes", [note, { ...note, row_id: "note_q", household_id: "hh_other" }]]],
      [["search_notes", [{ ...note, household_name: "Jai" }]]],
    ] as [string, unknown][][]) expect(turn(...calls).fix(text), JSON.stringify(calls)).toBe(text);
  });

  it("repeats account figures only for the same account and measure", () => {
    const { fix } = turn(["get_client_profile", profile]);
    const first = "- RRSP: market value $4,000 [acct_a]\n\n";
    expect(fix(first + "The RRSP market value of $4,000 is the largest.")).toBe(first + "The RRSP market value of $4,000 [acct_a] is the largest.");
    for (const s of ["The TFSA market value of $4,000 is the largest.", "The RRSP cash balance is $4,000.", "Market value: $4,000.", "The RRSP market value was previously $4,000.",
      "The RRSP market value of $4,000 grew.", "The RRSP and TFSA have a market value of $4,000."]) expect(fix(first + s), s).toBe(first + s);
  });
});

describe("holding weights repeated in a reply", () => {
  const review = { result_id: "computed_review_x", household_id: "hh_park", household_name: owner, total_aum: 1000, weight_basis: "total_aum", drift_unit: "percentage_points",
    accounts: [{ account_id: "acct_a", account_type: "RRSP", custodian: "West", as_of_date: "2026-11-30", market_value: 1000, cash_balance: 500 }],
    holdings: [{ symbol: "KLM", market_value: 300, cost_basis: 250, weight_pct: 30, unrealized_gain: 50 }, { symbol: "XYZ", market_value: 200, cost_basis: 150, weight_pct: 20, unrealized_gain: 50 }] };
  const { fix } = turn(["prepare_portfolio_review", review]);
  const lead = "KLM is 30% of total AUM [computed_review_x].\n\n";

  it("cites the same weight of the same holding, and nothing else", () => {
    expect(fix(lead + "KLM's 30% weight is worth raising.")).toBe(lead + "KLM's 30% [computed_review_x] weight is worth raising.");
    for (const s of ["XYZ has a 30% weight.", "KLM returned 30%.", "KLM's target weight is 30%.", "The limit for KLM is 30%.", "KLM and XYZ are 30% of total AUM.",
      "KLM is 30% of equity holdings.", "KLM is 30%.", "Last quarter KLM's weight was 30%."]) expect(fix(lead + s), s).toBe(lead + s);
  });
});

describe("annual estimates attributed to a family",()=>{
  const name="Kai & Sam Park";
  const call={...note,household_name:name,snippet:"Jordan starts university in September 2028. Tuition and residence are estimated at $15,000 per year."};
  const lead="Recaps the education call where they estimated Jordan's tuition plus residence at $15,000/year [note_p].";
  const repeat="The $15,000/year figure is the Parks' own estimate from the call, not a confirmed ledger transaction.";
  const {fix,evidence}=turn(["search_notes",[call]]);
  const question="Summarize Kai & Sam Park's education call about Jordan.";
  it("binds the beneficiary's expense and the plural surname to the cited family",()=>{
    const text=fix(lead+"\n"+repeat,question);
    expect(text).toContain("$15,000/year [note_p] figure");
    expect(verifyFinancialClaims(text,evidence,question).map(c=>c.status)).toEqual(["verified","verified"]);
    expect(fix(text,question)).toBe(text);
  });
  it("rejects a different person, expense, rate or debt and never uses an unverified lead",()=>{
    for(const bad of [lead.replace("Jordan","Lee"),lead.replace("tuition plus residence","rent"),
      lead.replace("/year","/month"),lead.replace("15,000","51,000"),
      lead.replace("estimated","paid"),lead.replace("estimated Jordan's","paid Jordan’s")]) {
      expect(verifyFinancialClaims(bad,evidence,question)[0]?.status,bad).not.toBe("verified");
      expect(fix(bad+"\n"+repeat,question)).toBe(bad+"\n"+repeat);
    }
    for(const bad of [repeat.replace("Parks","Joneses"),repeat.replace("own estimate","tax bill"),
      repeat.replace("from the call","for a second child"),repeat.replace("from the call","per student"),
      repeat.replace("/year","/month"),repeat.replace("not a confirmed ledger transaction","already received")])
      expect(fix(lead+"\n"+bad,question),bad).toBe(lead+"\n"+bad);
  });
});

describe("a client named before an adverb", () => {
  it("does not lend one client's amount to another", () => {
    const { evidence } = turn(["search_notes", [note]]);
    const status = (s: string) => verifyFinancialClaims(s, evidence)[0]!.status;
    for (const who of ["David Chen", "David"]) for (const adverb of ["also", "still", "now"]) expect(status(who + " " + adverb + " expects $35,000 [note_p].")).not.toBe("verified");
    expect(status("Ari also expects $35,000 [note_p].")).toBe("verified");
  });
});

describe("household facts written by the application", () => {
  const line = "Portfolio profile for hh_park [hh_park]";
  const table = "\n\n| Account | Custodian | Market value | Cash balance | YTD return | As of | Source |\n" +
    "|---|---|---|---|---|---|---|\n" +
    "| RRSP | West Clearing | $4,000.00 | $20.00 | 4.50% | 2026-11-30 | [acct_a] |\n" +
    "| TFSA | East Custody | $3,000.00 | $20.00 | 4.50% | 2026-11-30 | [acct_b] |";
  const facts = "**Household facts:** Combined total AUM is $7,000.00 across West Clearing and East Custody [hh_park]. " +
    "Target allocation is 60% equity / 30% fixed income / 10% cash [hh_park]. " +
    "Risk profile is balanced, last review was 2026-04-15, next review is scheduled for 2026-12-14 [hh_park]." + table;
  const absent = "Household facts unavailable. Request a fresh profile for a single household.";

  it("renders every fact from the record with its source", () => {
    expect(renderProfileSummary(profile, "hh_park")).toBe(facts);
    const { state, evidence } = turn(["get_client_profile", profile]);
    const text = state.expand("## Ari Park\n\n" + line + "\n\nTasks follow.");
    expect(text).toBe("## Ari Park\n\n" + facts + "\n\nTasks follow.");
    const claims = verifyFinancialClaims(text, evidence);
    expect(claims.map(c => c.status)).toEqual(Array(10).fill("verified"));
    expect(claims.slice(4).map(c=>c.sourceIds)).toEqual([["acct_a"],["acct_a"],["acct_a"],["acct_b"],["acct_b"],["acct_b"]]);
    for (const variant of ["- " + line, line + ".", line + "  "]) expect(state.expand(variant)).toBe(facts);
  });

  it("keeps working after other lookups for the same household", () => {
    expect(turn(["get_client_profile", profile], ["search_notes", [note]], ["create_task", { proposal_id: "prop_1" }]).state.expand(line)).toBe(facts);
  });

  it("leaves out a target or date the record does not have", () => {
    const bare = { ...profile, household: { ...profile.household, target_cash_pct: null, last_review_date: null, next_review_date: null, risk_profile: null } };
    expect(renderProfileSummary(bare, "hh_park")).toBe("**Household facts:** Combined total AUM is $7,000.00 across West Clearing and East Custody [hh_park]."+table);
    const partial = { ...profile, household: { ...profile.household, target_cash_pct: 5 } };
    expect(renderProfileSummary(partial, "hh_park")).not.toContain("Target allocation");
  });

  it("keeps identically typed accounts separate, including zero cash and a negative return", () => {
    const third=account("acct_c","East Custody","TFSA",1000,{cash_balance:0,ytd_return_pct:-2.15});
    const more={...profile,household:{...profile.household,total_aum:8000},accounts:[...profile.accounts,third]};
    const {state,evidence}=turn(["get_client_profile",more]);
    const answer=state.expand(line);
    expect(answer).toContain("| TFSA | East Custody | $1,000.00 | $0.00 | -2.15% | 2026-11-30 | [acct_c] |");
    expect(verifyFinancialClaims(answer,evidence).filter(c=>c.status==="verified")).toHaveLength(13);
  });

  it("withholds a profile with a missing, unsafe or foreign account field", () => {
    for(const bad of [{row_id:"acct_b"},{account_id:"acct_b"},{household_id:"hh_other"},{row_id:"acct_a] [hh_x",account_id:"acct_a] [hh_x"},
      {account_type:"TFSA | [acct_b]"},{ytd_return_pct:null},{cash_balance:undefined},{market_value:4000.001}]) {
      const record={...profile,accounts:[{...profile.accounts[0],...bad},profile.accounts[1]]};
      expect(turn(["get_client_profile",record]).state.expand(line)).toBe(absent);
    }
  });

  it("refuses records whose totals, custodians or dates disagree", () => {
    const household = (change: object) => ({ ...profile, household: { ...profile.household, ...change } });
    for (const bad of [household({ total_aum: 7100 }), household({ custodians: ["West Clearing"] }), household({ custodians: ["West Clearing", "North Trust"] }),
      household({ custodians: ["West Clearing", "East [hh_x] Custody"] }), household({ household_id: "hh_other" }), { ...profile, accounts: [] },
      { ...profile, accounts: [profile.accounts[0], account("acct_b", "East Custody", "TFSA", 3000, { as_of_date: "2026-10-31" })] },
      { ...profile, accounts: [profile.accounts[0], account("acct_b", "East Custody", "TFSA", 3000, { status: "closed" })] }]) {
      expect(() => renderProfileSummary(bad, "hh_park")).toThrow();
    }
  });

  it("is unavailable for another household, a failed refresh, a cut-off reply or a second copy", () => {
    const { state } = turn(["get_client_profile", profile]);
    for (const wrong of ["Portfolio profile for hh_other [hh_other]", "Portfolio profile for hh_park [hh_other]", "Portfolio profile for hh_park", "Portfolio profile for Ari Park"])
      expect(state.expand(wrong), wrong).toBe(absent);
    expect(state.expand(line, false)).toBe(absent);
    expect(state.expand(line + "\n" + line)).toBe(absent + "\n" + absent);
    for (const refresh of ["get_client_profile","prepare_portfolio_review","find_clients"])
      expect(turn(["get_client_profile", profile], [refresh, ""]).state.expand(line)).toBe(absent);
    for (const incomplete of [{has_more:true},{truncated:true},{partial_result:true},{error:"failed"}])
      expect(turn(["get_client_profile", {...profile,...incomplete}]).state.expand(line)).toBe(absent);
    const second = { ...profile, row_id: "hh_two", household: { ...profile.household, household_id: "hh_two" } };
    expect(turn(["get_client_profile", profile], ["get_client_profile", second]).state.expand(line)).toBe(absent);
    expect(turn(["search_notes", [note]]).state.expand(line)).toBe(absent);
  });

  it("never streams the control line, and leaves ordinary text alone", () => {
    const stream = new ReviewStream();
    const seen = [...("Hi.\n" + line + "\nPortfolio profiles vary.\nHousehold facts: none.")].map(c => stream.push(c)).join("") + stream.finishLine();
    expect(seen).toBe("Hi.\n\nPortfolio profiles vary.\nHousehold facts: none.");
  });
});
