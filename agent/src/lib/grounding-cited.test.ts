import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "./grounding.js";

const review = {
  result_id:"computed_review_spring", household_id:"hh_park", household_name:"Ari Park",
  next_review_date:"2026-05-21", total_aum:1000, custodians:["Lake Trust", "Bay Clearing"],
  accounts:[
    {account_id:"acct_a", custodian:"Lake Trust", market_value:500, ytd_return_pct:8, as_of_date:"2026-04-30"},
    {account_id:"acct_b", custodian:"Bay Clearing", market_value:300, ytd_return_pct:4, as_of_date:"2026-04-30"},
    {account_id:"acct_c", custodian:"Lake Trust", market_value:200, ytd_return_pct:4, as_of_date:"2026-04-30"},
  ],
  allocation:{
    actual:{equity_value:410, fixed_income_value:330, cash_value:260},
    target:{equity_pct:55, fixed_income_pct:30, cash_pct:15},
  },
};

function check(text:string, data=review) {
  return verifyFinancialClaims(text+" ["+data.result_id+"]",extractEvidence(JSON.stringify(data)));
}

describe("allocation comparisons in prose",()=>{
  it("does not carry a heading's target into an actual, target and drift comparison",()=>{
    const data={...review,risk_profile:"balanced"};
    for(const text of [
      "Allocation drift vs. target (% of total AUM): equity is 41% actual vs. 55% target, a drift of -14 pp",
      "Actual vs. target weights (% of total AUM): equity 41% vs. 55% target, drift -14 pp",
      "Ari Park's current allocation is tilted well below the balanced target: equity sits at 41% versus a 55% target, a drift of -14 percentage points",
      "Ari Park's current allocation sits well below the balanced target: equity is 41% versus a 55% target, a drift of -14 percentage points",
    ]) {
      expect(check(text,data).map(c=>c.field)).toEqual(["allocation.actual.equity_pct","allocation.target.equity_pct","allocation.drift_pct.equity"]);
      if (text.includes("below")) {
        for(const bad of [text.replace("below","above"),text.replace("balanced","growth"),text.replace("Ari Park","Max Shore")])
          expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
      }
      for(const bad of [text.replace("41%","55%"),text.replace("55%","41%"),text.replace("-14","+14"),text.replace("equity","cash")])
        expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
    }
  });
  it("checks a supplementary tilt and a signed gap against the named asset",()=>{
    const cash="Cash is also overweight at 26% versus a 15% target, a drift of +11 percentage points";
    expect(check(cash).map(c=>c.status)).toEqual(["verified","verified","verified"]);
    for(const bad of [cash.replace("overweight","underweight"),cash.replace("26%","15%"),cash.replace("+11","-11")])
      expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
    const gap="The portfolio is running 14pp under its equity target";
    expect(check(gap)).toMatchObject([{status:"verified",value:-14,field:"allocation.drift_pct.equity"}]);
    for(const bad of [gap.replace("under","over"),gap.replace("14pp","+14pp"),gap.replace("equity","cash"),gap.replace("14pp","14%")])
      expect(check(bad)[0]?.status,bad).not.toBe("verified");
  });
  it("reads every asset in a parenthesized policy list only under the correct risk profile",()=>{
    const profile={...review,risk_profile:"balanced"};
    const line="Against their balanced target (55% equity / 30% fixed income / 15% cash)";
    expect(check(line,profile).map(c=>c.field)).toEqual(["allocation.target.equity_pct","allocation.target.fixed_income_pct","allocation.target.cash_pct"]);
    for(const bad of [line.replace("balanced","growth"),line.replace("15%","26%"),line.replace("30%","33%")])
      expect(check(bad,profile).some(c=>c.status!=="verified"),bad).toBe(true);
  });
  it("checks each parenthesized allocation and drift even when only the first pair has labels",()=>{
    const text="Equity allocation is running below target (actual 41% vs. target 55%, drift -14pp) while cash is running above target (26% vs. 15%, drift +11pp)";
    expect(check(text).map(c=>c.field)).toEqual(["allocation.actual.equity_pct","allocation.target.equity_pct","allocation.drift_pct.equity",
      "allocation.actual.cash_pct","allocation.target.cash_pct","allocation.drift_pct.cash"]);
    for(const bad of [text.replace("-14pp","+14pp"),text.replace("26% vs. 15%","15% vs. 26%"),text.replace("cash","fixed income"),
      text.replace("above","below"),text.replace("41%","55%")])
      expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("keeps risk labels separate from the last target and reads each signed gap against its own asset",()=>{
    const trust={...review,household_name:"Ari Park Trust",risk_profile:"balanced"};
    const intro="The trust's actual allocation sits well off its balanced target: equity is modestly underweight at 41% vs. a 55% target (-14 pp drift), and cash is substantially overweight at 26% vs. a 15% target (+11 pp drift)";
    const list="Her target allocation is 55% equity / 30% fixed income / 15% cash against a balanced risk profile [computed_review_spring], and current drift is -14pp equity, +3pp fixed income, +11pp cash";
    for (const text of [intro,list]) {
      expect(check(text,trust).map(c=>c.status)).toEqual(Array(6).fill("verified"));
      expect(check(text.replace("balanced","growth"),trust).some(c=>c.status!=="verified")).toBe(true);
    }
    for(const bad of [intro.replace("41%","55%"),intro.replace("overweight","underweight"),
      list.replace("+3pp","+11pp"),list.replace("+3pp","-3pp"),list.replace("15% cash","26% cash")])
      expect(check(bad,trust).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("checks trust-wide allocation, risk profile, actual weight and direction",()=>{
    const trust={...review,household_name:"Ari Park Trust",risk_profile:"balanced"};
    const text="Against the trust's balanced target, the portfolio is underweight equity by -14pp (actual 41% vs. target 55%)";
    expect(check(text,trust).map(c=>c.status)).toEqual(["verified","verified","verified"]);
    for(const bad of [text.replace("balanced","conservative"),text.replace("41%","55%"),text.replace("underweight","overweight")])
      expect(check(bad,trust).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(check(text,{...trust,household_name:"Ari Park"}).some(c=>c.status!=="verified")).toBe(true);
    const tilt="The current cash allocation (26%) is well above the stated target (15%)";
    expect(check(tilt).map(c=>c.status)).toEqual(["verified","verified"]);
    for(const bad of [tilt.replace("above","below"),tilt.replace("26%","15%"),tilt.replace("15%","26%")])
      expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("requires a complete custodian list before attributing AUM to the whole household",()=>{
    const text="The household holds active accounts at two custodians — Lake Trust and Bay Clearing — with total AUM of $1,000";
    expect(check(text).map(c=>c.status)).toEqual(["verified","verified"]);
    for(const bad of [text.replace("two","three"),text.replace("Lake Trust","Bay Clearing"),text.replace("Lake Trust","River Trust"),
      text.replace("$1,000","$500")]) expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("binds grouped trailing net flows to the closing review and verifies the signed components",()=>{
    const data={...review,cash_flows_12m:{period_end:"2026-04-30",net_flows:800,contributions:950,withdrawals:-150,dividends:40,dividend_count:3}};
    const line="Total AUM of $1,000 [computed_review_spring], with trailing 12-month net flows of $800 (contributions $950, withdrawals -$150) and dividends of $40";
    expect(check(line,data)[1]).toMatchObject({status:"verified",field:"cash_flows_12m.net_flows"});
    for(const bad of [line.replace("$800","$950"),line.replace("$950","$960"),line.replace("-$150","+$150"),
      line.replace("$950","$950 [txn_other]")]) expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("checks the summary and signs each gap independently of the last asset before the colon",()=>{
    const data={...review,allocation:{...review.allocation,target:{equity_pct:45,fixed_income_pct:40,cash_pct:15}}};
    const line="Against that target, the household is currently overweight cash and underweight fixed income: "+
      "cash is 11 pp above target, fixed income is 7 pp below target, and equity is 4 pp below target";
    const fields=["cash","fixed_income","equity"].map(a=>"allocation.drift_pct."+a);
    for(const text of [line,line.replace("11 pp","11 percentage points").replace("household","portfolio"),
      line.replace("overweight cash and underweight fixed income","underweight fixed income and overweight cash")]) {
      const claims=check(text,data);
      expect(claims.map(c=>c.field),text).toEqual(fields);
      expect(claims.map(c=>c.value)).toEqual([11,-7,-4]);
    }
    for(const bad of [line.replace("overweight","underweight"),line.replace("underweight","overweight"),
      line.replace("underweight fixed income","overweight cash"),line.replace("above","below"),
      line.replace("7 pp below","7 pp above"),line.replace("11 pp","-11 pp"),line.replace("4 pp","+4 pp"),
      line.replace("11 pp","7 pp"),line.replace("cash is","equity is"),line.replace("11 pp","11%"),
      line.replace("above target","above target last year"),line.replace("above target","above target for 2025"),
      line.replace("7 pp below target","7 pp below target in the RRSP"),line.replace("equity is","equity is not"),
      line.replace("11 pp above","11 pp less than"),line.replace("equity is 4 pp below","cash is 11 pp above")])
      expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(check(line,{...data,accounts:data.accounts.slice(1)}).some(c=>c.status!=="verified")).toBe(true);
  });

  it("keeps the policy label through a target that calls for a list of weights",()=>{
    const data={...review,risk_profile:"balanced"};
    const text="Ari Park's balanced target calls for 55% equity / 30% fixed income / 15% cash";
    expect(check(text,data).map(c=>c.field)).toEqual(["allocation.target.equity_pct","allocation.target.fixed_income_pct","allocation.target.cash_pct"]);
    for(const bad of [text.replace("30%","33%"),text.replace("15%","26%"),text.replace("15% cash","55% equity"),
      text.replace("balanced","growth"),text.replace("Ari Park","Bea Lane"),text.replace("target","actual")])
      expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("checks both qualitative tilts and scopes the following comparisons to each asset",()=>{
    const data={...review,allocation:{...review.allocation,target:{equity_pct:45,fixed_income_pct:40,cash_pct:15}}};
    const text="Its current allocation is running under-weight fixed income and significantly over-weight cash: fixed income is 33% actual vs. 40% target, a drift of -7 pp [computed_review_spring], while cash sits at 26% actual vs. 15% target, a drift of +11 pp";
    expect(check(text,data).map(c=>c.status)).toEqual(Array(6).fill("verified"));
    for(const bad of [text.replace("under-weight","overweight"),text.replace("over-weight","underweight"),
      text.replace("over-weight cash","over-weight fixed income"),text.replace("-7","+7"),text.replace("+11","-11"),
      text.replace("33%","40%"),text.replace("15%","26%")])
      expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("binds a bare target between an explicitly labelled actual and signed drift",()=>{
    const data={...review,allocation:{...review.allocation,target:{equity_pct:43,fixed_income_pct:42,cash_pct:15}}};
    const text="Equity is close to target at 41% actual vs. 43%, a drift of -2 pp";
    expect(check(text,data).map(c=>c.field)).toEqual(["allocation.actual.equity_pct","allocation.target.equity_pct","allocation.drift_pct.equity"]);
    for(const bad of [text.replace("41%","43%"),text.replace("43%","41%"),text.replace("Equity","Cash"),
      text.replace("-2","+2"),text.replace("-2 pp","-2%"),text.replace("43%","42%")])
      expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(verifyFinancialClaims(text,extractEvidence(JSON.stringify(data))).every(c=>c.reason==="uncited")).toBe(true);
  });

  it("keeps the final asset in a target list when the list is the subject of a verb",()=>{
    const data={...review,risk_profile:"balanced"};
    const line="The portfolio holds more cash than the stated target allocation of 55% equity / 30% fixed income / 15% cash calls for";
    const fields=["equity","fixed_income","cash"].map(a=>"allocation.target."+a+"_pct");
    expect(check(line,data).map(c=>c.field)).toEqual(fields);
    const summary="This is a more conservative posture than the stated target allocation of 55% equity / 30% fixed income / 15% cash calls for";
    const prose=verifyFinancialClaims(summary+" ["+data.result_id+"].",extractEvidence(JSON.stringify(data)));
    expect(prose.map(c=>c.field)).toEqual(fields);
    const reordered="The portfolio differs from what the target mix of 15% cash, 55% equity and 30% fixed income calls for";
    expect(check(reordered,data).map(c=>c.field)).toEqual([fields[2],fields[0],fields[1]]);
    for(const bad of [line.replace("15%","26%"),line.replace("15%","30%"),line.replace("15%","15 pp"),
      line.replace("15% cash","15% equity"),line.replace("15% cash","30% fixed-income"),
      line.replace("target allocation","actual allocation"),
      line.replace("cash calls for","cash return calls for"),line.replace("cash calls for","cash calls for higher returns"),
      line.replace("fixed income","fixed income fees")])
      expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(verifyFinancialClaims(line,extractEvidence(JSON.stringify(data))).every(c=>c.reason==="uncited")).toBe(true);
  });

  it("checks the profile and qualitative tilts before binding each signed gap after a colon",()=>{
    const data={...review,risk_profile:"balanced"};
    const line="Against its balanced target, the portfolio is running light on equity and heavy on cash: "+
      "fixed income is over target by +3pp, equity is under target by -14pp, and cash is over target by 11pp";
    const fields=["fixed_income","equity","cash"].map(a=>"allocation.drift_pct."+a);
    expect(check(line,data).map(c=>c.field)).toEqual(fields);
    const alternate=line.replace("light on equity and heavy on cash","heavy on cash and light on equity")
      .replace("-14pp","14 percentage points");
    expect(check(alternate,data).map(c=>c.value)).toEqual([3,-14,11]);
    expect(check(alternate,data).map(c=>c.field)).toEqual(fields);
    for(const bad of [line.replace("balanced","growth"),line.replace("light","heavy"),line.replace("heavy","light"),
      line.replace("light on equity","heavy on cash"),line.replace("+3pp","+11pp"),line.replace("-14pp","+14pp"),
      line.replace("over target by +3","under target by +3"),line.replace("under target by -14","over target by -14"),
      line.replace("-14pp","-14pp over target"),
      line.replace("over target by 11","under target by 11"),line.replace("+3pp","30%"),line.replace("fixed income is","cash is")])
      expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(check(line,review).some(c=>c.status!=="verified")).toBe(true);
    expect(check(line,{...data,accounts:data.accounts.slice(1)}).some(c=>c.status!=="verified")).toBe(true);
  });

  it("checks the equity gap after a fixed income and cash overview, even with a final citation",()=>{
    const data={...review,risk_profile:"conservative",allocation:{...review.allocation,
      target:{equity_pct:45,fixed_income_pct:40,cash_pct:15}}};
    const line="Against its conservative target, the portfolio is running light on fixed income and heavy on cash: "+
      "equity is under target by -4pp, fixed income is under target by -7pp, and cash is over target by 11pp";
    const claims=check(line,data);
    expect(claims.map(c=>c.field)).toEqual(["equity","fixed_income","cash"].map(a=>"allocation.drift_pct."+a));
    expect(claims.every(c=>c.method==="difference" && c.sourceIds[0]===review.result_id)).toBe(true);
    expect(check(line.replace("-4pp","-7pp"),data)[0]?.status).not.toBe("verified");
  });

  it("keeps a weight labelled actual separate from its direction, target and percentage point gap",()=>{
    const line="Fixed income is overweight at 33% actual versus 30% target (+3 pp), and cash is overweight at 26% actual versus 15% target (+11 pp)";
    expect(check(line).map(c=>c.field)).toEqual(["allocation.actual.fixed_income_pct","allocation.target.fixed_income_pct",
      "allocation.drift_pct.fixed_income","allocation.actual.cash_pct","allocation.target.cash_pct","allocation.drift_pct.cash"]);
    for (const bad of [line.replace("overweight","underweight"),line.replace("at 33%","by 33%"),
      line.replace("33% actual","30% actual"),line.replace("30% target","33% target"),line.replace("26% actual","33% actual"),
      line.replace("+11 pp","-11 pp"),line.replace("Fixed income","Cash"),line.replace("33% actual","33 pp actual")])
      expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("checks each direction before separating the overview from the signed gaps",()=>{
    const data={...review,risk_profile:"balanced"};
    const line="Their actual equity allocation sits well below the balanced target, with fixed income and cash both overweight relative to target — "+
      "equity is -14 pp under target, fixed income is +3 pp over, and cash is +11 pp over";
    expect(check(line,data).map(c=>c.field)).toEqual(["allocation.drift_pct.equity","allocation.drift_pct.fixed_income","allocation.drift_pct.cash"]);
    for (const bad of [line.replace("below","above"),line.replace("balanced","growth"),line.replace("overweight","underweight"),
      line.replace("and cash both","and equity both"),line.replace("and cash both","and fixed income both"),
      line.replace("equity is","cash is"),line.replace("-14","+14"),line.replace("under target","over target"),
      line.replace("3 pp over","3 pp under"),line.replace("11 pp over","11 pp under"),line.replace("+11","+10")])
      expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
  });

  it("treats the weight after a profile target heading as the actual for the repeated asset",()=>{
    const data={...review,household_name:"Ari & Bo Park",risk_profile:"balanced"};
    const line="The Parks' actual allocation is significantly underweight equity versus their balanced target: equity sits at 41% against a 55% target, a drift of -14pp";
    const claims=check(line,data);
    expect(claims.map(c=>c.field)).toEqual(["allocation.actual.equity_pct","allocation.target.equity_pct","allocation.drift_pct.equity"]);
    expect(claims.every(c=>c.status==="verified" && c.sourceIds[0]===review.result_id)).toBe(true);
    const cash="Ari & Bo Park’s allocation is overweight cash vs. the balanced target: cash stands at 26% versus a 15% target, a drift of +11pp";
    expect(check(cash,data).map(c=>c.status)).toEqual(["verified","verified","verified"]);
    for(const bad of [
      line.replace("41%","55%"),line.replace("55%","41%"),line.replace("-14pp","+14pp"),
      line.replace("equity sits","cash sits"),line.replace("underweight","overweight"),
      line.replace("balanced","growth"),line.replace("Parks","Lees"),line.replace("actual","RRSP"),
      line.replace("actual","Lake Trust"),line.replace("actual","2025-01-01"),
      line.replace("41%","41% of invested assets"),cash.replace("overweight","underweight"),
    ]) expect(check(bad,data).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(check(line,{...data,accounts:data.accounts.slice(1)})[0]?.status).not.toBe("verified");
    expect(check(line,review)[0]?.status).not.toBe("verified");
  });

  it("applies a shared direction to both point differences, never to the adjacent policy target",()=>{
    const line="Equity is underweight by -14pp against the 55% target, while fixed income (+3pp vs. 30% target) and cash (+11pp vs. 15% target) are both substantially overweight";
    expect(check(line).map(c=>c.field)).toEqual(["equity","fixed_income","cash"].flatMap(a=>
      ["allocation.drift_pct."+a,"allocation.target."+a+"_pct"]));
    for (const bad of [
      line.replace("overweight","underweight"),line.replace("+11pp","-11pp"),line.replace("+3pp","+11pp"),
      line.replace("+3pp","+3%"),line.replace("15% target","26% target"),line.replace("30% target","15% target"),
      line.replace("15% target","15% actual"),line.replace("cash","fixed income"),line.replace("cash","RRSP cash"),
      line.replace("fixed income","Bay Clearing fixed income"),line.replace("fixed income","Ray Li's fixed income"),
    ]) expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
    const negative = "Equity (-14pp versus 55% target) and cash (-4pp vs 30% target) are both underweight";
    const data = {...review,allocation:{...review.allocation,target:{equity_pct:55,fixed_income_pct:15,cash_pct:30}}};
    expect(check(negative,data).map(c=>c.value)).toEqual([-14,55,-4,30]);
    expect(check(negative,data).every(c=>c.status==="verified")).toBe(true);
    expect(check(line,{...review,accounts:review.accounts.slice(0,2)}).some(c=>c.status!=="verified")).toBe(true);
  });

  it("keeps a household allocation separate from a preceding, fully cited custodian list",()=>{
    const line="Ari Park's household review [computed_review_spring] shows total AUM of $1,000 across two custodians, Lake Trust and Bay Clearing [computed_review_spring], with equity running below target (41% actual vs 55% target, -14pp drift) and cash above target (26% actual vs 15% target, +11pp drift)";
    expect(check(line).map(c=>c.field)).toEqual(["total_aum","custodians",...["equity","cash"].flatMap(a=>
      ["allocation.actual."+a+"_pct","allocation.target."+a+"_pct","allocation.drift_pct."+a])]);
    for (const bad of [
      line.replace("Bay Clearing","Lake Trust"),line.replace("Bay Clearing","Other Clearing"),
      line.replace("Lake Trust and ",""),line.replace("two custodians","three custodians"),
      line.replace("with equity","with RRSP equity"),line.replace("with equity","with Bay Clearing equity"),
      line.replace("with equity","with 2025-01-01 equity"),line.replace("with equity","with equity of invested assets"),
      line.replace("Ari Park","Ray Li"),line.replace("below","above"),line.replace("-14pp","+14pp"),
      line.replace("41% actual vs 55% target","55% actual vs 41% target"),line.replace("equity","fixed income"),
      line.replace("Bay Clearing [computed_review_spring]","Bay Clearing [computed_review_other]"),
    ]) expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(check(line.replace("Ari Park","Ray Li")).find(c=>c.figure==="41%")?.status).not.toBe("verified");
    const partial = {...review, accounts:review.accounts.slice(1)};
    expect(check(line,partial).find(c=>c.figure==="41%")?.status).not.toBe("verified");
  });

  it("binds each parenthesized pair to the asset and its signed drift",()=>{
    const line="Equity is under-weighted by 14 pp (41% actual vs. 55% target), while fixed income is over-weighted by 3 pp (33% vs. 30% target) and cash is overweight by 11 pp (26% vs. 15% target)";
    const claims=check(line);
    expect(claims.map(c=>c.value)).toEqual([-14,41,55,3,33,30,11,26,15]);
    expect(claims.map(c=>c.field)).toEqual(["equity","fixed_income","cash"].flatMap(a=>
      ["allocation.drift_pct."+a,"allocation.actual."+a+"_pct","allocation.target."+a+"_pct"]));
    for (const bad of ["over-weighted by 14 pp","under-weighted by +14 pp","under-weighted by 14%","under-weighted by 13 pp"])
      expect(check(line.replace("under-weighted by 14 pp",bad)).some(c=>c.status!=="verified"),bad).toBe(true);
    for (const bad of ["30% vs. 33%","26% vs. 30%","33% vs. 15%"])
      expect(check(line.replace("33% vs. 30%",bad)).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(check("Cash return (26% vs. 15% target)")[0]?.status).not.toBe("verified");
  });

  it("applies above and below to the point difference without negating the target",()=>{
    const below="Equity is significantly underweight, drifting -14 pp below the 55% target";
    const above="Cash is substantially overweight, drifting +11 pp above the 15% target";
    for (const good of [below,above]) expect(check(good).map(c=>c.status)).toEqual(["verified","verified"]);
    for (const bad of [below.replace("below","above"),above.replace("above","below"),
      below.replace("-14","+14"),above.replace("15%","26%"),above.replace("Cash","Equity")])
      expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });
});

describe("a household summary with an explicit custodian list",()=>{
  const names = "two custodians (Lake Trust, Bay Clearing)";
  const totals = "Total AUM across **"+names+"** spanning three active accounts is $1,000.";
  it("requires a complete account to custodian mapping before using a household count",()=>{
    const line="Total AUM is $1,000 [computed_review_spring], held across three active accounts at two custodians (Lake Trust acct_a, Bay Clearing acct_b, Lake Trust acct_c)";
    expect(check(line).map(c=>c.field)).toEqual(["total_aum","accounts","custodians"]);
    for(const bad of [line.replace("acct_a","acct_b"),line.replace("acct_b","acct_missing"),
      line.replace("Lake Trust acct_c","Bay Clearing acct_c"),line.replace(", Lake Trust acct_c",""),
      line.replace("three active","two active"),line.replace("two custodians","three custodians")])
      expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });
  it("checks both named custodians before matching the household account count",()=>{
    const line="Spread across three active accounts at Bay Clearing and Lake Trust (two custodians)";
    expect(check(line).map(c=>c.field)).toEqual(["accounts","custodians"]);
    for(const bad of [line.replace("Lake Trust","Other"),line.replace("Lake Trust","Bay Clearing"),
      line.replace("three","one"),line.replace("two custodians","four custodians")])
      expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });
  it("keeps the account count, AUM and return at household scope",()=>{
    expect(check(totals.slice(0,-1)).map(c=>c.field)).toEqual(["custodians","accounts","total_aum"]);
    const line = "Total active AUM is $1,000 across three active accounts with "+names+", weighted YTD return 6%";
    expect(check(line).map(c=>c.field)).toEqual(["total_aum","accounts","custodians","weighted_ytd_return_pct"]);
    expect(check("Ari Park holds three active accounts across "+names+", with total AUM of $1,000").at(-1)?.field).toBe("total_aum");
    for (const bad of [line.replace("three","two"),line.replace("6%","4%"),line.replace("$1,000","$700"),
      line.replace("Bay Clearing","Lake Trust"),line.replace("Bay Clearing","West"),line.replace("AUM","cash balance"),
      line.replace("two custodians","three custodians"),"Other Person's "+line])
      expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(check(totals.slice(0,-1),{...review,accounts:review.accounts.slice(0,2)}).at(-1)?.status).not.toBe("verified");
  });
  it("retains a specific custodian's scope outside the list",()=>{
    expect(check("Bay Clearing: $300 across 1 active account").map(c=>c.status)).toEqual(["verified","verified"]);
    expect(check("Bay Clearing: $1,000 across 3 active accounts").every(c=>c.status!=="verified")).toBe(true);
  });
  it("distinguishes the scheduled review from a common account valuation date",()=>{
    const s="Next review 2026-05-21, all three accounts valued as of 2026-04-30, total active AUM $1,000 across "+names;
    expect(check(s).map(c=>c.field)).toEqual(["accounts","total_aum","custodians"]);
    for(const bad of [s.replace("04-30","04-29"), s.replace("05-21","05-22"), s.replace("Next review","As of")])
      expect(check(bad).every(c=>c.status!=="verified"),bad).toBe(true);
  });
});

describe("search offers",()=>{
  it("exempts an exact search term in a rejected hit, never an affirmative finding",()=>{
    const request="Search my notes for a property sale or $32,000 proceeds.";
    const line="The hits returned (planning notes) are unrelated to a property sale or $32,000 proceeds";
    const status=(s:string,q=request)=>verifyFinancialClaims(s,new Map(),q)[0]?.status;
    expect(status(line+".")).toBe("user_input");
    expect(status(line+" — they're generic notes, so I'm omitting them as unrelated.")).toBe("user_input");
    for(const bad of [line.replace("unrelated","related"),line.replace("32,000","33,000"),line+" that were paid.",
      line+" — they are confirmed as deposited but unrelated.",line.replace("proceeds","contributions")])
      expect(status(bad),bad).not.toBe("user_input");
    expect(status(line,request.replace("proceeds","balance"))).not.toBe("user_input");
  });

  it("recognizes user-supplied terms in a quoted list without exempting findings",()=>{
    const ask="Search my notes for a property sale or $32,000 proceeds.";
    const line='This was a book-wide search on the terms "property sale" and "$32,000 proceeds" across meeting notes and emails — it found no matching record.';
    const status=(s:string)=>verifyFinancialClaims(s,new Map(),ask).map(c=>c.status);
    expect(status("None of the results mention $32,000. "+line)).toEqual(["user_input","user_input"]);
    for(const ending of ["returned no matches.","found no match."])
      expect(status('A search using the term “$32,000 proceeds” '+ending)).toEqual(["user_input"]);
    expect(status(line+" The proceeds were $32,000.")).toEqual(["user_input","insufficient_evidence"]);
    expect(status('The proceeds were $32,000, per a search using the term "$32,000 proceeds".'))
      .toEqual(["insufficient_evidence","user_input"]);
    for(const bad of [line.replace("32,000","32,001"),line.replace("$32,000","US$32,000"),line.replace("$32,000","-$32,000"),
      line.replace("proceeds","withdrawal"),line.replace('proceeds"','proceeds'),line.replace("and","found"),
      'The note confirms "$32,000 proceeds".','The search on the terms "property sale" returned "$32,000 proceeds".',
      'The search on the terms "property sale" and "$32,000 proceeds" confirmed that payment.'])
      expect(status(bad),bad).toEqual(["insufficient_evidence"]);
  });

  it("matches a requested amount in an offer to check profile and activity, never a finding",()=>{
    const ask="Search the notes for a $32,000 transaction.";
    const line="If you tell me the name, I can check that household's profile and activity directly for a $32,000 transaction.";
    const status=(s:string)=>verifyFinancialClaims(s,new Map(),ask)[0]?.status;
    expect(status(line)).toBe("user_input");
    expect(status(line.replace("can check","can search the notes or check"))).toBe("user_input");
    const deposit="I can check their profile and transaction history directly for a property sale or a $32,000 deposit.";
    expect(status(deposit)).toBe("user_input");
    for(const bad of [deposit.replace("32,000","32,001"),deposit.replace("$32,000","US$32,000"),
      deposit.replace("$32,000","-$32,000"),deposit.replace("can check","checked"),
      deposit.replace("a property sale or a","a sale and found a"),deposit.replace("deposit.","deposit that cleared.")])
      expect(status(bad),bad).toBe("insufficient_evidence");
    for(const bad of [line.replace("32,000","32,001"),line.replace("directly for","confirmed"),
      line.replace("profile and activity directly for","profile and found"),"The activity shows a $32,000 transaction.",
      "I can check the profile and activity directly for a $32,000 transaction that was confirmed."])
      expect(status(bad),bad).toBe("insufficient_evidence");
  });
});

describe("allocation labels in cited prose",()=>{
  it("checks positive actual weights independently of the direction of drift",()=>{
    const line="- **Equity is significantly underweight:** actual 41% vs. target 55%, a drift of ‑14 pp";
    expect(check(line).map(c=>[c.field,c.value])).toEqual([
      ["allocation.actual.equity_pct",41],["allocation.target.equity_pct",55],["allocation.drift_pct.equity",-14],
    ]);
    for(const bad of [line.replace("41%","55%"),line.replace("41%","-41%"),line.replace("55%","41%"),
      line.replace("‑14","+14"),line.replace("‑14 pp","‑14%"),line.replace("underweight","overweight")])
      expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(check("Cash is above target: actual 26% vs. target 15%, a drift of +11 pp")[0]?.field).toBe("allocation.actual.cash_pct");
    expect(check("Fixed income is close to target: actual 33% vs. target 30%, a drift of +3 pp")[0]?.field).toBe("allocation.actual.fixed_income_pct");
    expect(check("Equity: 41% actual vs. 55% target → drift of -14 pp").map(c=>c.status)).toEqual(["verified","verified","verified"]);
    expect(check("Equity is underweight by 14%")[0]?.status).not.toBe("verified");
  });
  it("binds each parenthesis to its own asset and measure",()=>{
    const pair="Fixed income (33% vs. 30% target, +3 pp) and cash (26% vs. 15% target, +11 pp) are both overweight";
    expect(check(pair).map(c=>c.field)).toEqual(["allocation.actual.fixed_income_pct","allocation.target.fixed_income_pct",
      "allocation.drift_pct.fixed_income","allocation.actual.cash_pct","allocation.target.cash_pct","allocation.drift_pct.cash"]);
    for(const bad of [pair.replace("15%","30%"),pair.replace("+3 pp","+11 pp"),pair.replace("+11 pp","+3 pp"),
      pair.replace("cash","equity"),pair.replace("26%","15%"),pair.replace("30%","33%")])
      expect(check(bad).some(c=>c.status!=="verified"),bad).toBe(true);
    expect(check("Cash is +11 pp over target while equity (-14 pp) and fixed income (+3 pp) differ").map(c=>c.field))
      .toEqual(["allocation.drift_pct.cash","allocation.drift_pct.equity","allocation.drift_pct.fixed_income"]);
  });
});

it("does not count the year of a dated review as the number of reviews",()=>{
  expect(verifyFinancialClaims("In an April 2026 retirement cash-flow review, 3 accounts were discussed.",new Map()).map(c=>c.figure)).toEqual(["3 accounts"]);
  for(const s of ["April 2026 retirement reviews", "2026 retirement reviews", "April 2026 accounts", "2026 technical review"])
    expect(verifyFinancialClaims(s,new Map()),s).toHaveLength(1);
});

describe("cash flow explanations",()=>{
  const activity = {
    household_id:"hh_park", household_name:"Ari Park", result_id:"computed_activity_apr",
    period:{start:"2026-04-01",end:"2026-05-01",end_inclusive:false},
    totals:{contributions:600,withdrawals:-100}, transactions:[
      {row_id:"txn_in",txn_type:"contribution",amount:600,account_type:"RRSP",txn_date:"2026-04-03"},
      {row_id:"txn_out",txn_type:"withdrawal",amount:-100,account_type:"Taxable",txn_date:"2026-04-04"},
    ],
  };
  const may={...activity,result_id:"computed_activity_may",
    period:{start:"2026-05-01",end:"2026-06-01",end_inclusive:false},
    totals:{contributions:900,withdrawals:0},transactions:[
      {row_id:"txn_a",txn_type:"contribution",amount:650,account_type:"RRSP",txn_date:"2026-05-04"},
      {row_id:"txn_b",txn_type:"contribution",amount:250,account_type:"TFSA",txn_date:"2026-05-21"},
    ]};
  const evidence=extractEvidence(JSON.stringify(may),extractEvidence(JSON.stringify(activity)));
  const verify=(s:string)=>verifyFinancialClaims(s,evidence);
  it("distinguishes a dated deposit from the preceding monthly total",()=>{
    const line="May contributions totaled $900 — a $650 RRSP contribution on 2026-05-04 and a $250 TFSA lump-sum on 2026-05-21 [computed_activity_may].";
    expect(verify(line).map(c=>c.field)).toEqual(["totals.contributions","transactions.0.amount","transactions.1.amount"]);
    for(const bad of [line.replace("RRSP","TFSA"),line.replace("May","June"),line.replace("05-04","05-21"),
      line.replace("$650","$900"),line.replace("$900","$650"),line.replace("RRSP contribution","RRSP withdrawal")])
      expect(verify(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });
  it("separates the net, a labelled contribution and a withdrawal",()=>{
    const line="In April 2026, net cash flow was +$500 ($600 RRSP contribution less a $100 withdrawal) [computed_activity_apr].";
    expect(verify(line).map(c=>[c.value,c.field])).toEqual([[500,"totals.net_flows"],[600,"transactions.0.amount"],[-100,"transactions.1.amount"]]);
    const split = {...activity, transactions:[activity.transactions[0],
      {...activity.transactions[1],amount:-40},{...activity.transactions[1],amount:-60,row_id:"txn_extra"}]};
    for(const record of [split,{...activity,transactions_truncated:true}]) {
      const claims=verifyFinancialClaims(line,extractEvidence(JSON.stringify(record)));
      expect(claims[2]?.status).not.toBe("verified");
    }
    for(const bad of [line.replace("RRSP","TFSA"),line.replace("April","May"),line.replace("$100","$500"),
      line.replace("+$500","+$600"),line.replace("withdrawal","contribution"),line.replace("$600","$500")])
      expect(verify(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });
  it("keeps the account, date and row ID of each contribution",()=>{
    const line="May 2026: RRSP contribution of $650 on 2026-05-04 [txn_a] plus a TFSA contribution of $250 on 2026-05-21 [txn_b].";
    expect(verify(line).map(c=>c.sourceIds)).toEqual([["txn_a"],["txn_b"]]);
    for(const bad of [line.replace("txn_a","txn_b"),line.replace("TFSA","RRSP"),line.replace("05-21","05-04"),
      line.replace("650","250"),line.replace("May","April"),line.replace("RRSP contribution","RRSP withdrawal")])
      expect(verify(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });
  it("treats a deposit described as the purpose of a withdrawal separately from a contribution",()=>{
    const line="A $100 taxable-account withdrawal for a moving deposit on 2026-04-04 [txn_out].";
    expect(verify(line)[0]).toMatchObject({status:"verified",value:-100,field:"transactions.1.amount"});
    for(const bad of [line.replace("withdrawal","contribution"),line.replace("04-04","04-03"),line.replace("taxable","RRSP"),
      line.replace("txn_out","txn_in"),line.replace("$100","+$100")]) expect(verify(bad)[0]?.status,bad).not.toBe("verified");
  });
  it("checks both operands of a net inflow comparison in subject order",()=>{
    const line="May's net inflow was $400 higher than April's ($900 vs. $500) [computed_activity_may][computed_activity_apr].";
    expect(verify(line).map(c=>c.field)).toEqual(["totals.net_flows","totals.net_flows","totals.net_flows"]);
    for(const bad of [line.replace("$500","$600"),line.replace("$900 vs. $500","$500 vs. $900"),
      line.replace("higher","lower"),line.replace("May","April"),line.replace("net inflow","net inflow fees")])
      expect(verify(bad).some(c=>c.status!=="verified"),bad).toBe(true);
  });
});

describe("subjects in profiles and cited documents",()=>{
  it("distinguishes a place name in the cited address from a client",()=>{
    const address = "19 Hill St, King's Bay, NL";
    const profile = {row_id:"hh_park",household_name:"Ari Park",household:{household_id:"hh_park",address,
      target_equity_pct:55,target_fixed_income_pct:30,target_cash_pct:15}};
    const text = "- Address on file: "+address+" — risk profile: balanced (target 55% equity / 30% fixed income / 15% cash) [hh_park]";
    const verify=(s:string)=>verifyFinancialClaims(s,extractEvidence(JSON.stringify(profile)));
    expect(verify(text).map(c=>c.field)).toEqual(["household.target_equity_pct","household.target_fixed_income_pct","household.target_cash_pct"]);
    for (const bad of [text.replace("55%","30%"),text.replace("King's Bay","Ben's"),text.replace("risk profile","Ben's risk profile")])
      expect(verify(bad)[0]?.status,bad).not.toBe("verified");
  });

  it("allows a beneficiary named in the family note even if a different client shares the given name",()=>{
    const note={row_id:"note_park",household_id:"hh_park",household_name:"Ari Park",
      snippet:"Lee was admitted to university. Estimated tuition and residence for Lee will be $15,500 per year."};
    const other={row_id:"note_liu",household_id:"hh_liu",household_name:"Lee Liu",snippet:"Review portfolio."};
    const line="Lee's admission, with estimated tuition and residence of $15,500/year [note_park].";
    const question="Draft a message to Ari Park about Lee's tuition.";
    const verify=(s:string, q=question, row=note)=>verifyFinancialClaims(s,extractEvidence(JSON.stringify([other,row])),q)[0];
    expect(verify(line)).toMatchObject({status:"verified",sourceIds:["note_park"]});
    for(const bad of [line.replace("Lee's","Ben's"),line.replace("Lee's","Lee Liu's"),line.replace("year","month"),
      line.replace("note_park","note_liu"),line.replace("15,500","15,501")]) expect(verify(bad)?.status,bad).not.toBe("verified");
    expect(verify(line,question.replace("Ari Park","Lee Liu"))?.status).not.toBe("verified");
    expect(verify(line,question.replace("Ari Park","Ari Parker"))?.status).not.toBe("verified");
    expect(verify(line,question.replace("Lee's","Ashlee's"))?.status).not.toBe("verified");
    expect(verify(line,question,{...note,snippet:note.snippet.replaceAll("Lee","Ben")})?.status).not.toBe("verified");
  });

  it("does not certify transactions from meeting notes",()=>{
    const evidence=extractEvidence(JSON.stringify({row_id:"note_a",excerpt:"I contributed $600 in April."}));
    for(const s of ["The client mentioned contributing $600 in April","The client contributed $600","There was a $600 contribution"])
      expect(verifyFinancialClaims(s+" [note_a]",evidence)[0]?.status,s).not.toBe("verified");
  });

  it("verifies multi-account contributions and withdrawals only against complete reconciled ledger activity",()=>{
    const note={row_id:"note_checkin",household_id:"hh_park",household_name:"Ari Park",
      meeting_date:"2026-06-12",title:"Pre-Review Check-In",
      excerpt:"Ari Park: I put $900 across my RRSP and TFSA in May."};
    const may={
      household_id:"hh_park",household_name:"Ari Park",result_id:"computed_activity_may2",
      period:{start:"2026-05-01",end:"2026-06-01",end_inclusive:false},
      totals:{contributions:900,withdrawals:-300,net_flows:600},
      transactions_truncated:false,
      transactions:[
        {row_id:"txn_1",transaction_id:"txn_1",txn_type:"contribution",amount:650,account_type:"RRSP",txn_date:"2026-05-04"},
        {row_id:"txn_2",transaction_id:"txn_2",txn_type:"contribution",amount:250,account_type:"TFSA",txn_date:"2026-05-19"},
        {row_id:"txn_3",transaction_id:"txn_3",txn_type:"withdrawal",amount:-200,account_type:"Taxable",txn_date:"2026-05-11"},
        {row_id:"txn_4",transaction_id:"txn_4",txn_type:"withdrawal",amount:-100,account_type:"RRSP",txn_date:"2026-05-25"},
      ],
    };
    const ev=extractEvidence(JSON.stringify(may),extractEvidence(JSON.stringify(note)));
    const verify=(s:string, data=ev)=>verifyFinancialClaims(s,data,"Review Ari Park's profile.","2026-06-30");

    // Positive controls: contributing/withdrawing gerunds, multi-account sums, verified meeting date header
    const confirmed="She mentioned contributing across her RRSP and TFSA in May, which May activity confirms totaled $900 in contributions [computed_activity_may2].";
    const deposit="She mentioned putting money into her RRSP and TFSA in May, which the ledger confirms as $900 in total contributions for that month [computed_activity_may2].";
    const recap="She mentioned contributing across her RRSP and TFSA in May, which is confirmed in the ledger as $900 in contributions that month [computed_activity_may2].";
    for(const line of [deposit,recap]){
      expect(verify(line)).toMatchObject([{status:"verified",method:"sum",field:"transactions.amount"}]);
      for(const bad of [line.replace("TFSA","RRSP"),line.replace("TFSA","Taxable"),line.replace("May","April"),
        line.replace("$900","$600"),line.replace("computed_activity_may2","note_checkin")])
        expect(verify(bad)[0]?.status,bad).not.toBe("verified");
    }
    extractEvidence(JSON.stringify({...review,holdings:[{symbol:"KLM",market_value:200},{symbol:"XYZ",market_value:300}]}),ev);
    const weight=recap.slice(0,-1)+", and asked that her KLM weight be checked — KLM currently stands at 20% of total AUM [computed_review_spring].";
    expect(verify(weight).map(c=>c.status)).toEqual(["verified","verified"]);
    for(const bad of [weight.replace("20%","30%"),weight.replaceAll("KLM","XYZ"),weight.replace("KLM currently","KLM and XYZ currently")])
      expect(verify(bad).at(-1)?.status,bad).not.toBe("verified");
    expect(verify(confirmed)).toMatchObject([{status:"verified",method:"sum",field:"transactions.amount"}]);
    for(const bad of [confirmed.replace("TFSA","RRSP"),confirmed.replace("TFSA","Taxable"),
      confirmed.replaceAll("May","April"),confirmed.replace("which May","which June"),confirmed.replace("$900","$600")])
      expect(verify(bad)[0]?.status,bad).not.toBe("verified");
    for (const good of [
      "Ari mentioned contributing $900 in May [computed_activity_may2].",
      "Ari mentioned contributing $900 across her RRSP and TFSA in May [note_checkin][computed_activity_may2].",
      "Ari mentioned contributing $900 across **RRSP and TFSA** in May 2026 [computed_activity_may2].",
      "Ari mentioned contributing $900 across RRSP/TFSA in May [note_checkin][computed_activity_may2].",
      "Ari noted a combined $900 contribution across RRSP and TFSA in May [computed_activity_may2].",
      "Ari noted $900 in May 2026 contributions across RRSP and TFSA [computed_activity_may2].",
      "RRSP and TFSA contributions of $900 in May 2026 [computed_activity_may2].",
      "- 2026-06-12 Pre-Review Check-In: Ari mentioned contributing $900 across her RRSP and TFSA in May [note_checkin][computed_activity_may2].",
      "Ari mentioned withdrawing $300 across her Taxable and RRSP accounts in May [computed_activity_may2].",
    ]) {
      const claims=verify(good);
      expect(claims,good).toHaveLength(1);
      expect(claims[0]?.status,good).toBe("verified");
      expect(claims[0]?.sourceIds,good).toEqual(["computed_activity_may2"]);
    }

    // Negative controls: note-only, wrong month, wrong amount, wrong/missing/duplicate account type,
    // wrong meeting date, missing period on dated bullet, conflicting sign, truncated/null account_type
    for (const bad of [
      "Ari mentioned contributing $900 across her RRSP and TFSA in May [note_checkin].",
      "- 2026-06-12 Pre-Review Check-In: Ari mentioned contributing $900 across her RRSP and TFSA in May [note_checkin].",
      "Ari mentioned contributing $900 across her RRSP and TFSA in April [computed_activity_may2].",
      "Ari mentioned contributing $900 across her RRSP and Taxable accounts in May [computed_activity_may2].",
      "Ari mentioned contributing $900 across her RRSP and RRSP in May [computed_activity_may2].",
      "Ari mentioned contributing $900 in her RRSP in May [computed_activity_may2].",
      "Ari mentioned contributing $901 across her RRSP and TFSA in May [computed_activity_may2].",
      "Ari mentioned contributing -$900 across her RRSP and TFSA in May [computed_activity_may2].",
      "Ari mentioned withdrawing $900 across her RRSP and TFSA in May [computed_activity_may2].",
      "Ari mentioned withdrawing +$300 across her Taxable and RRSP accounts in May [computed_activity_may2].",
      "- 2026-06-13 Pre-Review Check-In: Ari mentioned contributing $900 across her RRSP and TFSA in May [note_checkin][computed_activity_may2].",
      "- 2026-06-12 Pre-Review Check-In: Ari mentioned contributing $900 across her RRSP and TFSA [note_checkin][computed_activity_may2].",
      "Ben Young mentioned contributing $900 across his RRSP and TFSA in May [computed_activity_may2].",
    ]) {
      expect(verify(bad)[0]?.status,bad).not.toBe("verified");
    }

    // Truncated or missing account_type on ledger rows must reject multi-account sum
    for (const badActivity of [
      {...may, transactions_truncated:true},
      {...may, transactions:may.transactions.map((t,i)=>i===1 ? {...t, account_type:null} : t)},
      {...may, totals:{...may.totals, contributions:1000}, transactions:[...may.transactions,
        {row_id:"txn_5",transaction_id:"txn_5",txn_type:"contribution",amount:100,account_type:"Taxable",txn_date:"2026-05-22"}]},
    ]) {
      const target = badActivity.totals.contributions === 1000 ? "$1,000" : "$900";
      const badEv=extractEvidence(JSON.stringify(badActivity),extractEvidence(JSON.stringify(note)));
      expect(verify("Ari mentioned contributing " + target + " across her RRSP and TFSA in May [computed_activity_may2].", badEv)[0]?.status).not.toBe("verified");
    }
  });
});

describe("largest absolute allocation gap",()=>{
  const data={...review,allocation:{...review.allocation,actual:{equity_value:411,fixed_income_value:329,cash_value:260}}};
  const line="The portfolio is underweight equity and overweight both fixed income and cash, with equity drift the largest gap at nearly 14 percentage points";
  it("checks the size and rank against all three recomputed drifts",()=>{
    expect(check(line,data)[0]).toMatchObject({status:"verified",field:"allocation.drift_pct.equity",method:"difference"});
    for(const bad of [line.replace("14","13"),line.replace("14","+14"),line.replace("14","-14"),
      line.replace("underweight","overweight"),line.replace("14 percentage points","14%"),
      line.replace("equity drift","cash drift").replace("nearly 14","11"),
      line.replace("the largest gap at nearly","is")]) expect(check(bad,data)[0]?.status,bad).not.toBe("verified");
    expect(check(line,{...data,allocation:{...data.allocation,actual:{equity_value:409,fixed_income_value:331,cash_value:260}}})[0]?.status).not.toBe("verified");
  });
});

describe("scorer 28 grounding controls", () => {
  it("inherits client-search filter predicates from an immediately preceding Markdown heading", () => {
    const search = {
      result_id: "computed_clients_msft",
      filters: { holding: "MSFT", min_aum: null, last_review_before: "2026-05-30", name: null },
      client_count: 7,
      truncated: false,
      clients: [],
    };
    const ev = extractEvidence(JSON.stringify(search));
    const q = "Which clients in my book hold MSFT and haven't had a portfolio review in the last 6 months?";
    const ok = "## Clients holding MSFT with no portfolio review in the last 6 months (since 2026-05-30)\n\nSeven households match [computed_clients_msft]:";
    const claims = verifyFinancialClaims(ok, ev, q, "2026-11-30");
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ status: "verified", field: "client_count", sourceIds: ["computed_clients_msft"] });
    for (const bad of [
      ok.replace("MSFT", "AAPL"),
      ok.replace("2026-05-30", "2026-05-29"),
      ok.replace("last 6 months", "last 3 months"),
      ok.replace("since 2026-05-30)", "since 2026-05-30, min $500,000)"),
      ok.replace("Clients holding MSFT", "All clients holding MSFT"),
      ok.replace("\n\nSeven", "\n\nSome intervening commentary.\n\nSeven"),
      ok.replace("Seven", "Six"),
    ]) {
      expect(verifyFinancialClaims(bad, ev, q, "2026-11-30")[0]?.status, bad).not.toBe("verified");
    }
  });

  it("verifies parenthesized net-flow comparisons with inline per-operand citations", () => {
    const sep = {
      household_id: "hh_park", household_name: "Ari Park", result_id: "computed_activity_sep",
      period: { start: "2026-09-01", end: "2026-10-01", end_inclusive: false },
      totals: { contributions: 4000, withdrawals: -1000, net_flows: 3000 },
    };
    const oct = {
      household_id: "hh_park", household_name: "Ari Park", result_id: "computed_activity_oct",
      period: { start: "2026-10-01", end: "2026-11-01", end_inclusive: false },
      totals: { contributions: 7500, withdrawals: 0, net_flows: 7500 },
    };
    const ev = extractEvidence(JSON.stringify(oct), extractEvidence(JSON.stringify(sep)));
    const line = "**Difference:** October's net flow was $4,500 higher than September's ($7,500 [computed_activity_oct] vs. $3,000 [computed_activity_sep]).";
    const claims = verifyFinancialClaims(line, ev);
    expect(claims.map(c => [c.status, c.field, c.sourceIds])).toEqual([
      ["verified", "totals.net_flows", ["computed_activity_oct", "computed_activity_sep"]],
      ["verified", "totals.net_flows", ["computed_activity_oct"]],
      ["verified", "totals.net_flows", ["computed_activity_sep"]],
    ]);
    for (const bad of [
      line.replace("$4,500", "$4,501"),
      line.replace("$4,500", "-$4,500"),
      line.replace("higher", "lower"),
      line.replace(" [computed_activity_sep]", ""),
      line.replace("computed_activity_sep", "computed_activity_oct"),
      line.replace("$7,500 [computed_activity_oct] vs. $3,000 [computed_activity_sep]", "$7,500 [computed_activity_sep] vs. $3,000 [computed_activity_oct]"),
      line.replace("$7,500 [computed_activity_oct] vs. $3,000 [computed_activity_sep]", "$3,000 [computed_activity_oct] vs. $7,500 [computed_activity_sep]"),
      line.replace("net flow", "dividends"),
    ]) {
      expect(verifyFinancialClaims(bad, ev).some(c => c.status !== "verified"), bad).toBe(true);
    }
  });

  it("handles coordinate allocation clauses, parenthesized actual-vs-target, closed-paren holding citations and outperforming account returns", () => {
    const full = {
      ...review,
      holdings: [
        { symbol: "VTI", market_value: 260, cost_basis: 200, weight_pct: 26, unrealized_gain: 60 },
        { symbol: "MSFT", market_value: 240, cost_basis: 200, weight_pct: 24, unrealized_gain: 40 },
      ],
    };
    const ev = extractEvidence(JSON.stringify(full));
    const coord = "Fixed income is overweight at 33% versus a 30% target (+3 pp) [computed_review_spring], and cash is 26% versus a 15% target (+11 pp) [computed_review_spring].";
    expect(verifyFinancialClaims(coord, ev).map(c => [c.status, c.field])).toEqual([
      ["verified", "allocation.actual.fixed_income_pct"],
      ["verified", "allocation.target.fixed_income_pct"],
      ["verified", "allocation.drift_pct.fixed_income"],
      ["verified", "allocation.actual.cash_pct"],
      ["verified", "allocation.target.cash_pct"],
      ["verified", "allocation.drift_pct.cash"],
    ]);
    for (const bad of [
      coord.replace("overweight", "underweight"),
      "Fixed income is overweight by 3% [computed_review_spring].",
      coord.replace("5% target", "30% target").replace("15% target", "30% target"),
      coord.replace("+11 pp", "+3 pp"),
    ]) expect(verifyFinancialClaims(bad, ev).some(c => c.status !== "verified"), bad).toBe(true);

    const parenActual = "Her equity allocation overall is running 14pp below target (41% actual vs. 55% target) [computed_review_spring].";
    expect(verifyFinancialClaims(parenActual, ev).map(c => [c.status, c.value, c.field])).toEqual([
      ["verified", -14, "allocation.drift_pct.equity"],
      ["verified", 41, "allocation.actual.equity_pct"],
      ["verified", 55, "allocation.target.equity_pct"],
    ]);
    for (const bad of [
      parenActual.replace("below target", "above target"),
      parenActual.replace("41% actual", "-41% actual"),
      parenActual.replace("41% actual vs. 55% target", "55% actual vs. 41% target"),
    ]) expect(verifyFinancialClaims(bad, ev).some(c => c.status !== "verified"), bad).toBe(true);

    const holding = "MSFT is her second-largest position at 24% of total AUM ($240) [computed_review_spring], just behind VTI at 26% ($260) [computed_review_spring].";
    expect(verifyFinancialClaims(holding, ev).map(c => [c.status, c.field])).toEqual([
      ["verified", "holdings.1.weight_pct"],
      ["verified", "holdings.1.market_value"],
      ["verified", "holdings.0.weight_pct"],
      ["verified", "holdings.0.market_value"],
    ]);
    const unclosed = "Total AUM $1,000 (Lake Trust $500 [acct_a] and Bay Clearing $300 [acct_b]).";
    expect(verifyFinancialClaims(unclosed, ev)[0]?.reason).toBe("uncited");

    const taskPair = 'Discuss MSFT concentration (24% of total AUM, $240) [computed_review_spring].';
    expect(verifyFinancialClaims(taskPair, ev).map(c => [c.status, c.field])).toEqual([
      ["verified", "holdings.1.weight_pct"],
      ["verified", "holdings.1.market_value"],
    ]);
    expect(verifyFinancialClaims(taskPair.replace("$240", "$260"), ev)[1]?.status).not.toBe("verified");

    const acctReview = {
      ...review,
      accounts: [
        { account_id: "acct_r", row_id: "acct_r", account_type: "RRSP", custodian: "Lake Trust", market_value: 600, ytd_return_pct: 9.12, as_of_date: "2026-04-30" },
        { account_id: "acct_t", row_id: "acct_t", account_type: "Taxable", custodian: "Bay Clearing", market_value: 400, ytd_return_pct: 7.33, as_of_date: "2026-04-30" },
      ],
    };
    const acctEv = extractEvidence(JSON.stringify(acctReview));
    const ytd = "Weighted YTD return is 8.40% across the household [computed_review_spring], with the RRSP (Lake Trust) at 9.12% [acct_r] outperforming the Taxable account (Bay Clearing) at 7.33% [acct_t].";
    expect(verifyFinancialClaims(ytd, acctEv).map(c => [c.status, c.field, c.sourceIds])).toEqual([
      ["verified", "weighted_ytd_return_pct", ["computed_review_spring"]],
      ["verified", "accounts.0.ytd_return_pct", ["acct_r"]],
      ["verified", "accounts.1.ytd_return_pct", ["acct_t"]],
    ]);
    for (const bad of [
      ytd.replace("7.33%", "9.12%"),
      ytd.replace("Taxable", "RRSP"),
      ytd.replace("Bay Clearing", "Lake Trust"),
    ]) expect(verifyFinancialClaims(bad, acctEv).some(c => c.status !== "verified"), bad).toBe(true);
  });

  it("ignores month-year singular meeting titles and sequential 'one <noun> at a time' workflow idioms while keeping real counts", () => {
    const figures = (s: string) => verifyFinancialClaims(s, new Map()).map(c => c.figure);
    expect(figures("In an October 2026 meeting, plans were discussed.")).toEqual([]);
    expect(figures("At the November 2026 appointment, goals were confirmed.")).toEqual([]);
    expect(figures("Email drafts are created one household at a time as pending proposals.")).toEqual([]);
    expect(figures("Proposals are reviewed one task at a time.")).toEqual([]);
    for (const real of [
      "October 2026 meetings were scheduled.",
      "October 2026 accounts were opened.",
      "Two households at a time were migrated.",
      "You manage one household.",
      "There is one household at a time in the queue.",
      "The search returned one household at a time.",
    ]) {
      expect(figures(real), real).toHaveLength(1);
    }
  });
});

describe("scorer 29 grounding controls", () => {
  const verified = (text: string, ev: ReturnType<typeof extractEvidence>, question = "") =>
    verifyFinancialClaims(text, ev, question).map(c => [c.status, c.field]);
  const rejects = (ev: ReturnType<typeof extractEvidence>, bad: string[], question = "") => {
    for (const s of bad) expect(verifyFinancialClaims(s, ev, question).some(c => c.status !== "verified"), s).toBe(true);
  };

  it("reads a combined total as one household's total and never as several households or the book", () => {
    const profile = extractEvidence(JSON.stringify({
      row_id: "hh_park", household_name: "Ari Park", total_aum: 1000,
      household: { household_id: "hh_park", household_name: "Ari Park", total_aum: 1000 },
      accounts: [
        { account_id: "acct_a", row_id: "acct_a", account_type: "RRSP", custodian: "Lake Trust", market_value: 600, cash_balance: 90 },
        { account_id: "acct_b", row_id: "acct_b", account_type: "TFSA", custodian: "Bay Clearing", market_value: 400, cash_balance: 60 },
      ],
    }));
    const line = "Combined total AUM across all accounts is $1,000 [hh_park].";
    for (const ok of [line, "Combined AUM is $1,000 [hh_park]."])
      expect(verifyFinancialClaims(ok, profile).map(c => c.status), ok).toEqual(["verified"]);
    rejects(profile, [
      line.replace("$1,000", "$1,001"), line.replace("$1,000", "$600"),
      line.replace("all accounts", "all clients"), line.replace("all accounts", "all of your accounts"),
      line.replace("all accounts", "all accounts you manage"), line.replace("all accounts", "all accounts in your book"),
      line.replace("across all accounts", "across both households"), line.replace("total AUM", "cash balance"),
      line.replace("Combined", "Corwin"),
    ]);
    expect(verified("Combined total AUM across both custodians is $1,000 [computed_review_spring].", extractEvidence(JSON.stringify(review))))
      .toEqual([["verified", "total_aum"]]);
    rejects(extractEvidence(JSON.stringify(review)), [
      "Combined total AUM at Lake Trust is $1,000 [computed_review_spring].",
      "Combined total AUM across all three custodians is $1,000 [computed_review_spring].",
    ]);
  });

  it("uses both citations in 'comparing [a] and [b]' for a monthly difference", () => {
    const month = (id: string, start: string, end: string, net: number) => ({
      household_id: "hh_park", household_name: "Ari Park", result_id: id,
      period: { start, end, end_inclusive: false }, totals: { contributions: net, withdrawals: 0, net_flows: net },
    });
    const ev = extractEvidence(JSON.stringify(month("computed_activity_oct", "2026-10-01", "2026-11-01", 7500)),
      extractEvidence(JSON.stringify(month("computed_activity_sep", "2026-09-01", "2026-10-01", 3000))));
    const line = "Difference: October's net inflow was $4,500 higher than September's, comparing [computed_activity_oct] and [computed_activity_sep].";
    for (const ok of [line, line.replace("] and [", "] with ["), line.replace("] and [", "] to [")]) {
      expect(verifyFinancialClaims(ok, ev), ok).toMatchObject([
        { status: "verified", field: "totals.net_flows", sourceIds: ["computed_activity_oct", "computed_activity_sep"] },
      ]);
    }
    rejects(ev, [
      line.replace("$4,500", "$4,501"), line.replace("higher", "lower"), line.replace("September's", "August's"),
      line.replace("computed_activity_sep", "computed_activity_oct"), line.replace(" and [computed_activity_sep]", ""),
      line.replace("net inflow was", "dividends were"),
    ]);
  });

  it("reads actual and target inside brackets with the asset and direction outside them", () => {
    const ev = extractEvidence(JSON.stringify(review));
    const line = "Equity is running below target (actual 41% vs target 55%, drift -14pp) [computed_review_spring].";
    const pair = [["verified", "allocation.actual.equity_pct"], ["verified", "allocation.target.equity_pct"]];
    expect(verified(line, ev)).toEqual([...pair, ["verified", "allocation.drift_pct.equity"]]);
    for (const ok of [
      "Equity sits below target (actual: 41% versus a 55% target) [computed_review_spring].",
      "Equity is underweight (actual 41%, target 55%) [computed_review_spring].",
      "Equity is below target (41% actual against a 55% target) [computed_review_spring].",
    ]) expect(verified(ok, ev), ok).toEqual(pair);
    rejects(ev, [
      line.replace("below", "above"), line.replace("actual 41% vs target 55%", "actual 55% vs target 41%"),
      line.replace("41%", "-41%"), line.replace("41%", "33%"), line.replace("-14pp", "+14pp"), line.replace("Equity", "Cash"),
    ]);
  });

  it("keeps each trailing asset label with its own drift figure", () => {
    const ev = extractEvidence(JSON.stringify(review));
    const line = "Drift is -14 pp (equity), +3 pp (fixed income), and +11 pp (cash) [computed_review_spring].";
    expect(verified(line, ev)).toEqual(["equity", "fixed_income", "cash"].map(a => ["verified", "allocation.drift_pct." + a]));
    rejects(ev, [
      line.replace("+3 pp (fixed income), and +11 pp (cash)", "+11 pp (fixed income), and +3 pp (cash)"),
      line.replace("+3 pp", "-3 pp"), line.replace("+3 pp", "+3%"), line.replace("(fixed income)", "(cash)"),
      "As of 2025-10-31, drift" + line.slice("Drift".length),
    ]);
  });

  it("counts a review's accounts and custodians only when the following list names all of them", () => {
    const ev = extractEvidence(JSON.stringify({
      ...review, custodians: ["Lake Trust", "Bay Clearing"], accounts: [
        { account_id: "acct_r", row_id: "acct_r", account_type: "RRSP", custodian: "Lake Trust", market_value: 600, as_of_date: "2026-04-30" },
        { account_id: "acct_t", row_id: "acct_t", account_type: "Taxable", custodian: "Bay Clearing", market_value: 400, as_of_date: "2026-04-30" },
      ],
    }));
    const line = "Total AUM is $1,000 [computed_review_spring], held across two active accounts at two custodians: " +
      "an RRSP at Lake Trust with market value $600 [acct_r] and a Taxable account at Bay Clearing with market value $400 [acct_t].";
    expect(verifyFinancialClaims(line, ev).map(c => [c.status, c.sourceIds])).toEqual([
      ...Array(3).fill(["verified", ["computed_review_spring"]]), ["verified", ["acct_r"]], ["verified", ["acct_t"]],
    ]);
    rejects(ev, [
      line.replace("two active", "three active"), line.replace("two custodians", "three custodians"),
      line.replace(" and a Taxable account at Bay Clearing with market value $400 [acct_t]", ""),
      line.replace("RRSP at Lake Trust", "RRSP at Bay Clearing"), line.replace("an RRSP", "a TFSA"),
      line.replace("$600", "$400"), line.replace(" [computed_review_spring]", ""),
    ]);
  });

  it("still rejects a wrong count that the sentence goes on to correct", () => {
    rejects(extractEvidence(JSON.stringify(review)), [
      "Ari holds two active accounts at Bay Clearing... actually three accounts across two custodians — Bay Clearing and Lake Trust [computed_review_spring].",
    ]);
  });

  it("reads 'Estimate:' as a label, not as a client", () => {
    const ev = extractEvidence(JSON.stringify([{
      household_id: "hh_park", household_name: "Ari Park", kind: "meeting_note", row_id: "note_t", doc_id: "note_t",
      date: "2026-09-30", title: "Tuition", snippet: "Ari Park: Tuition and residence will cost about $28,000 per year for four years.",
    }]));
    const line = "- **Estimate:** $28,000 per year for tuition and residence [note_t].";
    expect(verifyFinancialClaims(line, ev).map(c => c.status)).toEqual(["verified"]);
    rejects(ev, [
      line.replace("$28,000", "$29,000"), line.replace("per year", "per month"),
      line.replace("Estimate:", "Estimated AUM:"), line.replace("Estimate:", "Corwin:"),
    ]);
  });
});

describe("scorer 30: money a client expects", () => {
  it("supports either named partner of a joint household without changing an annual estimate into a payment",()=>{
    const pair={household_id:"hh_joint", household_name:"Bo & Ari Park", kind:"meeting_note",row_id:"note_pair",doc_id:"note_pair",
      date:"2026-09-20",title:"Tuition",snippet:"Ari Park: Tuition will be $15,000 per year."};
    const evidence=extractEvidence(JSON.stringify([pair]));
    const line="In a meeting call, Ari Park noted an estimated tuition cost of $15,000 per year [note_pair].";
    expect(verifyFinancialClaims(line,evidence)[0]?.status).toBe("verified");
    for(const bad of [line.replace("Ari","Lee"),line.replace("per year","per month"),line.replace("noted an estimated tuition cost of","paid tuition of")])
      expect(verifyFinancialClaims(bad,evidence)[0]?.status,bad).not.toBe("verified");
  });

  it("checks the document date and the event date in the same follow-up",()=>{
    const line="He followed up by email on 2026-11-16 confirming his lawyer stated the $35,000 wire is arriving on 2026-12-04 [email_s].";
    expect(ok(line)).toBe(true);
    for(const bad of [line.replace("11-16","11-15"),line.replace("12-04","12-05"),line.replace("is arriving","arrived"),
      line.replace("stated the","said the proceeds went up by")]) expect(ok(bad),bad).toBe(false);
  });

  const doc = (kind: string, id: string, date: string, snippet: string) => ({
    household_id: "hh_park", household_name: "Ari Park", kind, row_id: id, doc_id: id, date, title: "Sale", snippet });
  const ev = extractEvidence(JSON.stringify([
    doc("meeting_note", "note_s", "2026-11-15", "Ari Park: Expecting $35,000 net proceeds wired into West next month. Keep it quiet until closing settles."),
    doc("email", "email_s", "2026-11-16", "The lawyer confirmed the $35,000 wire arrives Dec 4. Let's deploy in tranches."),
    doc("meeting_note", "note_r", "2026-11-20", "Ari Park: We received $9,000 from the insurer last week."),
  ]));
  const ok = (s: string) => verifyFinancialClaims(s, ev).every(c => c.status === "verified");

  it("accepts the amount as an expectation, including that it has not arrived", () => {
    for (const s of [
      "Ari expects $35,000 in net proceeds to be wired into West next month [note_s].",
      "Ari expects $35,000 in net proceeds and asked to keep it quiet until closing settled [note_s].",
      "The $35,000 has not posted yet [note_s].", "He will deploy the $35,000 once it has arrived [note_s].",
      "He is waiting for the $35,000 to be wired [note_s].", "The $35,000 wire arrives soon, his lawyer confirmed [email_s].",
    ]) expect(ok(s), s).toBe(true);
  });

  it("rejects saying an expected amount was received, or that it repeats", () => {
    for (const s of [
      "Ari received $35,000 in net proceeds [note_s].", "Ari got the $35,000 [note_s].", "The $35,000 wire arrived [note_s].",
      "The $35,000 has already posted to the ledger [note_s].", "The $35,000 net proceeds were wired into West [note_s].",
      "The $35,000 is already in his West account [note_s].", "West credited the $35,000 to Ari [note_s].",
      "The $35,000 wire landed on 2026-12-04 [email_s].", "Ari expects $35,000 per year from the sale [note_s].",
      "Ari contributed $35,000 [note_s].",
    ]) expect(ok(s), s).toBe(false);
  });

  it("accepts a receipt when the client said the money had arrived", () => {
    expect(ok("Ari received $9,000 from the insurer [note_r].")).toBe(true);
    expect(ok("Ari received $9,100 from the insurer [note_r].")).toBe(false);
  });

  it("matches a date the document gives for the money without redating the document", () => {
    for (const s of ["The $35,000 wire arrives on 2026-12-04 [email_s].", "The $35,000 wire arrives on December 4, 2026 [email_s].",
      "His 2026-11-16 email says the $35,000 wire arrives on 2026-12-04 [email_s]."]) expect(ok(s), s).toBe(true);
    for (const s of ["The $35,000 wire arrives on 2026-12-05 [email_s].", "The $35,000 wire arrives on 2027-12-04 [email_s].",
      "His 2026-12-04 email mentions the $35,000 wire [email_s].", "In his email of 2026-12-04 he mentions the $35,000 wire [email_s].",
      "The $35,000 is expected on 2026-12-04 [note_s]."]) expect(ok(s), s).toBe(false);
  });
});

describe("scorer 31: notes and custodians in a profile", () => {
  const account = (id: string, custodian: string, account_type: string, market_value: number) => ({
    row_id: id, account_id: id, custodian, account_type, status: "active", cash_balance: 10, market_value, as_of_date: "2026-11-30" });
  const profile = (custodians = ["West Clearing", "East Custody"]) => extractEvidence(JSON.stringify({
    row_id: "hh_park", household_name: "Ari Park",
    household: { household_id: "hh_park", name: "Ari Park", custodians, total_aum: 700 },
    accounts: [account("acct_a", "West Clearing", "RRSP", 400), account("acct_b", "East Custody", "TFSA", 300)],
    recent_meetings: [{ row_id: "note_s", note_id: "note_s", meeting_date: "2026-11-15", title: "Sale",
      preview: "Ari Park: Expecting $35,000 net proceeds wired into West Clearing next month." }],
  }));
  const ev = profile();
  const ok = (s: string, evidence = ev) => {
    const claims = verifyFinancialClaims(s, evidence);
    return claims.length > 0 && claims.every(c => c.status === "verified");
  };

  it("requires both custodians before treating the next account count as household-wide",()=>{
    const line="Ari Park's household spans two custodians — West Clearing and East Custody — with two active accounts [hh_park].";
    expect(verifyFinancialClaims(line,ev).map(c=>c.field)).toEqual(["household.custodians","accounts"]);
    for (const bad of [line.replace("West Clearing","East Custody"),line.replace("East Custody","Other Custody"),
      line.replace(" and East Custody",""),line.replace("two custodians","three custodians"),line.replace("two active","one active"),
      line.replace("Ari Park","Bea Lane"),line.replace("with two","each with two")]) expect(ok(bad),bad).toBe(false);
    expect(ok(line,profile(["West Clearing"]))).toBe(false);
  });

  it("reads the meeting date of a note returned with a profile", () => {
    for (const s of ["In the 2026-11-15 meeting, Ari said he expects $35,000 in net proceeds [note_s].",
      "Based on the November 2026-11-15 meeting note, Ari expects $35,000 net [note_s]."]) expect(ok(s), s).toBe(true);
    for (const s of ["In the 2026-10-15 meeting, Ari said he expects $35,000 in net proceeds [note_s].",
      "In the 2026-11-15 meeting, Ari confirmed he received $35,000 [note_s].",
      "As of 2026-11-15 Ari's portfolio was worth $35,000 [note_s]."]) expect(ok(s), s).toBe(false);
  });

  it("accepts the custodian a note names as the destination, never as a balance", () => {
    for (const s of ["Ari expects $35,000 in net proceeds to be wired into his West Clearing account next month [note_s].",
      "Ari expects $35,000 to land at West Clearing [note_s]."]) expect(ok(s), s).toBe(true);
    for (const s of ["Ari expects $35,000 to be wired into East Custody [note_s].", "West Clearing holds $35,000 for Ari [note_s].",
      "Ari has $35,000 sitting at West Clearing [note_s].", "Ari's balance at West Clearing is $35,000 [note_s].",
      "Ari wired $35,000 into West Clearing [note_s]."]) expect(ok(s), s).toBe(false);
  });

  it("reads a complete custodian list as the household", () => {
    for (const s of ["Ari Park is a dual-custodian household (West Clearing & East Custody) with combined total AUM of $700 [hh_park].",
      "Ari Park's total AUM across East Custody and West Clearing is $700 [hh_park].", "Total AUM is $700 (West Clearing, East Custody) [hh_park].",
      "Multi-custodian household, total AUM $700 [hh_park].", "Ari Park has $700 in total AUM across two custodians [hh_park]."]) expect(ok(s), s).toBe(true);
    for (const s of ["Ari Park is a household (West Clearing) with total AUM of $700 [hh_park].",
      "Ari Park is a household (West Clearing & North Trust) with total AUM of $700 [hh_park].",
      "Ari Park is a household (West Clearing & West Clearing) with total AUM of $700 [hh_park].",
      "Ari Park's custodians (West Clearing & East Custody) each hold $700 [hh_park].",
      "Ari Park is a household (West Clearing & East Custody) with a cash balance of $700 [hh_park].",
      "Ari Park is a household (West Clearing & East Custody) with $700 at East Custody [hh_park].",
      "Ari Park's TFSA (West Clearing & East Custody) has total AUM of $700 [hh_park]."]) expect(ok(s), s).toBe(false);
    // The profile's own list must agree with its accounts.
    expect(ok("Ari Park is a household (West Clearing & East Custody) with total AUM of $700 [hh_park].", profile(["West Clearing"]))).toBe(false);
  });

  it("does not give one custodian the household total", () => {
    for (const s of ["Ari Park has $700 across West Clearing [hh_park].", "Ari Park has total AUM of $700 across East Custody [hh_park]."])
      expect(ok(s), s).toBe(false);
  });
});
