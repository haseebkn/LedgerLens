import {describe, expect, it} from "vitest";
import {claimWarnings, extractEvidence, verifyFinancialClaims} from "./grounding.js";

describe("source membership is diagnostic only",()=>{
  const evidence = extractEvidence(JSON.stringify({
    result_id:"computed_review_mix", household_id:"hh_cliff", total_aum:82000, cash_balance:12000,
  }));
  it.each([
    ["Total AUM is $82,000",true,undefined],
    ["Total AUM is $12,000",false,"unconfirmed_context"],
    ["The accounts in your book have a combined market value of $82,000",false,"unconfirmed_context"],
    ["$12,000",false,"unconfirmed_context"],
    ["Total AUM is $82,007",false,"not_in_source"],
  ] as const)("preserves the eligibility of %s",(line,verified,reason)=>{
    const claims=verifyFinancialClaims(line+" [computed_review_mix]",evidence);
    expect(claims).toHaveLength(1);
    expect(claims[0]!.status==="verified").toBe(verified);
    expect(claims[0]!.rejectionReason).toBe(reason);
    if(verified) expect(claimWarnings(claims)).toEqual([]);
    else expect(claimWarnings(claims)).toMatchObject([{reason}]);
  });
});

function check(source:string, answer:string, row_id="note_quote", field="excerpt"){
  const evidence = extractEvidence(JSON.stringify({row_id,[field]:source}));
  const claims=verifyFinancialClaims(answer+" ["+row_id+"]",evidence);
  expect(claims.length).toBeGreaterThan(0);
  return claims.map(c=>c.status==="verified");
}

describe("periods in cited documents",()=>{
  const source="Tuition and residence will be $28,000 per year for four years.";
  it.each([
    "Tuition and residence come to $28,000 each year, for four years",
    "Tuition plus residence: $28,000/year",
    "Tuition is **$28,000** a year",
    "Tuition is $28K annually",
    "The $28,000 is an annual figure",
    "The $28,000 represents a yearly amount",
    "Annual tuition and residence costs are $28,000",
  ])("preserves the yearly basis in %s",answer=>expect(check(source,answer)).toEqual([true]));

  it.each([
    "The whole four-year degree will cost $28,000",
    "They expect a one-time $28,000 bill for tuition and residence",
    "Tuition and residence will be $28,000 per month",
    "Tuition is $28,000",
    "During the annual review they mentioned tuition of $28,000",
    "Tuition is $28,000 for four years",
    "The $28,000 is a monthly figure",
    "Tuition is $28,000 for the annual review",
    "Tuition and residence cost $29,000 each year",
  ])("does not certify %s",answer=>expect(check(source,answer)).toEqual([false]));

  it.each([
    ["task_quote","title","Tuition amount ($6k/yr)","Tuition runs $6,000 per year","Tuition runs $6,000"],
    ["note_quote","preview","Childcare is $1,250 a month","Childcare is $1,250/month","Childcare is $1,250 annually"],
    ["email_quote","body","Annual tuition: $8,204","Tuition is $8,204 yearly","Tuition is $8,204 a month"],
    ["note_quote","transcript","Tuition will be $5,200 per academic year.","Tuition will be $5,200 each year","Tuition will be $5,200"],
    ["task_quote","description","Childcare is $210 weekly","Childcare is $210 per week","Childcare is $210 per year"],
    ["email_quote","subject","Monthly childcare of $875","Childcare $875 per month","Childcare $875"],
    ["note_quote","excerpt","Tuition estimate: $9,200 a year","Tuition estimate: $9,200/yr","Tuition estimate: $9,200 a day"],
  ])("binds the period to a single amount in %s %s", (id,field,record,right,wrong)=>{
    expect(check(record,right,id,field)).toEqual([true]);
    expect(check(record,wrong,id,field)).toEqual([false]);
  });

  it("keeps a wrong figure unsupported even when it omits a rate",()=>{
    const evidence=extractEvidence(JSON.stringify({row_id:"note_quote",excerpt:source}));
    const [claim]=verifyFinancialClaims("Tuition is $56,000 [note_quote]",evidence);
    expect(claim).toMatchObject({status:"unsupported",rejectionReason:"not_in_source"});
  });
  it("keeps review frequency separate from the amount",()=>{
    for (const text of ["At the annual review, tuition was estimated at $4,000.","Tuition was $4,000 at their monthly review."]) {
      expect(check(text,"Tuition was $4,000")).toEqual([true]);
      expect(check(text,"Tuition was $4,100")).toEqual([false]);
    }
  });
  it("does not borrow the neighboring period in either direction",()=>{
    const text="Tuition is $14,000 a year and childcare is $650 a month.";
    expect(check(text,"Tuition is $14,000/year and childcare is $650/month")).toEqual([true,true]);
    expect(check(text,"Tuition is $14,000 and childcare is $650/month")).toEqual([false,true]);
    expect(check(text,"Tuition is $14,000/year and childcare is $650")).toEqual([true,false]);
  });
});
