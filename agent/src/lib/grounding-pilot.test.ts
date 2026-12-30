import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";

const profile = {
  row_id: "hh_scope", household_name: "Park Family",
  household: { household_id: "hh_scope", target_equity_pct: 70, target_fixed_income_pct: 20, target_cash_pct: 10 },
  accounts: [
    { account_id: "acct_left", custodian: "Harbour Clearing", account_type: "RRSP", market_value: 705.15, cash_balance: 45, as_of_date: "2025-05-14" },
    { account_id: "acct_right", custodian: "Northstar Custody", account_type: "Taxable", market_value: 201.75, cash_balance: 21, as_of_date: "2025-05-14" },
  ],
};
const review = { result_id: "computed_review_demo", household_id: profile.row_id, household_name: profile.household_name,
  custodians: ["Harbour Clearing", "Northstar Custody"],
  accounts: profile.accounts, total_aum: 906.90 };
function data(...records: unknown[]) {
  const map = new Map<string, Set<number>>();
  for (const record of records) extractEvidence(JSON.stringify(record),map);
  return map;
}

describe("financial claims in an advisor conversation", () => {
  it("keeps a target allocation label across a slash list without applying it to a new measure", () => {
    const claims = (line: string) => verifyFinancialClaims("- **Target allocation:** " + line + " [hh_scope]", data(profile));
    expect(claims("70% equity / 20% fixed income / 10% cash").map(c=>c.status))
      .toEqual(["verified","verified","verified"]);
    for (const tail of ["70% bonds","10% actual cash","10% cash actual","10% cash target or drift"]) {
      expect(claims("70% equity / 20% fixed income / " + tail)[2]?.status).not.toBe("verified");
    }
    for (const line of ["70% equity / 10% fixed income / 20% cash",
      "70% equity / actual 20% fixed income / 10% cash",
      "70% equity / 20% cash / 10% fixed income",
      "70% equity / 20 pp fixed income / 10% cash"]) {
      const row = claims(line);
      expect(row).toHaveLength(3);
      expect(row[1]?.status).not.toBe("verified");
      expect(row[2]?.status).not.toBe("verified");
    }
  });

  it("does not count conditional client membership as a household total", () => {
    const counts = (line:string) => verifyFinancialClaims(line,new Map());
    for (const conditional of [
      "If Park is one of your households under another name, clarify.",
      "If Emma & Owen Okafor are one of Sarah's clients rather than yours, I wouldn't have visibility into that household.",
      "- If Emma & Owen Okafor are one of Sarah's clients, I can't view their records.",
      "Note: if Park might be one of Marcus's households, I cannot confirm.",
      "Whether Emma & Owen Okafor are one of her clients is outside my access.",
      "In case they happen to be one of their clients, I wouldn't see them.",
    ]) {
      expect(counts(conditional), conditional).toEqual([]);
    }
    for (const line of [
      "One of your households has an account.",
      "If one of your households has an account, check it.",
      "There is one household in your book.",
      "If Park has two accounts, please confirm.",
      "Emma & Owen Okafor are one of Sarah's clients.",
      "One of Sarah's clients holds MSFT.",
      "If one of Sarah's clients has an account, check it.",
      "If there is one of your clients matching Okafor, clarify.",
      "If Sarah has one client named Okafor, I cannot see them.",
    ]) {
      expect(counts(line),line).toMatchObject([{kind:"count",status:"insufficient_evidence"}]);
    }
  });

  it("verifies account and custodian counts with review or comma-separated account citations", () => {
    const citedReview = verifyFinancialClaims(
      "The household holds two active accounts across two custodians [computed_review_demo].",
      data(review),
    );
    expect(citedReview).toMatchObject([
      { figure: "two active accounts", status: "verified", field: "accounts" },
      { figure: "two custodians", status: "verified", field: "custodians" },
    ]);
    const citedComma = verifyFinancialClaims(
      "The household holds two active accounts [acct_left, acct_right] across two custodians [computed_review_demo].",
      data(review),
    );
    expect(citedComma).toMatchObject([
      { figure: "two active accounts", status: "verified", reason: "distinct_records", sourceIds: ["acct_left", "acct_right"] },
      { figure: "two custodians", status: "verified", field: "custodians", sourceIds: ["computed_review_demo"] },
    ]);
    const uncited = verifyFinancialClaims(
      "The household holds two active accounts across two custodians.",
      data(review),
    );
    expect(uncited).toMatchObject([
      { figure: "two active accounts", status: "insufficient_evidence", reason: "uncited" },
      { figure: "two custodians", status: "insufficient_evidence", reason: "uncited" },
    ]);
  });

  it("keeps both account cash figures separate from market value", () => {
    const cash = (second:string,id:string) => verifyFinancialClaims(
      "Cash balances ($45 in the RRSP [acct_left] and " + second + " in the Taxable account [" + id + "]).", data(review));
    expect(cash("$21","acct_right").map(c=>c.field)).toEqual(["accounts.0.cash_balance","accounts.1.cash_balance"]);
    expect(cash("$201.75","acct_right")[1]?.status).toBe("unsupported");
    expect(cash("$45","acct_left")[1]?.status).not.toBe("verified");
    const unknown = "Cash balances ($45 in the RRSP [acct_left] and $21 in the IRA [acct_right]).";
    expect(verifyFinancialClaims(unknown,data(review))[1]?.status).not.toBe("verified");
  });

  it("retains an identical profile total only with matching account identities, day and amounts", () => {
    const claim = (record:unknown, first:unknown = profile) => verifyFinancialClaims(
      "Total active AUM is $906.90 [hh_scope].", data(first,record))[0];
    expect(claim(review)).toMatchObject({status:"verified",method:"sum"});
    const [a,b]=review.accounts;
    for (const bad of [
      {...review,accounts:[{...a,account_id:"acct_new"},b]},
      {...review,accounts:review.accounts.map(row=>({...row,as_of_date:"2025-05-15"}))},
      {...review,accounts:[{...a,market_value:700.15},{...b,market_value:206.75}]},
      {...review,accounts:[a]}, {...review,partial_result:true}, {...review,total_aum:800},
    ]) expect(claim(bad)?.status).not.toBe("verified");
    expect(claim(review,{result_id:"computed_clients_search",clients:[{household_id:"hh_scope",total_aum:906.9}]})?.status)
      .not.toBe("verified");
    expect(claim(review,{...profile,household_name:"Other"})?.status).not.toBe("verified");
  });

  it("checks signed subtraction only against one complete current review", () => {
    const line = "Market value difference (acct_left minus acct_right) is $503.40 [computed_review_demo].";
    const check = (text:string,...sources:unknown[])=>verifyFinancialClaims(text,data(...sources))[0];
    expect(check(line,review)).toMatchObject({status:"verified",method:"difference",
      sourceIds:["computed_review_demo","acct_left","acct_right"]});
    const reversed = line.replace("acct_left minus acct_right","acct_right minus acct_left");
    expect(check(reversed.replace("$","-$"),review)?.status).toBe("verified");
    for (const altered of [reversed,line.replace("acct_right","acct_left"),line.replace("$503.40","$705.15"),
      line.replace("$503.40","$503.41"),line.replace("acct_right","acct_other"),line.replace("minus","plus"),
      line.replace("[computed_review_demo]","[acct_left]")]) {
      expect(check(altered,review)?.status,altered).not.toBe("verified");
    }
    for (const bad of [
      {...review,truncated:true}, {...review,accounts:[...review.accounts,review.accounts[0]]},
      {...review,accounts:review.accounts.map((a,i)=>({...a,currency:i?"USD":"CAD"}))},
      {...review,accounts:review.accounts.map((a,i)=>({...a,household_id:i?"hh_other":"hh_scope"}))},
      {...review,accounts:review.accounts.map((a,i)=>({...a,as_of_date:i?"2025-05-14":"2025-05-15"}))},
      {...review,accounts:review.accounts.map(a=>({...a,status:"closed"}))},
      {...review,result_id:"computed_pgquery_demo"},
    ]) expect(check(line,bad)?.status).not.toBe("verified");
    expect(check(line,review,{...review,result_id:"computed_review_new"})?.status).not.toBe("verified");
    expect(check(line,review,{result_id:"computed_review_partial",household_id:profile.row_id,partial_result:true})?.status)
      .not.toBe("verified");
  });
});
