import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";

const review = {
  result_id:"computed_review_april", household_id:"hh_park", household_name:"Ari Park",
  total_aum:1000, custodians:["Lake Trust", "Bay Clearing"],
  accounts:[
    {account_id:"acct_a", custodian:"Lake Trust", market_value:500, ytd_return_pct:8, as_of_date:"2026-04-30"},
    {account_id:"acct_b", custodian:"Bay Clearing", market_value:300, ytd_return_pct:4, as_of_date:"2026-04-30"},
    {account_id:"acct_c", custodian:"Lake Trust", market_value:200, ytd_return_pct:4, as_of_date:"2026-04-30"},
  ],
};
const cite = "[computed_review_april]";
const list = "Lake Trust and Bay Clearing";
const basis = " (weighted by ending active account market value, not time-weighted)";
const returns = "Household Q2 review for Ari Park [hh_park]: total AUM is $1,000 "+cite+
  " spread across two custodians, "+list+" "+cite+", with a household-weighted YTD return of 6%"+basis+" "+cite+".";
const accounts = "Ari Park's household holds a total AUM of $1,000 "+cite+" across three active accounts with "+list+" "+cite+".";

function verify(line:string, data:object=review) {
  return verifyFinancialClaims(line,extractEvidence(JSON.stringify(data)));
}

describe("household claims adjoining a cited list of custodians",()=>{
  it("keeps the household return and active account count on their recomputed fields",()=>{
    for (const line of [
      returns, returns.replace(basis,"").replace("household-weighted","weighted"),
      accounts, accounts.replace("with "+list,"at Bay Clearing and Lake Trust"),
      accounts.replace("total AUM","total AUM as of 2026-04-30"),
    ]) {
      const claims = verify(line);
      expect(claims.map(c=>c.field),line).toEqual(line.includes("YTD")
        ? ["total_aum","custodians","weighted_ytd_return_pct"] : ["total_aum","accounts"]);
      expect(claims.every(c=>c.status==="verified" && c.sentence===line &&
        c.sourceIds.length===1 && c.sourceIds[0]===review.result_id)).toBe(true);
    }
  });

  it("distinguishes the number of custodians from an institution name",()=>{
    const line = "Total AUM is $1,000 across three active accounts with two custodians "+cite+".";
    for (const wording of [line,line.replace("with two","at 2")])
      expect(verify(wording).map(c=>c.field)).toEqual(["total_aum","accounts","custodians"]);
    for (const bad of [line.replace("two custodians","three custodians"),line.replace("three active","two active"),
      line.replace("$1,000","$700"),line.replace("two custodians","Other Custodians"),
      line.replace("two custodians","2,,, custodians"),line.replace("two custodians","two Other Custodians")])
      expect(verify(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("uses distinct institutions and account IDs independently for longer lists",()=>{
    const third = {...review,custodians:[...review.custodians,"Hill Custody"],
      accounts:review.accounts.map((a,i)=>i===2 ? {...a,custodian:"Hill Custody"} : a)};
    for (const line of [accounts,returns.replace("two custodians","three custodians")]) {
      const complete = line.replace(list,"Hill Custody, Lake Trust, and Bay Clearing");
      expect(verify(complete,third).at(-1)?.status).toBe("verified");
      expect(verify(line,third).at(-1)?.status).not.toBe("verified");
    }
  });

  it("does not reinterpret per-custodian counts or a different return metric as household totals",()=>{
    for (const line of [
      returns.replace("6%","4%"), returns.replace("YTD","annual"), returns.replace("ending","starting"),
      returns.replace("household-weighted","time-weighted"), returns.replace("household-weighted","Bay Clearing weighted"),
      returns.replace("hh_park","hh_other"), returns.replace("two custodians","three custodians"),
      accounts.replace("three active","two active"), accounts.replace("three active","three RRSP"),
      accounts.replace("with "+list,"at each of "+list),
    ]) expect(verify(line).at(-1)?.status,line).not.toBe("verified");
    expect(verify("Spread across two active accounts at Lake Trust "+cite+".")[0]?.field).toMatch(/^custodians\.\d+\.account_count$/);
  });

  it("requires an exhaustive, distinct list from the cited review and a matching household and date",()=>{
    for (const line of [returns,accounts]) {
      for (const wrong of [
        line.replace("Ari Park","Kai Lee"), line.replace(list,"Lake Trust"), line.replace(list,"Other Clearing"),
        line.replace(list,"Lake Trust and Lake Trust"), line.replace("total AUM","Bay Clearing total AUM"),
        line.replace("total AUM","RRSP total AUM"), line.replace("total AUM","prior total AUM"),
        line.replace("Bay Clearing","Hill Custody"), line.replace("total AUM","total AUM as of 2026-04-29"),
        line.replace(list+" "+cite,list+" [computed_review_other]"), line.replace(cite,"[computed_review_other]"),
      ]) expect(verify(wrong).at(-1)?.status,wrong).not.toBe("verified");
      expect(verify(line.replace("$1,000","$700"))[0]?.status).not.toBe("verified");
      for (const invalid of [
        {...review,custodians:["Lake Trust"]}, {...review,accounts:review.accounts.slice(1)},
        {...review,accounts:review.accounts.map((a,i)=>i===1 ? {...a,as_of_date:"2026-04-29"} : a)},
      ]) expect(verify(line,invalid).at(-1)?.status,line).not.toBe("verified");
    }
  });
});
